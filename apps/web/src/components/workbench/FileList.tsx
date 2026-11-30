import { useEffect, useRef } from "react";
import type { DiffFile } from "@tide/contracts";
import { diffStatus, linkedKey, type LinkedDiffGroup } from "../../lib/linkedDiff.ts";
import { uniqueByPath } from "../../lib/diffStats.ts";
import { joinPath } from "../../lib/paths.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
import styles from "./FileList.module.css";
import { plural } from "../../lib/format.ts";

const GLYPH: Record<DiffFile["status"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R" };

function splitPath(path: string): { dir: string; base: string } {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? { dir: "", base: path } : { dir: path.slice(0, cut + 1), base: path.slice(cut + 1) };
}

interface Row {
  key: string;
  path: string;
  status: DiffFile["status"];
  additions?: number;
  deletions?: number;
  /** hover text: the absolute path for linked rows */
  title: string;
}

function mainRows(files: DiffFile[]): Row[] {
  return uniqueByPath(files).map((file) => ({
    key: file.path,
    path: file.path,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    title: file.path,
  }));
}

function linkedRows(group: LinkedDiffGroup): Row[] {
  return uniqueByPath(group.files).map((file) => ({
    key: linkedKey(group, file.path),
    path: file.path,
    status: diffStatus(file.status),
    title: joinPath(group.path, file.path),
  }));
}

interface ReviewProps {
  reviewed: boolean;
  comments: number;
  onToggle: () => void;
}

function FileRow({
  row,
  selected,
  onSelect,
  review,
}: {
  row: Row;
  selected: boolean;
  onSelect: () => void;
  review?: ReviewProps | undefined;
}) {
  const { dir, base } = splitPath(row.path);
  return (
    <li className={review ? styles.reviewRow : ""}>
      {review ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={review.reviewed}
          aria-label={`Mark ${row.path} reviewed`}
          title={review.reviewed ? "Reviewed — click to unmark" : "Mark reviewed"}
          className={`${styles.check} ${review.reviewed ? styles.checked : ""}`}
          onClick={review.onToggle}
        >
          {review.reviewed ? <Icon name="check" size={11} /> : null}
        </button>
      ) : null}
      <button
        type="button"
        role="option"
        aria-selected={selected}
        className={`${styles.row} ${selected ? styles.active : ""}`}
        onClick={onSelect}
        title={row.title}
      >
        <span className={`${styles.glyph} ${styles[row.status]}`} aria-label={row.status}>
          {GLYPH[row.status]}
        </span>
        <span className={styles.path}>
          <span className={styles.dir}>{dir}</span>
          <span className={styles.base}>{base}</span>
        </span>
        {review && review.comments > 0 ? (
          <span className={styles.badge} title={`${plural(review.comments, "review comment")}`}>
            {review.comments}
          </span>
        ) : null}
        {row.additions === undefined && row.deletions === undefined ? null : (
          <span className={styles.stats}>
            <span className={styles.add}>+{row.additions ?? 0}</span>{" "}
            <span className={styles.del}>−{row.deletions ?? 0}</span>
          </span>
        )}
      </button>
    </li>
  );
}

/**
 * Left column of the Changes tab: one row per changed file, ↑/↓ to move. Files a
 * turn changed in a linked repository follow the main repo's, under a header
 * naming the link.
 */
export function FileList({
  files,
  linked = [],
  selected,
  onSelect,
  onRevertLinked,
  revertLimit,
  collapsed,
  onToggle,
  onToggleReviewed,
  isReviewed,
  commentCounts,
}: {
  files: DiffFile[];
  /** linked-repo groups, rendered below the main files */
  linked?: LinkedDiffGroup[];
  /** the selected row key: a path for main files, `linkedKey()` for linked ones */
  selected: string | undefined;
  onSelect: (key: string) => void;
  /** absent hides the per-group revert action */
  onRevertLinked?: (group: LinkedDiffGroup) => void;
  /** why the revert is off on this device (limited access); undefined when it can run */
  revertLimit?: string | undefined;
  collapsed: boolean;
  onToggle: () => void;
  /** present = per-file "mark reviewed" checkmarks; the key matches `onSelect` */
  onToggleReviewed?: (key: string) => void;
  isReviewed?: (key: string) => boolean;
  /** draft review comments per file key */
  commentCounts?: Record<string, number>;
}) {
  const reviewFor = (row: Row): ReviewProps | undefined =>
    onToggleReviewed
      ? {
          reviewed: isReviewed?.(row.key) === true,
          comments: commentCounts?.[row.path] ?? 0,
          onToggle: () => onToggleReviewed(row.key),
        }
      : undefined;
  const list = useRef<HTMLUListElement>(null);
  const rows = [...mainRows(files), ...linked.flatMap(linkedRows)];
  const index = rows.findIndex((r) => r.key === selected);

  useEffect(() => {
    const row = index >= 0 ? list.current?.querySelectorAll("button[role=option]")[index] : null;
    row?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  if (collapsed) {
    return (
      <div className={styles.collapsed}>
        <Button variant="quiet" onClick={onToggle} title="Show files" aria-label="Show files">
          <Icon name="chevronRight" size={14} />
        </Button>
        <span className={styles.count}>{rows.length}</span>
      </div>
    );
  }

  const move = (delta: number): void => {
    if (rows.length === 0) return;
    const next = rows[Math.min(rows.length - 1, Math.max(0, (index === -1 ? 0 : index) + delta))];
    if (next) onSelect(next.key);
  };

  return (
    <div className={styles.panel}>
      <div className={styles.head}>
        <span className={styles.heading}>
          {plural(rows.length, "file")}
          {onToggleReviewed ? (
            <span className={styles.reviewedCount}>
              {" · "}
              {rows.filter((r) => isReviewed?.(r.key) === true).length}/{rows.length} reviewed
            </span>
          ) : null}
        </span>
        <Button variant="quiet" onClick={onToggle} title="Hide files" aria-label="Hide files">
          <Icon name="chevronRight" size={14} className={styles.flip ?? ""} />
        </Button>
      </div>
      <ul
        className={styles.list}
        ref={list}
        role="listbox"
        aria-label="Changed files"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") move(1);
          else if (e.key === "ArrowUp") move(-1);
          else return;
          e.preventDefault();
        }}
      >
        {mainRows(files).map((row) => (
          <FileRow
            key={row.key}
            row={row}
            selected={row.key === selected}
            onSelect={() => onSelect(row.key)}
            review={reviewFor(row)}
          />
        ))}
        {linked.map((group) => (
          <li key={group.linkId} className={styles.group}>
            <div className={styles.groupHead}>
              <span className={styles.groupLabel} title={group.path}>
                {group.label} <span className={styles.groupPath}>— {group.path}</span>
              </span>
              {onRevertLinked ? (
                <Button
                  variant="quiet"
                  className={styles.revert}
                  disabled={revertLimit !== undefined}
                  onClick={() => onRevertLinked(group)}
                  title={revertLimit ?? `Revert changes in ${group.label}`}
                >
                  Revert linked changes
                </Button>
              ) : null}
            </div>
            <ul className={styles.groupList}>
              {linkedRows(group).map((row) => (
                <FileRow
                  key={row.key}
                  row={row}
                  selected={row.key === selected}
                  onSelect={() => onSelect(row.key)}
                  review={reviewFor(row)}
                />
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
