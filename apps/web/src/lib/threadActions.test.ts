import { afterEach, describe, expect, it } from "vitest";
import { clearArchived, planArchivedClear, respondApproval, updateThread } from "./threadActions.ts";
import { errorText } from "./dispatchOrToast.ts";
import { useToasts } from "../state/toast.ts";
import { attachFakeStore, makeThread, modelWith, resetUi } from "../testHarness.ts";

/** What the wire hands back: a machine code plus a human message. */
class WireError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

afterEach(() => {
  resetUi();
  useToasts.setState({ toasts: [] });
});

const texts = (): string[] => useToasts.getState().toasts.map((t) => t.text);

describe("command failures reach the user", () => {
  it("toasts the server's message when a denied approval is refused", async () => {
    const fake = attachFakeStore(modelWith({}));
    fake.dispatch.mockRejectedValue(new WireError("conflict", "the turn already ended"));

    respondApproval("t1", "req-1", "decline");
    await Promise.resolve();
    await Promise.resolve();

    expect(texts()).toEqual(["Answering the approval failed: the turn already ended"]);
  });

  it("names the action that failed", async () => {
    const fake = attachFakeStore(modelWith({}));
    fake.dispatch.mockRejectedValue(new WireError("not-found", "no such thread"));

    updateThread("t1", { title: "x" });
    await Promise.resolve();
    await Promise.resolve();

    expect(texts()).toEqual(["Updating the thread failed: no such thread"]);
  });

  it("falls back to the error code when the server sent no message", () => {
    expect(errorText(new WireError("busy", ""))).toBe("busy");
    expect(errorText(new WireError("busy", "engine is busy"))).toBe("engine is busy");
  });
});

describe("clearing the archive", () => {
  const at = 1_764_547_200_000;
  // a (archived) → b (archived fork) ; c (archived) → d (delegate still in the rail) ; e (archived, conversation) ; f running
  const model = modelWith({
    threads: {
      a: makeThread("a", { archivedAt: at }),
      b: makeThread("b", { archivedAt: at, parentThreadId: "a" }),
      c: makeThread("c", { archivedAt: at }),
      d: makeThread("d", { delegatedBy: "c" }),
      e: makeThread("e", { archivedAt: at }),
      f: makeThread("f", { archivedAt: at, status: "running" }),
    },
  });
  const archived = ["a", "b", "c", "e", "f"].map((id) => ({ id }));

  it("deletes archived threads with conversations, once per subtree, and keeps those with a live child", () => {
    const plan = planArchivedClear(model, archived);
    expect(plan.roots.sort()).toEqual(["a", "e"]);
    expect(plan.count).toBe(3);
    expect(plan.kept).toBe(2);
  });

  it("dispatches one cascading delete per root and reports the count", async () => {
    const fake = attachFakeStore(model);
    clearArchived(planArchivedClear(model, archived));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(fake.dispatch.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining([
        { type: "thread.delete", threadId: "a", cascade: true },
        { type: "thread.delete", threadId: "e", cascade: true },
      ]),
    );
    expect(fake.dispatch).toHaveBeenCalledTimes(2);
    expect(texts()).toEqual(["Deleted 3 archived threads"]);
  });
});
