import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { THREAD_DRAG_TYPE } from "../../lib/mentions.ts";
import { getDraft, resetDrafts } from "../../state/drafts.ts";
import { setProvidersForTest } from "../../state/providers.ts";
import { useToasts } from "../../state/toast.ts";
import { useUi } from "../../state/ui.ts";
import { attachFakeStore, makeThread, modelWith, resetUi } from "../../testHarness.ts";
import { PROVIDER_FIXTURE } from "../settings/fixtures.ts";
import { Composer } from "../thread/Composer.tsx";
import { DRAG_OPEN_DELAY_MS, RailThreadRow } from "./RailThreadRow.tsx";

const pngFile = (name = "shot.png"): File => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
const pdfFile = (name = "spec.pdf"): File => new File([new Uint8Array([1, 2, 3])], name, { type: "application/pdf" });

function fileTransfer(files: File[]) {
  return {
    files,
    items: [],
    types: ["Files"],
    dropEffect: "",
    getData: () => "",
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetDrafts();
  useToasts.setState({ toasts: [] });
  cleanup();
  resetUi();
});

describe("RailThreadRow external file drag-over & drop", () => {
  it("highlights the row and spring-loads the thread after DRAG_OPEN_DELAY_MS, switching workbench focus to split", () => {
    vi.useFakeTimers();
    const t1 = makeThread("t1", { title: "Current" });
    const t2 = makeThread("t2", { title: "Target" });
    attachFakeStore(modelWith({ threads: { t1, t2 } }));
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "workbench" });

    const { container } = render(
      <ul>
        <RailThreadRow thread={t1} siblings={[t1, t2]} />
        <RailThreadRow thread={t2} siblings={[t1, t2]} />
      </ul>,
    );

    const row = container.querySelector<HTMLElement>("[data-rail-thread='t2']")!;
    const dragOver = createEvent.dragOver(row, { dataTransfer: fileTransfer([pngFile()]) });
    fireEvent(row, dragOver);

    expect(dragOver.defaultPrevented).toBe(true);
    expect(row.hasAttribute("data-file-dropping")).toBe(true);
    expect(useUi.getState().selectedThreadId).toBe("t1");

    act(() => void vi.advanceTimersByTime(DRAG_OPEN_DELAY_MS - 1));
    expect(useUi.getState().selectedThreadId).toBe("t1");

    act(() => void vi.advanceTimersByTime(1));
    expect(useUi.getState().selectedThreadId).toBe("t2");
    expect(useUi.getState().view).toBe("thread");
    expect(useUi.getState().focusMode).toBe("split");
  });

  it("cancels spring-load when leaving the row, but ignores child-to-child dragLeave", () => {
    vi.useFakeTimers();
    const t1 = makeThread("t1", { title: "Current" });
    const t2 = makeThread("t2", { title: "Target" });
    attachFakeStore(modelWith({ threads: { t1, t2 } }));
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "split" });

    const { container } = render(
      <ul>
        <RailThreadRow thread={t2} siblings={[t1, t2]} />
      </ul>,
    );

    const row = container.querySelector<HTMLElement>("[data-rail-thread='t2']")!;
    const child = row.querySelector<HTMLElement>("[data-rail-main]")!;
    fireEvent(row, createEvent.dragOver(row, { dataTransfer: fileTransfer([pngFile()]) }));

    // Moving into a child element keeps the highlight and pending timer alive
    const leaveToChild = createEvent.dragLeave(row);
    Object.defineProperty(leaveToChild, "relatedTarget", { value: child });
    fireEvent(row, leaveToChild);
    expect(row.hasAttribute("data-file-dropping")).toBe(true);

    // Leaving the row completely clears the highlight and cancels the timer
    const leaveRow = createEvent.dragLeave(row);
    Object.defineProperty(leaveRow, "relatedTarget", { value: document.body });
    fireEvent(row, leaveRow);
    expect(row.hasAttribute("data-file-dropping")).toBe(false);

    act(() => void vi.advanceTimersByTime(DRAG_OPEN_DELAY_MS * 2));
    expect(useUi.getState().selectedThreadId).toBe("t1");
  });

  it("ignores internal rail thread drags (THREAD_DRAG_TYPE) so @thread mentions do not switch threads", () => {
    vi.useFakeTimers();
    const t1 = makeThread("t1", { title: "Current" });
    const t2 = makeThread("t2", { title: "Other" });
    attachFakeStore(modelWith({ threads: { t1, t2 } }));
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "split" });

    const { container } = render(
      <ul>
        <RailThreadRow thread={t2} siblings={[t1, t2]} />
      </ul>,
    );

    const row = container.querySelector<HTMLElement>("[data-rail-thread='t2']")!;
    const dragOver = createEvent.dragOver(row, {
      dataTransfer: { files: [], items: [], types: [THREAD_DRAG_TYPE], getData: () => "t1" },
    });
    fireEvent(row, dragOver);

    expect(dragOver.defaultPrevented).toBe(false);
    expect(row.hasAttribute("data-file-dropping")).toBe(false);
    act(() => void vi.advanceTimersByTime(DRAG_OPEN_DELAY_MS * 2));
    expect(useUi.getState().selectedThreadId).toBe("t1");
  });

  it("opens the thread and attaches dropped image/file directly into its composer draft", async () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    const t1 = makeThread("t1", { title: "Current" });
    const t2 = makeThread("t2", { title: "Target" });
    attachFakeStore(modelWith({ threads: { t1, t2 } }));
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "workbench" });

    function Harness() {
      const selected = useUi((s) => s.selectedThreadId);
      const activeThread = selected === "t2" ? t2 : t1;
      return (
        <>
          <ul>
            <RailThreadRow thread={t2} siblings={[t1, t2]} />
          </ul>
          <Composer thread={activeThread} />
        </>
      );
    }

    const { container } = render(<Harness />);
    const row = container.querySelector<HTMLElement>("[data-rail-thread='t2']")!;
    const drop = createEvent.drop(row, { dataTransfer: fileTransfer([pngFile(), pdfFile("notes.pdf")]) });
    fireEvent(row, drop);

    expect(drop.defaultPrevented).toBe(true);
    expect(useUi.getState().selectedThreadId).toBe("t2");
    expect(useUi.getState().focusMode).toBe("split");

    await waitFor(() => {
      expect(getDraft("t2")?.images).toHaveLength(1);
      expect(getDraft("t2")?.files).toHaveLength(1);
      expect(screen.getByLabelText("Attached images")).toBeDefined();
      expect(screen.getByLabelText("Attached files").textContent).toContain("notes.pdf");
    });
  });

  it("prevents browser navigation and toasts when dropping a file on an archived thread", async () => {
    setProvidersForTest(PROVIDER_FIXTURE);
    const archived = makeThread("t-old", { title: "Archived", archivedAt: 100 });
    attachFakeStore(modelWith({ threads: { "t-old": archived } }));

    const { container } = render(
      <ul>
        <RailThreadRow thread={archived} siblings={[archived]} />
      </ul>,
    );

    const row = container.querySelector<HTMLElement>("[data-rail-thread='t-old']")!;
    const drop = createEvent.drop(row, { dataTransfer: fileTransfer([pngFile()]) });
    fireEvent(row, drop);

    expect(drop.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(useToasts.getState().toasts.map((t) => t.text)).toContain("Archived thread is read-only");
    });
    expect(getDraft("t-old")).toBeUndefined();
  });
});
