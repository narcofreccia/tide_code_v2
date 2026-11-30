import { isBoardPinned } from "@tide/client";
import type { BoardColumn, Thread } from "@tide/contracts";
import { BOARD_COLUMNS } from "@tide/client";
import { openPortInPreview } from "../../lib/portActions.ts";
import { requestArchive } from "../../lib/threadActions.ts";
import { threadHarnessLabel } from "../../lib/vocab.ts";
import { dispatchOrToast } from "../../lib/dispatchOrToast.ts";
import { useProvidersSnapshot } from "../../state/providers.ts";
import { useThreadPorts } from "../../state/ports.ts";
import { useUi } from "../../state/ui.ts";
import { CHANGES_TAB, setActiveTab } from "../../state/workbench.ts";
import { CompareChip } from "../compare/CompareChip.tsx";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Pill } from "../ui/Pill.tsx";
import { Popover } from "../ui/Popover.tsx";
import { ThreadGlyph } from "../ui/StatusGlyph.tsx";
import { PrBadge } from "../ui/VcsBadges.tsx";
import styles from "./BoardView.module.css";

export const COLUMN_LABEL: Record<BoardColumn, string> = {
  todo: "Todo",
  "in-progress": "In Progress",
  review: "Review / Needs you",
  done: "Done",
};

export function setBoardColumn(threadId: string, column: BoardColumn | null): void {
  dispatchOrToast("Moving the thread", { type: "thread.board.set", threadId, column });
}

/** Keyboard / touch alternative to dragging: move to a column, or hand the card back to auto. */
function MoveMenu({ thread, column }: { thread: Thread; column: BoardColumn }) {
  return (
    <Popover
      variant="quiet"
      label={<Icon name="more" label={`Move ${thread.title}`} />}
      title={`Move ${thread.title}`}
      align="end"
    >
      {(close) => (
        <div className={styles.menu} role="menu" aria-label="Move to">
          <span className={styles.menuHead}>Move to…</span>
          {BOARD_COLUMNS.filter((c) => c !== column).map((c) => (
            <Button key={c} variant="quiet" role="menuitem" onClick={() => { close(); setBoardColumn(thread.id, c); }}>
              {COLUMN_LABEL[c]}
            </Button>
          ))}
          {isBoardPinned(thread) ? (
            <Button variant="quiet" role="menuitem" onClick={() => { close(); setBoardColumn(thread.id, null); }}>
              Reset to auto
            </Button>
          ) : null}
        </div>
      )}
    </Popover>
  );
}

export function BoardCard({ thread, column }: { thread: Thread; column: BoardColumn }) {
  const providers = useProvidersSnapshot();
  const ports = useThreadPorts(thread.projectId, thread.id);
  const open = (): void => useUi.getState().selectThread(thread.id);
  const diff = (): void => {
    const ui = useUi.getState();
    ui.selectThread(thread.id);
    ui.setFocusMode("split");
    setActiveTab(thread.id, CHANGES_TAB);
  };
  return (
    <li
      className={styles.card}
      draggable
      aria-label={thread.title}
      data-pinned={isBoardPinned(thread) ? "true" : undefined}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", thread.id);
        e.dataTransfer.effectAllowed = "move";
      }}
    >
      <div className={styles.cardHead}>
        <ThreadGlyph thread={thread} />
        <button type="button" className={styles.title} onClick={open}>{thread.title}</button>
        {isBoardPinned(thread) ? (
          <span className={styles.pinned} title="Pinned to this column. Reset to auto from the menu">
            <Icon name="pin" size={12} label="Pinned" />
          </span>
        ) : null}
        <MoveMenu thread={thread} column={column} />
      </div>
      <div className={styles.meta}>
        <span>{threadHarnessLabel(providers, thread)}</span>
        {thread.branch !== undefined ? <span className={styles.branch}>⎇ {thread.branch}</span> : null}
        {thread.pr ? <PrBadge pr={thread.pr} /> : null}
        <CompareChip thread={thread} />
        {thread.attention !== undefined ? <Pill tone="needs" size="sm">needs you</Pill> : null}
        {ports.map((port) => (
          <button
            key={`${port.port}-${port.pid}`}
            type="button"
            className={styles.port}
            title={`${port.command} (pid ${port.pid}). Open in Preview`}
            onClick={() => openPortInPreview(thread.projectId, port, thread.id)}
          >
            <span className={styles.dot} aria-hidden="true" />:{port.port}
          </button>
        ))}
      </div>
      <div className={styles.actions}>
        <Button variant="quiet" onClick={open}>Open</Button>
        <Button variant="quiet" onClick={diff}>Diff</Button>
        <Button variant="quiet" onClick={() => requestArchive(thread)}>Archive</Button>
      </div>
    </li>
  );
}
