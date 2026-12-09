import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Stream } from "./Stream.tsx";
import { SCROLL_TO_EVENT } from "./useStreamScroll.ts";
import { useDrafts } from "../../state/drafts.ts";
import { attachFakeStore, makeMessage, makeThread, makeTurn, modelWithTurns, resetUi } from "../../testHarness.ts";

afterEach(() => {
  cleanup();
  resetUi();
  useDrafts.setState({ stash: [] });
});

const thread = makeThread("t1");

function threeTurns() {
  const turns = [1, 2, 3].map((n) => makeTurn(`u${n}`, { status: "completed", requestedAt: n * 10 }));
  const messages = [1, 2, 3].map((n) => makeMessage(`m${n}`, { turnId: `u${n}`, text: `prompt **${n}**`, createdAt: n * 10 }));
  return modelWithTurns(thread, turns, messages);
}

describe("StreamMinimap", () => {
  it("draws one tick per turn, labelled with the plain prompt, and jumps there through the stream's scroll-to", () => {
    attachFakeStore(threeTurns());
    render(<Stream threadId="t1" provider="claude" />);
    const nav = screen.getByRole("navigation", { name: "Turns" });
    const ticks = nav.querySelectorAll("button");
    expect(ticks).toHaveLength(3);
    expect(ticks[1]?.getAttribute("aria-label")).toBe("Turn 2: prompt 2");
    const heard = vi.fn();
    window.addEventListener(SCROLL_TO_EVENT, heard);
    fireEvent.click(ticks[2]!);
    window.removeEventListener(SCROLL_TO_EVENT, heard);
    expect((heard.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ threadId: "t1", rowKey: "m3" });
  });

  it("stays away for a single turn", () => {
    attachFakeStore(modelWithTurns(thread, [makeTurn("u1", { status: "completed" })], [makeMessage("m1", { turnId: "u1" })]));
    render(<Stream threadId="t1" provider="claude" />);
    expect(screen.queryByRole("navigation", { name: "Turns" })).toBeNull();
  });
});

describe("Stream run interrupted", () => {
  it("closes a stopped turn with `You stopped after 7.1s` and a `Run interrupted` divider", () => {
    const turn = makeTurn("u1", { status: "interrupted", startedAt: 1000, settledAt: 8100 });
    attachFakeStore(modelWithTurns(thread, [turn], [makeMessage("m1", { turnId: "u1", text: "go" })]));
    render(<Stream threadId="t1" provider="claude" />);
    expect(screen.getByText("You stopped after 7.1s")).toBeDefined();
    const divider = screen.getByTestId("run-interrupted");
    expect(divider.textContent).toContain("Run interrupted");
    expect(divider.textContent).toContain("Stopped by user");
  });
});

describe("Stream stash pill", () => {
  it("floats `Stash N` while prompts sit on the stash, in the thread column only", () => {
    attachFakeStore(threeTurns());
    useDrafts.setState({ stash: [{ id: "s1", text: "keep this for later", images: [], updatedAt: 1 }] });
    const { unmount } = render(<Stream threadId="t1" provider="claude" />);
    const pill = screen.getByRole("button", { name: "Stash, 1 prompt" });
    expect(pill.textContent).toContain("Stash");
    fireEvent.click(pill);
    expect(screen.getByRole("button", { name: "keep this for later" })).toBeDefined();
    unmount();
    render(<Stream threadId="t1" provider="claude" hotkeys={false} />);
    expect(screen.queryByRole("button", { name: /^Stash/ })).toBeNull();
  });
});
