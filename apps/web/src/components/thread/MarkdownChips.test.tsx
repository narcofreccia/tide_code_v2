import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { Project } from "@tide/contracts";
import { Markdown } from "./Markdown.tsx";
import { MarkdownThreadContext, markdownUrlTransform } from "./MarkdownLink.tsx";
import { githubRepoOf, parseGithubUrl, splitRefs } from "./remarkPrLinks.ts";
import { resetFiles, useFiles } from "../../state/files.ts";
import { attachFakeStore, makeThread, modelWith, resetUi } from "../../testHarness.ts";

afterEach(() => {
  cleanup();
  resetUi();
  resetFiles();
});

const project = (repo?: Project["repo"]): Project => ({
  id: "p1",
  title: "Demo",
  rootPath: "/repo",
  createdAt: 1,
  updatedAt: 1,
  ...(repo === undefined ? {} : { repo }),
});
const GITHUB = { remoteUrl: "github.com/acme/rocket", cloneUrl: "git@github.com:acme/rocket.git", defaultBranch: "main", detectedAt: 1 };

function renderIn(text: string, repo?: Project["repo"]) {
  attachFakeStore(modelWith({ projects: { p1: project(repo) }, threads: { t1: makeThread("t1") } }));
  return render(
    <MarkdownThreadContext.Provider value="t1">
      <Markdown text={text} />
    </MarkdownThreadContext.Provider>,
  );
}

describe("GitHub references", () => {
  it("finds `#123` in prose but not in words, paths, entities or hex-like ids", () => {
    expect(splitRefs("see #48486, and (#12)")?.filter((n) => n.type === "link").map((n) => n.url)).toEqual(["tide-gh:48486", "tide-gh:12"]);
    expect(splitRefs("issue#12 a/#3 &#39; #12abc ##4")).toBeUndefined();
  });

  it("parses PR/issue URLs and a project's normalized GitHub remote", () => {
    expect(parseGithubUrl("https://github.com/acme/rocket/pull/48486")).toEqual({ owner: "acme", repo: "rocket", kind: "pull", number: "48486" });
    expect(parseGithubUrl("https://github.com/acme/rocket/blob/main/a.ts")).toBeUndefined();
    expect(githubRepoOf("github.com/acme/rocket")).toEqual({ owner: "acme", repo: "rocket" });
    expect(githubRepoOf("gitlab.com/acme/rocket")).toBeUndefined();
    expect(markdownUrlTransform("tide-gh:12")).toBe("tide-gh:12");
  });

  it("draws `#48486` as a GitHub badge on a GitHub project", () => {
    const { container } = renderIn("Rebased #48486 onto main.", GITHUB);
    const badge = screen.getByRole("link", { name: /#48486/ });
    expect(badge.getAttribute("href")).toBe("https://github.com/acme/rocket/issues/48486");
    expect(badge.hasAttribute("data-gh-ref")).toBe(true);
    expect(badge.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toBe("Rebased #48486 onto main.");
  });

  it("leaves `#12` as plain text on a project without a GitHub remote", () => {
    const { container } = renderIn("Step #12 done.");
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toBe("Step #12 done.");
  });

  it("shortens a bare PR URL to `#N` for this repo and `owner/name#N` for another", () => {
    renderIn("https://github.com/acme/rocket/pull/7 and https://github.com/other/lib/issues/9", GITHUB);
    expect(screen.getByRole("link", { name: "#7" }).getAttribute("href")).toBe("https://github.com/acme/rocket/pull/7");
    expect(screen.getByRole("link", { name: "other/lib#9" })).toBeDefined();
  });

  it("never turns `#1` inside code into a link", () => {
    const { container } = renderIn("Run `make #1` then\n\n```\n#2\n```", GITHUB);
    expect(container.querySelector("a[data-gh-ref]")).toBeNull();
  });
});

describe("path chips", () => {
  it("draws a verified directory as a folder chip and a file as a file chip", () => {
    useFiles.setState({ indexes: { t1: { loading: false, data: { paths: ["head-review/a.diff", "src/app.ts"], truncated: false } } } });
    const { container } = renderIn("Wrote into `head-review/` and `src/app.ts`.");
    const dir = container.querySelector<HTMLAnchorElement>("a[data-chip='dir']")!;
    expect(dir.textContent).toBe("head-review/");
    expect(dir.querySelector("svg")).not.toBeNull();
    const file = container.querySelector<HTMLAnchorElement>("a[data-chip='file']")!;
    expect(file.getAttribute("href")).toBe("src/app.ts");
    expect(file.querySelector("svg")).not.toBeNull();
  });
});
