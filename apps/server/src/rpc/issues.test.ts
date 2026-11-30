import { emptyReadModel, type RpcFrame } from "@tide/contracts";
import { expect, it, vi } from "vitest";
import { GitHubForge } from "../vcs/forge/github.ts";
import { GhError } from "../vcs/gh.ts";
import { FakeForge } from "../vcs/testing/fakeForge.ts";
import { registerIssuesHandlers } from "./issues.ts";
import { RpcRouter } from "./router.ts";

const raw = {
  number: 12,
  title: "Issue title",
  state: "CLOSED",
  url: "https://github.com/acme/repo/issues/12",
  author: { login: "alice" },
  labels: [{ name: "bug", color: "ff0000" }],
  assignees: [{ login: "bob" }],
  comments: [{ id: "ic1", author: { login: "bob" }, body: "Reproduced", createdAt: "2026-03-02T00:00:00Z" }],
  updatedAt: "2026-03-03T00:00:00Z",
  body: "Issue body",
};

it("requests and maps GitHub issue list and detail fields", async () => {
  const run = vi.fn(async (args: string[], _cwd?: string) => ({
    code: 0,
    stdout: JSON.stringify(args[1] === "list" ? [raw, { ...raw, state: "OPEN", updatedAt: "bad date" }] : raw),
    stderr: "",
  }));
  const forge = new GitHubForge({ run, now: () => 42 });
  const [closed, open] = await forge.issueList("/repo", { state: "all", assignee: "@me" });
  expect(closed).toEqual({
    number: 12, title: raw.title, state: "closed", url: raw.url, author: "alice",
    labels: raw.labels, assignees: ["bob"], comments: 1, updatedAt: Date.parse(raw.updatedAt), repo: "acme/repo",
  });
  expect(open).toMatchObject({ state: "open", updatedAt: 42 });
  expect(await forge.issueDetail("/repo", 12)).toEqual({
    issue: closed,
    body: raw.body,
    comments: [{ id: "ic1", author: "bob", body: "Reproduced", createdAt: Date.parse(raw.comments[0]!.createdAt) }],
  });
  const fields = "number,title,state,url,author,labels,assignees,comments,updatedAt";
  expect(run.mock.calls).toEqual([
    [["issue", "list", "--json", fields, "--state", "all", "--limit", "50", "--assignee", "@me"], "/repo"],
    [["issue", "view", "12", "--json", `${fields},body`], "/repo"],
  ]);
});

function setup() {
  let now = 100;
  const model = emptyReadModel();
  for (const id of ["github", "local", "archived"]) {
    model.projects[id] = { id, title: id, rootPath: `/${id}`, createdAt: 0, updatedAt: 0 };
  }
  model.projects["archived"]!.archivedAt = 1;
  const issue = { number: 12, title: raw.title, state: "open" as const, url: raw.url, updatedAt: 1 };
  const forge = Object.assign(new FakeForge(), {
    issueList: vi.fn(async () => [issue]),
    issueDetail: vi.fn(async () => ({ issue, comments: [] })),
  });
  const forDir = vi.fn(async (path: string) => path === "/local" ? undefined : {
    forge, repo: "acme/repo", remote: { host: "github.com", owner: "acme", name: "repo" },
  });
  const log = vi.fn();
  const router = new RpcRouter();
  registerIssuesHandlers(router, { engine: { getModel: () => model }, forges: { forDir }, now: () => now, log });
  const frames: RpcFrame[] = [];
  const conn = router.connection("client", (frame) => frames.push(frame));
  return {
    forge, issue, forDir, log,
    advance: (ms: number) => { now += ms; },
    call: async (method: string, params: unknown) => {
      await conn.handleRequest("request", method, params);
      return frames.pop();
    },
  };
}

it("caches project and state queries for 60 seconds and skips local and archived projects in aggregate", async () => {
  const { call, forge, issue, advance, forDir, log } = setup();
  const result = await call("issues.list", {});
  expect(result).toMatchObject({ result: { items: [{ issue, projectId: "github" }], fetchedAt: 100, viewer: "me" } });
  expect(forDir.mock.calls).toEqual([["/github"], ["/local"]]);
  expect(log).not.toHaveBeenCalled();
  advance(59_999);
  expect(await call("issues.list", {})).toEqual(result);
  expect(forge.issueList).toHaveBeenCalledTimes(1);
  advance(1);
  await call("issues.list", {});
  await call("issues.list", { refresh: true });
  await call("issues.list", { state: "all" });
  await call("issues.list", { projectId: "github" });
  expect(forge.issueList.mock.calls).toEqual([
    ["/github", { state: "open" }], ["/github", { state: "open" }], ["/github", { state: "open" }],
    ["/github", { state: "all" }], ["/github", { state: "open" }],
  ]);
});

it("returns detail and maps unknown project, missing forge, gh login, missing issue and gh failures", async () => {
  const { call, forge, issue } = setup();
  const params = { projectId: "github", number: 12 };
  expect(await call("issues.detail", params)).toMatchObject({ result: { issue, comments: [] } });
  expect(forge.issueDetail).toHaveBeenCalledWith("/github", 12);
  expect(await call("issues.list", { projectId: "missing" })).toMatchObject({ error: { code: "not-found" } });
  expect(await call("issues.list", { projectId: "local" })).toMatchObject({ error: { code: "conflict" } });
  forge.auth = { loggedIn: false };
  expect(await call("issues.list", { projectId: "github" })).toMatchObject({ error: { code: "conflict", message: expect.stringContaining("gh auth login") } });
  forge.auth = { loggedIn: true };
  forge.issueDetail.mockRejectedValueOnce(new GhError("gh issue view failed", "GraphQL: Could not resolve to an Issue with the number of 12."));
  expect(await call("issues.detail", params)).toMatchObject({ error: { code: "not-found" } });
  forge.issueDetail.mockRejectedValueOnce(new GhError("gh issue view failed", "service unavailable"));
  expect(await call("issues.detail", params)).toMatchObject({ error: { code: "internal", message: expect.stringContaining("service unavailable") } });
  expect(await call("issues.detail", { ...params, number: -1 })).toMatchObject({ error: { code: "invalid-params" } });
});
