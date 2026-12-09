import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Activity, ActivityOf, Turn } from "@tide/contracts";
import { attachFakeStore, makeThread, makeTurn, modelWithTurns, resetUi } from "../../testHarness.ts";
import { ActivityRow } from "./ActivityRow.tsx";
import { ChildGroup } from "./ChildGroup.tsx";
import { useUi } from "../../state/ui.ts";

const base = { threadId: "t1", turnId: "u1", createdAt: 1, updatedAt: 1 };

const child: ActivityOf<"child"> = {
  ...base,
  id: "c1",
  kind: "child",
  childKey: "task-1",
  name: "explorer",
  description: "map the repo",
  status: "running",
};

const tool: Activity = {
  ...base,
  id: "a1",
  kind: "tool",
  toolUseId: "tu1",
  toolName: "Read",
  input: { file_path: "src/a.ts" },
  status: "running",
  parentToolUseId: "task-1",
};

function setup(status: Turn["status"]): void {
  attachFakeStore(modelWithTurns(makeThread("t1"), [makeTurn("u1", { status })]));
}

afterEach(() => {
  cleanup();
  resetUi();
});

const subagentButton = (): HTMLElement => screen.getByRole("button", { name: /subagent: explorer/ });

describe("ChildGroup settling", () => {
  it("shows a running sub-agent as running while its turn runs", () => {
    setup("running");
    render(
      <ul>
        <ChildGroup child={child} activities={[tool]} />
      </ul>,
    );
    expect(subagentButton().textContent).toContain("…");
    expect(subagentButton().getAttribute("aria-expanded")).toBe("true");
  });

  it("draws a running sub-agent's label with the live shimmer, a settled one plain", () => {
    setup("running");
    const { container, unmount } = render(
      <ul>
        <ChildGroup child={child} activities={[]} />
      </ul>,
    );
    const live = container.querySelector("[data-live-label]");
    expect(live?.textContent).toContain("subagent: explorer");
    unmount();
    setup("completed");
    const settled = render(
      <ul>
        <ChildGroup child={child} activities={[]} />
      </ul>,
    );
    expect(settled.container.querySelector("[data-live-label]")).toBeNull();
    expect(subagentButton().textContent).toContain("subagent: explorer");
  });

  it.each(["completed", "error", "interrupted"] as const)(
    "shows a sub-agent never reported back as 'no result yet' once its turn is %s — no spinner, no check",
    (status) => {
      setup(status);
      render(
        <ul>
          <ChildGroup child={(({ summary: _dropped, ...rest }) => rest)(child)} activities={[tool]} />
        </ul>,
      );
      expect(subagentButton().textContent).not.toContain("…");
      expect(screen.queryByLabelText("done")).toBeNull();
      expect(screen.getAllByText(/running in the background — the thread continues/).length).toBeGreaterThan(0);
      expect(subagentButton().getAttribute("aria-expanded")).toBe("false");
    },
  );

  it("drops the running mark from a tool row whose turn has settled", () => {
    setup("interrupted");
    render(
      <ul>
        <ActivityRow activity={tool} />
      </ul>,
    );
    const row = screen.getByRole("button", { name: /Read/ }).closest("li");
    expect(row?.textContent).not.toContain("…");
  });

  it("keeps the running mark on a tool row while its turn runs", () => {
    setup("running");
    render(
      <ul>
        <ActivityRow activity={tool} />
      </ul>,
    );
    const row = screen.getByRole("button", { name: /Read/ }).closest("li");
    expect(row?.textContent).toContain("…");
  });
});

describe("ChildGroup report", () => {
  const done: ActivityOf<"child"> = {
    ...child,
    status: "done",
    description: "Explore",
    summary: "Findings",
    report: "## Findings\n\n- the stream renders in **Stream.tsx**",
  };

  it("shows name, type pill, state and one-line summary, then the report as markdown on click", () => {
    setup("completed");
    render(
      <ul>
        <ChildGroup child={done} activities={[]} />
      </ul>,
    );
    const button = subagentButton();
    expect(button.textContent).toContain("Explore");
    expect(button.textContent).toContain("Findings");
    expect(screen.getByLabelText("done")).toBeDefined();
    expect(screen.queryByTestId("child-report")).toBeNull();
    fireEvent.click(button);
    const report = screen.getByTestId("child-report");
    expect(report.querySelector("strong")?.textContent).toBe("Stream.tsx");
    expect(report.querySelector("h2")?.textContent).toBe("Findings");
  });

  it("clips a long report behind Show all", () => {
    setup("completed");
    render(
      <ul>
        <ChildGroup child={{ ...done, report: "line\n\n".repeat(400) }} activities={[]} />
      </ul>,
    );
    fireEvent.click(subagentButton());
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByRole("button", { name: "Show less" })).toBeDefined();
  });

  it("keeps the open-as-thread link", () => {
    setup("completed");
    render(
      <ul>
        <ChildGroup child={{ ...done, childThreadId: "t2" }} activities={[]} />
      </ul>,
    );
    expect(screen.getByRole("button", { name: "open as thread" })).toBeDefined();
  });
});

describe("ChildGroup card", () => {
  it("draws the harness mark with a status dot, a plain one-line preview, and `Finished hh:mm`", () => {
    setup("completed");
    const { container } = render(
      <ul>
        <ChildGroup child={{ ...child, status: "done", summary: "**Rebased** `#48486` onto [main](https://x.y/z)\nsecond line" }} activities={[]} />
      </ul>,
    );
    expect(container.querySelector("svg[data-provider='claude']")).not.toBeNull();
    expect(container.querySelector("[data-state='done']")).not.toBeNull();
    const button = subagentButton();
    expect(button.textContent).toContain("Rebased #48486 onto main");
    expect(button.textContent).not.toContain("**");
    expect(button.textContent).not.toContain("second line");
    expect(button.textContent).toContain("Finished");
    expect(button.textContent).toMatch(/\d\d:\d\d/);
  });

  it("uses the delegate thread's harness for its mark and opens that thread", () => {
    const model = modelWithTurns(makeThread("t1"), [makeTurn("u1", { status: "completed" })]);
    model.threads = { ...model.threads, d1: makeThread("d1", { provider: "antigravity", parentThreadId: "t1" }) };
    attachFakeStore(model);
    const { container } = render(
      <ul>
        <ChildGroup child={{ ...child, status: "error", childThreadId: "d1" }} activities={[]} />
      </ul>,
    );
    expect(container.querySelector("svg[data-provider='antigravity']")).not.toBeNull();
    expect(subagentButton().textContent).toContain("Failed");
    fireEvent.click(screen.getByRole("button", { name: "open as thread" }));
    expect(useUi.getState().selectedThreadId).toBe("d1");
  });
});
