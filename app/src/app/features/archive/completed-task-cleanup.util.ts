import { AppDataComplete } from '../../op-log/model/model-config';
import type { ScopedArchiveEntry } from '../../op-log/sync/scoped-archive-transitions';
import { Task } from '../tasks/task.model';

export interface CompletedTaskPlan {
  live: Task[];
  archived: ScopedArchiveEntry[];
  skipped: number;
}

export const planCompletedTaskCleanup = (
  data: AppDataComplete,
  cutoff: number,
  projectId?: string,
): CompletedTaskPlan => {
  const result: CompletedTaskPlan = { live: [], archived: [], skipped: 0 };
  const tasks = new Map<string, Task>();
  const tiers = new Map<string, ScopedArchiveEntry['tier']>();
  const children = new Map<string, Set<string>>();
  const duplicates = new Set<string>();
  for (const source of ['task', 'archiveYoung', 'archiveOld'] as const) {
    const state = source === 'task' ? data.task : data[source].task;
    for (const task of Object.values(state.entities)) {
      if (!task) continue;
      if (tasks.has(task.id)) duplicates.add(task.id);
      tasks.set(task.id, task);
      if (source !== 'task') tiers.set(task.id, source);
      const parent = task.parentId ?? task.archivedParentId;
      if (parent) {
        const ids = children.get(parent) ?? new Set<string>();
        ids.add(task.id);
        children.set(parent, ids);
      }
    }
  }
  const matches = (task: Task, parentCompletion?: number): boolean => {
    const completion = task.doneOn ?? parentCompletion;
    return (
      (!projectId || task.projectId === projectId) &&
      task.isDone &&
      !!completion &&
      Number.isFinite(completion) &&
      completion < cutoff
    );
  };
  // Count tasks with a known completion date once, even if the tree is skipped.
  for (const task of tasks.values()) {
    if (matches(task)) result.skipped++;
  }
  // Deleting a root cascades to its descendants. Guard both directions of the
  // relationship so a stale reference cannot delete a newer or unrelated task.
  for (const root of tasks.values()) {
    if (!matches(root) || root.parentId || root.archivedParentId) continue;
    const pending = [root.id];
    const tree = new Map<string, Task>();
    let complete = true;
    while (pending.length) {
      const id = pending.pop()!;
      const task = tasks.get(id);
      if (
        !task ||
        !matches(task, root.doneOn) ||
        tree.has(id) ||
        duplicates.has(id) ||
        !task.projectId ||
        task.projectId !== root.projectId ||
        tiers.has(id) !== tiers.has(root.id) ||
        task.id === data.task.currentTaskId ||
        task.issueId ||
        task.issueProviderId ||
        task.issueType
      ) {
        complete = false;
        break;
      }
      const linked = children.get(id);
      if (
        (linked?.size ?? 0) !== task.subTaskIds.length ||
        task.subTaskIds.some((child) => !linked?.has(child))
      ) {
        complete = false;
        break;
      }
      tree.set(id, task);
      pending.push(...task.subTaskIds);
    }
    if (!complete) continue;
    for (const task of tree.values()) {
      const tier = tiers.get(task.id);
      if (tier) result.archived.push({ tier, task });
      else result.live.push(task);
    }
    result.skipped -= [...tree.values()].filter((task) => matches(task)).length;
  }
  return result;
};
