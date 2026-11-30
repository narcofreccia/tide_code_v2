import { emptyReadModel, replay } from "@tide/contracts";
import { expect, it } from "vitest";
import { decide } from "./index.ts";

it.each(["race", undefined])("projects a created thread's optional compare group (%s)", (compareGroupId) => {
  const ctx = { now: 1000, newId: () => "project" };
  const project = decide(emptyReadModel(), { type: "project.create", title: "T", rootPath: "/repo" }, ctx);
  if (!project.ok) throw new Error(project.error.message);
  const model = replay(emptyReadModel(), project.events.map((event, i) => ({ seq: i + 1, ts: ctx.now, event })));
  const result = decide(model, {
    type: "thread.create", projectId: "project", provider: "claude",
    ...(compareGroupId !== undefined ? { compareGroupId } : {}),
  }, { ...ctx, newId: () => "thread" });
  if (!result.ok) throw new Error(result.error.message);
  const next = replay(model, result.events.map((event, i) => ({ seq: model.seq + i + 1, ts: ctx.now, event })));
  expect(next.threads.thread?.compareGroupId).toBe(compareGroupId);
  expect(Object.hasOwn(next.threads.thread!, "compareGroupId")).toBe(compareGroupId !== undefined);
});
