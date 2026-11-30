import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { RunCheckoutInfo } from "@tide/contracts";
import { RpcCallError } from "@tide/client";
import { attachFakeStore, makeThread, mockRpc, modelWith, resetUi } from "../../../testHarness.ts";
import { resetRun, useRun } from "../../../state/run.ts";
import { useRunCheckouts } from "../../../state/runCheckouts.ts";
import { useToasts } from "../../../state/toast.ts";
import { BRANCH_ROW_TITLE, CheckoutPicker, repoLaunched } from "./CheckoutPicker.tsx";
import { plan, planRow, project, REPOS, session, status } from "./fixtures.ts";

afterEach(() => {
  cleanup();
  resetRun();
  resetUi();
});

const CHECKOUTS: RunCheckoutInfo[] = [
  { path: "/runs/frontend-feat-old", branch: "feat/old", kind: "run" },
  { path: "/src/frontend", branch: "main", kind: "main" },
  { path: "/wt/t9", branch: "tide/login", kind: "thread", threadId: "t9", title: "Fix login" },
];
const STACK = { selected: ["backend.api", "frontend.web"], pins: { "backend.api.http": 9000 } };

function setup(handlers: Parameters<typeof mockRpc>[0] = {}) {
  const fake = attachFakeStore(modelWith({ projects: { p1: project({ runStack: STACK }) }, threads: { t1: makeThread("t1") } }));
  const rpc = mockRpc({
    "run.profiles.get": () => ({ repos: REPOS }),
    "run.checkouts.list": () => ({ checkouts: CHECKOUTS, branches: ["main", "feat/old", "feat/y"] }),
    ...handlers,
  });
  render(<CheckoutPicker projectId="p1" repoId="l1" repoLabel="frontend" threadId="t1" />);
  return { fake, rpc };
}

async function open(): Promise<HTMLElement> {
  const trigger = screen.getByRole("button", { name: "Checkout for frontend" });
  fireEvent.click(trigger);
  return screen.findByRole("listbox", { name: "Checkouts of frontend" });
}

const runStackSets = (fake: ReturnType<typeof attachFakeStore>): unknown[] =>
  fake.dispatch.mock.calls.map((c) => (c as unknown[])[0]).filter((cmd) => (cmd as { type: string }).type === "project.runStack.set");

describe("CheckoutPicker", () => {
  it("lists the default, the checkouts by kind, then the branches without a checkout", async () => {
    setup();
    const list = await open();
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(5));
    const rows = within(list).getAllByRole("option").map((o) => o.textContent);
    expect(rows).toEqual(["Main checkout", "main checkoutmainmain", "Fix logintide/loginthread", "feat/oldrun checkout", "feat/ybranch"]);
    expect(within(list).getByTitle(BRANCH_ROW_TITLE).textContent).toBe("feat/y");
    expect(within(list).getAllByRole("option")[0]?.querySelector("svg")).not.toBeNull();
  });

  it("choosing a branch saves it with the selection and pins intact; nothing restarts with the stack down", async () => {
    const { fake, rpc } = setup();
    const list = await open();
    fireEvent.click(await within(list).findByRole("option", { name: /feat\/y/ }));
    await waitFor(() => expect(runStackSets(fake)).toHaveLength(1));
    expect(runStackSets(fake)[0]).toMatchObject({
      projectId: "p1",
      runStack: { ...STACK, checkouts: { l1: { kind: "branch", branch: "feat/y" } } },
    });
    expect(rpc.mock.calls.some(([m]) => m === "run.start")).toBe(false);
  });

  it("with the stack up it starts again so the server switches the repo, and says what restarted", async () => {
    const started = session(
      { "frontend.web": status("starting") },
      {
        plan: plan([planRow("frontend.web", { repoId: "l1", name: "web" })], {
          switches: [{ repoId: "l1", from: { path: "/src/frontend", branch: "main" }, to: { path: "/wt/t9", branch: "tide/login" }, keys: ["frontend.web"] }],
        }),
      },
    );
    const { rpc } = setup({ "run.start": () => started });
    const live = session(
      { "frontend.web": status("running"), "backend.api": status("running"), "backend.redis": status("exited") },
      { plan: plan([planRow("frontend.web", { repoId: "l1" }), planRow("backend.api"), planRow("backend.redis")]) },
    );
    act(() => useRun.setState({ sessions: { p1: live } }));
    const list = await open();
    fireEvent.click(await within(list).findByRole("option", { name: /Fix login/ }));
    await waitFor(() => expect(rpc.mock.calls.some(([m]) => m === "run.start")).toBe(true));
    expect(rpc).toHaveBeenCalledWith("run.start", {
      projectId: "p1",
      threadId: "t1",
      // nothing that is stopped starts; the root is held where the session runs it
      selected: ["frontend.web", "backend.api"],
      pins: STACK.pins,
      checkouts: { l1: { kind: "path", path: "/wt/t9" }, root: { kind: "path", path: "/src/backend" } },
    });
    await waitFor(() => expect(useToasts.getState().toasts.map((t) => t.text)).toContain("frontend → tide/login · restarting web"));
  });

  it("the session speaks only for a repo it has services launched from", () => {
    const up = session({ "frontend.web": status("running"), "api.api": status("exited") }, { plan: plan([planRow("frontend.web", { repoId: "l1" }), planRow("api.api", { repoId: "root" })]) });
    expect(repoLaunched(up, "l1")).toBe(true);
    expect(repoLaunched(up, "root")).toBe(false);
  });

  it("removes a run checkout behind the confirm dialog", async () => {
    const { rpc } = setup({ "run.checkouts.remove": () => ({ ok: true }) });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Remove run checkout feat/old" }));
    const dialog = screen.getByRole("dialog", { name: "Remove run checkout" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("run.checkouts.remove", { projectId: "p1", repoId: "l1", path: "/runs/frontend-feat-old" }));
  });

  it("hides on a server without run.checkouts", async () => {
    setup({
      "run.checkouts.list": () => {
        throw new RpcCallError({ code: "method-not-found", message: "unknown method run.checkouts.list" });
      },
    });
    await waitFor(() => expect(useRunCheckouts.getState().lists["p1/l1"]?.unsupported).toBe(true));
    expect(screen.queryByRole("button", { name: "Checkout for frontend" })).toBeNull();
  });
});
