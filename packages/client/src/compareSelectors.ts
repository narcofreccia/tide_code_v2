import type { ReadModel, Thread } from "@tide/contracts";

export interface CompareGroup {
  groupId: string;
  projectId: string;
  threads: Thread[];
  createdAt: number;
  updatedAt: number;
}

function byCreation(a: Thread, b: Thread): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

export function selectCompareGroup(model: ReadModel, groupId: string): Thread[] {
  return Object.values(model.threads)
    .filter((thread) => thread.archivedAt === undefined && thread.compareGroupId === groupId)
    .sort(byCreation);
}

export function selectCompareGroups(model: ReadModel, projectId?: string): CompareGroup[] {
  const groups = new Map<string, CompareGroup>();
  for (const thread of Object.values(model.threads)) {
    const groupId = thread.compareGroupId;
    if (groupId === undefined || thread.archivedAt !== undefined) continue;
    if (projectId !== undefined && thread.projectId !== projectId) continue;
    const group = groups.get(groupId);
    if (group === undefined) {
      groups.set(groupId, {
        groupId, projectId: thread.projectId, threads: [thread],
        createdAt: thread.createdAt, updatedAt: thread.updatedAt,
      });
    } else {
      group.threads.push(thread);
      group.createdAt = Math.min(group.createdAt, thread.createdAt);
      group.updatedAt = Math.max(group.updatedAt, thread.updatedAt);
    }
  }
  return Array.from(groups.values(), (group) => {
    group.threads.sort(byCreation);
    group.projectId = group.threads[0]!.projectId;
    return group;
  }).sort((a, b) => b.updatedAt - a.updatedAt || a.groupId.localeCompare(b.groupId));
}
