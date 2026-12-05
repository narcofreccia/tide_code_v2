import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { isFreshSessionArmed, useFreshSession } from "../../state/freshSession.ts";
import { resetDrafts } from "../../state/drafts.ts";
import { attachFakeStore, makeThread, modelWith, resetUi } from "../../testHarness.ts";
import { Composer } from "./Composer.tsx";

afterEach(() => {
  cleanup();
  resetDrafts();
  resetUi();
  useFreshSession.setState({ armed: {} });
});

function mount(value: string, running = false) {
  const thread = makeThread("t1", { status: running ? "running" : "idle" });
  const sibling = makeThread("t2", { title: "Reports" });
  const fake = attachFakeStore(modelWith({ threads: { t1: thread, t2: sibling } }));
  render(<Composer thread={thread} />);
  const input = screen.getByLabelText<HTMLTextAreaElement>("Message");
  input.focus();
  fireEvent.change(input, { target: { value, selectionStart: value.length } });
  return { fake, input };
}

describe.each([
  { picker: "Mention a thread", partial: "@Rep", completed: "@thread:t2 " },
  { picker: "Slash commands", partial: "/cle", completed: "/clear " },
])("Composer keyboard with $picker open", ({ picker, partial, completed }) => {
  it("lets Shift+Enter and Shift+Tab reach the browser without choosing a suggestion", () => {
    const { fake, input } = mount(partial);
    expect(screen.getByRole("listbox", { name: picker })).toBeDefined();
    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(true);
    expect(input.value).toBe(partial);
    expect(fake.dispatch).not.toHaveBeenCalled();
  });

  it("lets the IME handle Enter and Escape before the picker or running turn", () => {
    const { fake, input } = mount(partial, true);
    expect(screen.getByRole("listbox", { name: picker })).toBeDefined();
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(true);
    fireEvent.compositionEnd(input);
    expect(input.value).toBe(partial);
    expect(screen.getByRole("listbox", { name: picker })).toBeDefined();
    expect(fake.dispatch).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("listbox", { name: picker })).toBeNull();
    expect(fake.dispatch).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(fake.dispatch).toHaveBeenCalledWith({ type: "turn.interrupt", threadId: "t1" });
  });

  it.each(["Enter", "Tab"])("picks with plain %s without sending", (key) => {
    const { fake, input } = mount(partial);
    expect(fireEvent.keyDown(input, { key })).toBe(false);
    expect(input.value).toBe(completed);
    expect(fake.dispatch).not.toHaveBeenCalled();
    expect(isFreshSessionArmed("t1")).toBe(false);
  });

  it.each(["altKey", "metaKey", "ctrlKey"])("sends the typed text with %s + Enter", async (modifier) => {
    const { fake, input } = mount(partial);
    expect(screen.getByRole("listbox", { name: picker })).toBeDefined();
    await act(async () => { fireEvent.keyDown(input, { key: "Enter", [modifier]: true }); });
    expect(fake.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "turn.request", text: partial }));
    expect(screen.queryByRole("listbox", { name: picker })).toBeNull();
  });
});

it("opts the message field out of native predictions and spelling correction", async () => {
  const { fake, input } = mount("i look forwar to it");
  expect(input.getAttribute("writingsuggestions")).toBe("false");
  expect(input.getAttribute("autocorrect")).toBe("off");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
  expect(fake.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "turn.request", text: "i look forwar to it" }));
});

it("selects /clear with Enter and arms the reset only on the next Enter", () => {
  const { fake, input } = mount("/cle");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("/clear ");
  expect(isFreshSessionArmed("t1")).toBe(false);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("");
  expect(isFreshSessionArmed("t1")).toBe(true);
  expect(fake.dispatch).not.toHaveBeenCalled();
});
