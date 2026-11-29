import { emptyReadModel, type Thread } from "@tide/contracts";
import { expect, it } from "vitest";
import { deriveBoardColumn, isBoardPinned, selectBoardColumns } from "./boardSelectors.ts";

const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({
  id, projectId: "p", title: id, provider: "claude", mode: "approval-required",
  interaction: "default", status: "idle", createdAt: 1, updatedAt: 1, ...patch,
});
const done = { latestTurnId: "u", mergedAt: 1, attention: "approval", status: "running" } as const;

it("honors manual pins and prioritizes completion, attention, and active work", () => {
  const model = emptyReadModel();
  const pinned = thread("t", { ...done, boardColumn: "todo" });
  expect(isBoardPinned(pinned)).toBe(true);
  expect(deriveBoardColumn(model, pinned, 10)).toBe("todo");
  expect(isBoardPinned(thread("t", done))).toBe(false);
  expect(deriveBoardColumn(model, thread("t", done), 10)).toBe("done");
  expect(deriveBoardColumn(model, thread("t", { settledAt: 1 }), 10)).toBe("done");
  expect(deriveBoardColumn(model, thread("t", {
    pr: { url: "https://example.test/pr/1", number: 1, state: "merged", updatedAt: 1 },
  }), 10)).toBe("done");
  expect(deriveBoardColumn(model, thread("t", { status: "running", attention: "approval" }), 10)).toBe("review");
  expect(deriveBoardColumn(model, thread("t", { status: "running", snoozedUntil: 11 }), 10)).toBe("in-progress");
});

it("recognizes queued turns and background work", () => {
  const model = emptyReadModel();
  const active = thread("t", { latestTurnId: "u" });
  model.threads.t = active;
  model.turns.u = { id: "u", threadId: "t", status: "queued", requestedAt: 1 };
  expect(deriveBoardColumn(model, active, 10)).toBe("in-progress");
  model.turns.u = { id: "u", threadId: "t", status: "completed", requestedAt: 1, settledAt: 2 };
  model.activities.agent = {
    id: "agent", threadId: "t", turnId: "u", kind: "child", childKey: "agent", name: "Explore",
    status: "running", createdAt: 1, updatedAt: 1,
  };
  expect(deriveBoardColumn(model, active, 10)).toBe("in-progress");
});

it("places new and snoozed threads in todo and idle threads with prior work in review", () => {
  const model = emptyReadModel();
  const snoozed = thread("t", { latestTurnId: "u", snoozedUntil: 11 });
  expect(deriveBoardColumn(model, thread("t"), 10)).toBe("todo");
  expect(deriveBoardColumn(model, snoozed, 10)).toBe("todo");
  expect(deriveBoardColumn(model, snoozed, 11)).toBe("review");
  expect(deriveBoardColumn(model, thread("t", { latestTurnId: "u", status: "error" }), 10)).toBe("review");
});

it("filters board visibility and orders attention first, then most recently updated", () => {
  const model = emptyReadModel();
  model.projects.archived = { id: "archived", rootPath: "/old", title: "Old", createdAt: 1, updatedAt: 1, archivedAt: 2 };
  const threads = [
    thread("lead", { latestTurnId: "u", updatedAt: 6 }),
    thread("request", { attention: "approval", updatedAt: 2 }),
    thread("other-request", { attention: "approval", updatedAt: 3 }),
    thread("review", { latestTurnId: "v", updatedAt: 5 }),
    thread("nested", { role: "delegate", delegatedBy: "lead" }),
    thread("loose", { role: "delegate", delegatedBy: "old" }),
    thread("orphan", { role: "delegate", delegatedBy: "missing" }),
    thread("old", { archivedAt: 2 }),
    thread("side", { role: "side" }),
    thread("expert", { role: "expert" }),
    thread("archived-project", { projectId: "archived" }),
    thread("other-project", { projectId: "other" }),
  ];
  model.threads = Object.fromEntries(threads.map((t) => [t.id, t]));
  const cols = selectBoardColumns(model, { projectId: "p", now: 10 });
  expect(cols.review.map((t) => t.id)).toEqual(["other-request", "request", "lead", "review"]);
  expect(cols.todo.map((t) => t.id)).toEqual(["loose", "orphan"]);
  expect(selectBoardColumns(model, { projectIds: ["archived", "other"], now: 10 }).todo.map((t) => t.id))
    .toEqual(["other-project"]);
});
