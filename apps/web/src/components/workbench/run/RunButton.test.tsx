import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { RunPlan } from "@tide/contracts";
import { attachFakeStore, makeThread, mockRpc, mockStream, modelWith, resetUi } from "../../../testHarness.ts";
import { openRunPanel, resetRun, useRun } from "../../../state/run.ts";
import { RunButton } from "./RunButton.tsx";
import { RunReviewHost } from "./RunReviewHost.tsx";
import { INBOUND_NOTE } from "./PlanMoves.tsx";
import { plan, planRow, project, REPOS, session, status } from "./fixtures.ts";

afterEach(() => {
  cleanup();
  resetRun();
  resetUi();
});

const ROWS = [planRow("backend.api", { name: "api" }), planRow("frontend.web", { name: "web", ports: { http: 8082 }, changedFrom: { http: 8081 } })];

function setup(planned: RunPlan) {
  attachFakeStore(modelWith({ projects: { p1: project() }, threads: { t1: makeThread("t1", { projectId: "p1" }) } }));
  const rpc = mockRpc({
    "run.profiles.get": () => ({ repos: REPOS }),
    "run.plan": () => planned,
    "run.start": () => session({ "backend.api": status("starting") }),
  });
  const { streams } = mockStream();
  render(
    <>
      <RunButton threadId="t1" />
      <RunReviewHost />
    </>,
  );
  const push = (chunk: unknown): void => act(() => streams.find((s) => s.method === "run.subscribe")?.push(chunk));
  return { rpc, push };
}

describe("RunButton", () => {
  it("starts a clean plan in one click, without the dialog", async () => {
    const { rpc } = setup(plan(ROWS, { moves: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Run stack" }));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("run.start", expect.objectContaining({ projectId: "p1", threadId: "t1" })));
    expect(screen.queryByRole("dialog", { name: "Start stack" })).toBeNull();
  });

  it("opens the plan dialog when a moved port has services pointing at it", async () => {
    const { rpc } = setup(plan(ROWS, { moves: [{ key: "frontend.web.http", from: 8081, to: 8082, with: "pos_app.metro.http", inbound: 2 }] }));
    fireEvent.click(screen.getByRole("button", { name: "Run stack" }));
    const dialog = await screen.findByRole("dialog", { name: "Start stack" });
    const moves = within(dialog).getByRole("region", { name: "Moved ports" });
    expect(moves.textContent).toContain("web :8081 → :8082");
    expect(within(moves).getByText(INBOUND_NOTE)).toBeDefined();
    expect(rpc).not.toHaveBeenCalledWith("run.start", expect.anything());
  });

  it("shows N/M while up and opens the Run panel on click; the store flag opens it too", async () => {
    const { push } = setup(plan(ROWS, { moves: [] }));
    push({ kind: "snapshot", session: session({ "backend.api": status("running"), "frontend.web": status("running") }) });
    const main = screen.getByRole("button", { name: "Run stack: 2 of 2 up" });
    expect(main.textContent).toBe("2/2");
    fireEvent.click(main);
    expect(await screen.findByRole("dialog", { name: "Run stack panel" })).toBeDefined();
    expect(screen.getByLabelText("Run stack")).toBeDefined();
    expect(useRun.getState().panelOpen.t1).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Run stack panel" })).toBeNull();
    expect(useRun.getState().panelOpen.t1).toBeUndefined();
    act(() => openRunPanel("t1"));
    expect(screen.getByRole("dialog", { name: "Run stack panel" })).toBeDefined();
  });

  it("shows the starting count while services come up", () => {
    const { push } = setup(plan(ROWS, { moves: [] }));
    push({ kind: "snapshot", session: session({ "backend.api": status("running"), "frontend.web": status("starting") }) });
    expect(screen.getByRole("button", { name: "Run stack: 1 of 2 up" }).textContent).toBe("1/2");
  });
});
