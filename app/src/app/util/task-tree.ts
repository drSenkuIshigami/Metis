/** Resolve ancestors from the immediate parent to the root, ignoring broken links and cycles. */
export const getTaskAncestors = <T extends { id: string; parentId?: string | null }>(
  task: T,
  entities: Readonly<Record<string, T | undefined>>,
): T[] => {
  const ancestors: T[] = [];
  const seen = new Set([task.id]);
  let parentId = task.parentId;
  while (parentId && !seen.has(parentId)) {
    const parent = entities[parentId];
    if (!parent || parent.id !== parentId) break;
    seen.add(parentId);
    ancestors.push(parent);
    parentId = parent.parentId;
  }
  return ancestors;
};

/** Traverse projected task trees in display order at any depth. */
export function* iterateTaskTree<T extends { id: string }>(
  roots: readonly T[] | null | undefined,
  isSubTaskVisible?: (task: T) => boolean,
): IterableIterator<{ task: T; depth: number }> {
  if (!Array.isArray(roots)) return;
  const seen = new Set<string>();
  const stack = [...roots].reverse().map((task) => ({ task, depth: 0 }));
  while (stack.length) {
    const entry = stack.pop()!;
    if (
      !entry.task ||
      seen.has(entry.task.id) ||
      (entry.depth > 0 && isSubTaskVisible && !isSubTaskVisible(entry.task))
    )
      continue;
    seen.add(entry.task.id);
    yield entry;
    const children = (entry.task as T & { subTasks?: readonly T[] }).subTasks;
    if (!Array.isArray(children)) continue;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ task: children[i], depth: entry.depth + 1 });
    }
  }
}

export const findTaskInTree = <T extends { id: string }>(
  roots: readonly T[] | null | undefined,
  predicate: (task: T) => boolean,
  isSubTaskVisible?: (task: T) => boolean,
): T | undefined => {
  for (const { task } of iterateTaskTree(roots, isSubTaskVisible)) {
    if (predicate(task)) return task;
  }
  return undefined;
};
