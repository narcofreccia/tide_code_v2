import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { RunPlan } from "@tide/contracts";
import { stackServices } from "@tide/client";
import { attachFakeStore, mockRpc, modelWith, resetUi } from "../../../testHarness.ts";
import { resetRun } from "../../../state/run.ts";
import { PlanPreviewDialog } from "./PlanPreviewDialog.tsx";
import { INBOUND_NOTE } from "./PlanMoves.tsx";
import { plan, planRow, project, REPOS } from "./fixtures.ts";

afterEach(() => {
  cleanup();
  resetRun();
  resetUi();
});

const ROWS = [planRow("backend.api", { name: "api", ports: { http: 8001 }, changedFrom: { http: 8000 } }), planRow("frontend.web", { name: "web", ports: { http: 8081 } })];

function renderDialog(initial: RunPlan, handlers: Parameters<typeof mockRpc>[0]) {
  attachFakeStore(modelWith({ projects: { p1: project() } }));
  const rpc = mockRpc(handlers);
  const onClose = vi.fn();
  render(
    <PlanPreviewDialog
      projectId="p1"
      threadId="t1"
      initialPlan={initial}
      initialSelected={["backend.api", "frontend.web"]}
      initialPins={{}}
      services={stackServices(REPOS, undefined)}
      repos={REPOS}
      onClose={onClose}
    />,
  );
  return { rpc, onClose };
}

describe("PlanPreviewDialog moves", () => {
  it("lists moved ports with who holds them; only inbound moves carry the note", () => {
    renderDialog(
      plan(ROWS, {
        moves: [
          { key: "backend.api.http", from: 8000, to: 8001, with: "external pid 41 (python)", pid: 41, inbound: 1 },
          { key: "frontend.web.http", from: 5173, to: 5174, with: "pos_app.metro.http", inbound: 0 },
        ],
      }),
      {},
    );
    const moves = screen.getByRole("region", { name: "Moved ports" });
    const api = moves.querySelector('[data-move="backend.api.http"]') as HTMLElement;
    const web = moves.querySelector('[data-move="frontend.web.http"]') as HTMLElement;
    expect(api.textContent).toContain("api :8000 → :8001 (held by external pid 41 (python))");
    expect(within(api).getByText(INBOUND_NOTE)).toBeDefined();
    expect(api.className).toMatch(/moveNeeds/);
    expect(within(web).queryByText(INBOUND_NOTE)).toBeNull();
    expect(within(api).getByRole("button", { name: "Free :8000" })).toBeDefined();
    expect(within(web).queryByRole("button", { name: /Free/ })).toBeNull();
  });

  it("Free asks first, stops the holder, then re-plans in place", async () => {
    const blocked = plan(ROWS, {
      status: "blocked",
      moves: [],
      conflicts: [{ key: "frontend.web.http", port: 8081, with: "external pid 7 (node dev.js)", reason: "fixed port taken", pid: 7 }],
    });
    const { rpc } = renderDialog(blocked, {
      "run.freePort": () => ({ stopped: true }),
      "run.plan": () => plan(ROWS, { moves: [] }),
    });
    expect((screen.getByRole("button", { name: "Start 2 services" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(screen.getByRole("region", { name: "Conflicts" })).getByRole("button", { name: "Free :8081" }));
    const confirm = screen.getByRole("dialog", { name: "Stop external pid 7 (node dev.js)?" });
    expect(confirm.textContent).toContain("It is listening on :8081.");
    expect(rpc).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Conflicts" })).toBeNull());
    expect(rpc.mock.calls.map(([m]) => m)).toEqual(["run.freePort", "run.plan"]);
    expect(rpc).toHaveBeenCalledWith("run.freePort", { projectId: "p1", port: 8081 });
    expect(rpc).toHaveBeenCalledWith("run.plan", { projectId: "p1", threadId: "t1", selected: ["backend.api", "frontend.web"], pins: {} });
    expect((screen.getByRole("button", { name: "Start 2 services" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
