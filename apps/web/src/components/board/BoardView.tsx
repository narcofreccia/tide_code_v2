import { useState } from "react";
import { BOARD_COLUMNS, selectBoardColumns } from "@tide/client";
import type { BoardColumn } from "@tide/contracts";
import { useModel } from "../../state/model.ts";
import { useUi } from "../../state/ui.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import { BoardCard, COLUMN_LABEL, setBoardColumn } from "./BoardCard.tsx";
import styles from "./BoardView.module.css";

/**
 * Todo · In Progress · Review / Needs you · Done. Columns follow live thread state; dropping
 * a card (or "Move to…") pins it to a column until "Reset to auto".
 */
export function BoardView({ projectId }: { projectId?: string }) {
  const model = useModel((s) => s.model);
  const [over, setOver] = useState<BoardColumn | null>(null);
  const columns = selectBoardColumns(model, projectId === undefined ? {} : { projectId });
  const newThread = (): void => {
    const target = projectId ?? Object.values(model.projects).find((p) => p.archivedAt === undefined)?.id;
    if (target !== undefined) useUi.getState().openNewThread({ projectId: target });
  };
  return (
    <div className={styles.board} role="group" aria-label="Board">
      {BOARD_COLUMNS.map((column) => (
        <section
          key={column}
          className={styles.column}
          aria-label={COLUMN_LABEL[column]}
          data-over={over === column ? "true" : undefined}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            setOver(column);
          }}
          onDragLeave={() => setOver((c) => (c === column ? null : c))}
          onDrop={(e) => {
            e.preventDefault();
            setOver(null);
            const threadId = e.dataTransfer.getData("text/plain");
            if (threadId !== "" && model.threads[threadId] !== undefined) setBoardColumn(threadId, column);
          }}
        >
          <header className={styles.columnHead}>
            <h2 className={styles.columnTitle}>{COLUMN_LABEL[column]}</h2>
            <span className={styles.count}>{columns[column].length}</span>
            {column === "todo" ? (
              <Button variant="quiet" onClick={newThread} title="Start a new thread">
                <Icon name="plus" size={12} />
                New thread
              </Button>
            ) : null}
          </header>
          <ul className={styles.cards}>
            {columns[column].map((thread) => (
              <BoardCard key={thread.id} thread={thread} column={column} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
