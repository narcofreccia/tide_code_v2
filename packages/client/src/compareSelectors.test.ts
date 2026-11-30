import { emptyReadModel, type Thread } from "@tide/contracts";
import { expect, it } from "vitest";
import { selectCompareGroup, selectCompareGroups } from "./index.ts";

function thread(id: string, fields: Partial<Thread> = {}): Thread {
  return {
    id, projectId: "p", title: id, provider: "claude", mode: "approval-required",
    interaction: "default", status: "idle", createdAt: 2, updatedAt: 4, ...fields,
  };
}

const model = {
  ...emptyReadModel(),
  threads: {
    b: thread("b", { compareGroupId: "race", updatedAt: 5 }),
    a: thread("a", { compareGroupId: "race", updatedAt: 8 }),
    first: thread("first", { compareGroupId: "race", createdAt: 1 }),
    archived: thread("archived", { compareGroupId: "race", archivedAt: 0, createdAt: 0, updatedAt: 99 }),
    other: thread("other", { compareGroupId: "new", projectId: "other", updatedAt: 10 }),
    old: thread("old", { compareGroupId: "old", archivedAt: 7 }),
    solo: thread("solo"),
  },
};

it("selects live group members by creation time and then ID", () => {
  expect(selectCompareGroup(model, "race").map(({ id }) => id)).toEqual(["first", "a", "b"]);
  expect(selectCompareGroup(model, "old")).toEqual([]);
  expect(selectCompareGroup(model, "missing")).toEqual([]);
});

it("summarizes live groups by newest activity and filters by project", () => {
  const race = {
    groupId: "race", projectId: "p",
    threads: [model.threads.first, model.threads.a, model.threads.b],
    createdAt: 1, updatedAt: 8,
  };
  expect(selectCompareGroups(model)).toEqual([
    { groupId: "new", projectId: "other", threads: [model.threads.other], createdAt: 2, updatedAt: 10 },
    race,
  ]);
  expect(selectCompareGroups(model, "p")).toEqual([race]);
  expect(selectCompareGroups(model, "missing")).toEqual([]);
});
