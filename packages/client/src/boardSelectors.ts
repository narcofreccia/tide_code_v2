import type { BoardColumn, ReadModel, Thread } from "@tide/contracts";
import { countBackgroundAgents } from "./backgroundAgents.ts";

export const BOARD_COLUMNS = ["todo", "in-progress", "review", "done"] as const;

export function isBoardPinned(thread: Thread): boolean {
  return thread.boardColumn !== undefined;
}

export function deriveBoardColumn(model: ReadModel, thread: Thread, now = Date.now()): BoardColumn {
  if (thread.boardColumn !== undefined) return thread.boardColumn;
  if (thread.settledAt !== undefined || thread.mergedAt !== undefined || thread.pr?.state === "merged") return "done";
  if (thread.attention !== undefined) return "review";
  if (
    thread.status === "running" ||
    Object.values(model.turns).some((turn) => turn.threadId === thread.id && turn.status === "queued") ||
    countBackgroundAgents(model, thread.id) > 0
  ) return "in-progress";
  if (thread.latestTurnId === undefined || (thread.snoozedUntil !== undefined && thread.snoozedUntil > now)) return "todo";
  return "review";
}

export function selectBoardColumns(
  model: ReadModel,
  options: { projectId?: string; projectIds?: readonly string[]; now?: number } = {},
): Record<BoardColumn, Thread[]> {
  const columns: Record<BoardColumn, Thread[]> = { todo: [], "in-progress": [], review: [], done: [] };
  const now = options.now ?? Date.now();
  for (const thread of Object.values(model.threads)) {
    if (thread.archivedAt !== undefined || model.projects[thread.projectId]?.archivedAt !== undefined) continue;
    if (thread.role === "side" || thread.role === "expert") continue;
    const parentId = thread.delegatedBy ?? (thread.role === "delegate" ? thread.parentThreadId : undefined);
    const parent = parentId !== undefined ? model.threads[parentId] : undefined;
    if (parent !== undefined && parent.archivedAt === undefined) continue;
    if (options.projectId !== undefined && options.projectId !== thread.projectId) continue;
    if (options.projectIds !== undefined && !options.projectIds.includes(thread.projectId)) continue;
    columns[deriveBoardColumn(model, thread, now)].push(thread);
  }
  for (const column of BOARD_COLUMNS) {
    columns[column].sort((a, b) =>
      (column === "review" ? Number(b.attention !== undefined) - Number(a.attention !== undefined) : 0) ||
      b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
  }
  return columns;
}
