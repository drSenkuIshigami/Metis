import { Task, TaskState } from '../task.model';

/** Collect every descendant, including children whose parent link has arrived
 * before the ordered child list during operation replay. */
export const collectTaskSubtreeIds = (
  rootIds: readonly string[],
  entities: TaskState['entities'],
): string[] => {
  const children = new Map<string, string[]>();
  for (const task of Object.values(entities)) {
    if (task?.parentId) {
      const siblings = children.get(task.parentId) ?? [];
      siblings.push(task.id);
      children.set(task.parentId, siblings);
    }
  }
  const seen = new Set<string>();
  const pending = [...rootIds].reverse();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const ordered = [...(entities[id]?.subTaskIds ?? []), ...(children.get(id) ?? [])];
    for (let i = ordered.length - 1; i >= 0; i--) pending.push(ordered[i]);
  }
  return [...seen];
};

/** A task cannot be attached to itself or any of its descendants. */
export const wouldCreateTaskCycle = (
  taskId: string,
  parentId: string,
  entities: Record<string, Pick<Task, 'id' | 'parentId'> | undefined>,
): boolean => {
  const visited = new Set<string>();
  let current: string | undefined = parentId;
  while (current) {
    if (current === taskId || visited.has(current)) return true;
    visited.add(current);
    current = entities[current]?.parentId;
  }
  return false;
};

/** Return one deterministic root for each corrupt parent cycle. */
export const findTaskCycleBreakIds = (
  entities: Record<string, Pick<Task, 'id' | 'parentId'> | undefined>,
): string[] => {
  const finished = new Set<string>();
  const roots: string[] = [];
  for (const id of Object.keys(entities)) {
    const positions = new Map<string, number>();
    const path: string[] = [];
    let current: string | undefined = id;
    while (current && entities[current] && !finished.has(current)) {
      const cycleAt = positions.get(current);
      if (cycleAt !== undefined) {
        roots.push(path.slice(cycleAt).sort()[0]);
        break;
      }
      positions.set(current, path.length);
      path.push(current);
      current = entities[current]?.parentId;
    }
    for (const visited of path) finished.add(visited);
  }
  return roots;
};
