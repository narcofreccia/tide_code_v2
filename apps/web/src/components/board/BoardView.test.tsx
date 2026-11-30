import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { BoardView } from "./BoardView.tsx";
import { MissionControl } from "../mission/MissionControl.tsx";
import { attachFakeStore, makeThread, makeTurn, modelWith, resetUi } from "../../testHarness.ts";
import { setProvidersForTest } from "../../state/providers.ts";
import { resetPorts, usePorts } from "../../state/ports.ts";
import { useUi } from "../../state/ui.ts";

afterEach(() => {
  cleanup();
  resetUi();
  resetPorts();
  useUi.setState({ missionTab: "overview" });
});

const project = { id: "p1", title: "Tide", rootPath: "/src/tide", createdAt: 1, updatedAt: 1 };

function fixture() {
  const model = modelWith({
    projects: { p1: project },
    threads: {
      fresh: makeThread("fresh", { title: "Fresh idea", updatedAt: 1 }),
      busy: makeThread("busy", { title: "Busy one", status: "running", latestTurnId: "u1", updatedAt: 2, worktreePath: "/wt/busy" }),
      pinned: makeThread("pinned", { title: "Pinned card", boardColumn: "done", updatedAt: 3 }),
    },
  });
  model.turns["u1"] = makeTurn("u1", { threadId: "busy", status: "running" });
  return model;
}

describe("BoardView", () => {
  it("places threads in their derived columns and shows live worktree ports", () => {
    setProvidersForTest([]);
    attachFakeStore(fixture());
    usePorts.setState({
      portsByProject: { p1: [{ port: 5173, pid: 9, command: "vite", url: "http://localhost:5173", source: "worktree", threadId: "busy" }] },
    });
    render(<BoardView />);
    expect(within(screen.getByLabelText("Todo")).getByText("Fresh idea")).toBeDefined();
    const progress = within(screen.getByLabelText("In Progress"));
    expect(progress.getByText("Busy one")).toBeDefined();
    expect(progress.getByText(":5173")).toBeDefined();
    expect(within(screen.getByLabelText("Done")).getByText("Pinned card")).toBeDefined();
  });

  it("pins a dropped card to the column and resets a pinned one from the menu", () => {
    setProvidersForTest([]);
    const fake = attachFakeStore(fixture());
    render(<BoardView />);
    const card = screen.getByLabelText("Fresh idea");
    const data = new Map<string, string>();
    const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.drop(screen.getByLabelText("Review / Needs you"), { dataTransfer });
    expect(fake.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "thread.board.set", threadId: "fresh", column: "review" }));

    fireEvent.click(within(screen.getByLabelText("Pinned card")).getByLabelText("Move Pinned card"));
    fireEvent.click(screen.getByText("Reset to auto"));
    expect(fake.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "thread.board.set", threadId: "pinned", column: null }));
  });

  it("opens the new-thread dialog from the Todo column", () => {
    setProvidersForTest([]);
    attachFakeStore(fixture());
    render(<BoardView />);
    fireEvent.click(screen.getByText("New thread"));
    expect(useUi.getState().newThreadProjectId).toBe("p1");
  });

  it("is reached from Mission Control's Board tab", () => {
    setProvidersForTest([]);
    attachFakeStore(fixture());
    render(<MissionControl />);
    fireEvent.click(screen.getByRole("tab", { name: "Board" }));
    expect(useUi.getState().missionTab).toBe("board");
    expect(screen.getByLabelText("Board")).toBeDefined();
  });
});
