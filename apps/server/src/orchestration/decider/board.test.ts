import { emptyReadModel, type Thread } from "@tide/contracts";
import { expect, it } from "vitest";
import { decide } from "./index.ts";

const thread: Thread = {
  id: "t", projectId: "p", title: "Board", provider: "claude", mode: "approval-required",
  interaction: "default", status: "idle", createdAt: 1, updatedAt: 1,
};
const ctx = { now: 2, newId: () => "unused" };
const command = { type: "thread.board.set", commandId: "cmd", threadId: thread.id, column: "done" } as const;

it.each(["done", null] as const)("emits the requested board column %s", (column) => {
  const model = { ...emptyReadModel(), threads: { t: thread } };
  expect(decide(model, { ...command, column }, ctx)).toEqual({
    ok: true, events: [{ type: "thread.board.changed", threadId: "t", column, at: 2 }],
  });
});

it("rejects missing and archived threads", () => {
  const model = emptyReadModel();
  expect(decide(model, command, ctx)).toMatchObject({ ok: false, error: { code: "not-found" } });
  expect(decide({ ...model, threads: { t: { ...thread, archivedAt: 1 } } }, command, ctx))
    .toMatchObject({ ok: false, error: { code: "conflict" } });
});
