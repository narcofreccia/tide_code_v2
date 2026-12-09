import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MessageItem, isLongPrompt } from "./MessageItem.tsx";
import { useUi } from "../../state/ui.ts";
import { attachFakeStore, makeMessage, makeTurn, modelWith, resetUi } from "../../testHarness.ts";

afterEach(() => {
  cleanup();
  resetUi();
});

const LONG = ["Rank the performance PRs", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7 of the prompt"].join("\n");

describe("long user prompts", () => {
  it("counts lines and characters", () => {
    expect(isLongPrompt("short")).toBe(false);
    expect(isLongPrompt(LONG)).toBe(true);
    expect(isLongPrompt("x".repeat(421))).toBe(true);
  });

  it("fold to a one-line pill that opens to the whole prompt and folds back", () => {
    attachFakeStore(modelWith({}));
    const { container } = render(<MessageItem message={makeMessage("m1", { text: LONG })} />);
    const pill = screen.getByRole("button", { name: /Rank the performance PRs/ });
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(pill.textContent).toContain("line 2 line 3");
    expect(container.querySelector('[data-role="user"]')).toBeNull();
    fireEvent.click(pill);
    expect(container.querySelector('[data-role="user"]')?.textContent).toBe(LONG);
    fireEvent.click(screen.getByRole("button", { name: "Fold prompt" }));
    expect(container.querySelector('[data-role="user"]')).toBeNull();
  });

  it("keeps a short prompt as a plain bubble with its turn snippet for the minimap", () => {
    attachFakeStore(modelWith({}));
    const { container } = render(<MessageItem message={makeMessage("m1", { text: "**fix** the `auth` flow" })} />);
    expect(container.querySelector('[data-role="user"]')?.textContent).toBe("**fix** the `auth` flow");
    expect(container.querySelector("li")?.getAttribute("data-turn-snippet")).toBe("fix the auth flow");
  });
});

describe("reply action strip", () => {
  const reply = makeMessage("a1", { role: "assistant", turnId: "u1", text: "Done.", createdAt: new Date(2026, 11, 4, 16, 40).getTime() });

  it("offers Copy, Fork from this turn and Quote as icons, then the reply's time", () => {
    attachFakeStore(modelWith({}));
    const turn = makeTurn("u1", { status: "completed", startedAt: 0, settledAt: 14_000 });
    render(<MessageItem message={reply} turn={turn} showMeta />);
    expect(screen.getByLabelText("Copy reply")).toBeDefined();
    expect(screen.getByRole("button", { name: "Quote" })).toBeDefined();
    expect(screen.getByText("12/4 16:40")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Fork from this turn" }));
    expect(useUi.getState().threadDialog).toEqual(expect.objectContaining({ kind: "fork", turnId: "u1" }));
  });

  it("offers no fork while the turn runs", () => {
    attachFakeStore(modelWith({}));
    render(<MessageItem message={reply} turn={makeTurn("u1", { status: "running" })} />);
    expect(screen.queryByRole("button", { name: "Fork from this turn" })).toBeNull();
    expect(screen.getByRole("button", { name: "Quote" })).toBeDefined();
  });

  it("leaves a user's stop to the divider instead of a red footer", () => {
    attachFakeStore(modelWith({}));
    const { container } = render(<MessageItem message={reply} turn={makeTurn("u1", { status: "interrupted", startedAt: 0, settledAt: 7100 })} showMeta />);
    expect(container.querySelector('[data-tone="error"]')).toBeNull();
  });
});
