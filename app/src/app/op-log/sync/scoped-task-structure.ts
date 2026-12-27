import { deepEqual } from '@sp/sync-core';
import { DEFAULT_TASK, Task, TimeSpentOnDay } from '../../features/tasks/task.model';
import { calcTotalTimeSpent } from '../../features/tasks/util/calc-total-time-spent';
import { sumSubTaskTimeLeft } from '../../features/tasks/util/sum-sub-task-time-left';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { AppDataComplete } from '../model/model-config';
import { ActionType, Operation, OpType, VectorClock } from '../core/operation.types';
import { createLWWUpdateOp } from './lww-update-op.util';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { uuidv7 } from '../../util/uuid-v7';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { isValidEntityId } from '../validation/is-valid-entity-id';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import { TODAY_TAG } from '../../features/tag/tag.const';

interface TaskPlacement {
  id: string;
  projectId: string;
  parentId: string | null;
  subTaskIds: string[];
}

interface ProjectPlacement {
  id: string;
  taskIds: string[];
  backlogTaskIds: string[];
}

interface TaskGraph {
  tasks: TaskPlacement[];
  projects: ProjectPlacement[];
}

const graphForProjects = (
  value: TaskGraph,
  projectIds: ReadonlySet<string>,
): TaskGraph => ({
  tasks: value.tasks.filter(({ projectId }) => projectIds.has(projectId)),
  projects: value.projects.filter(({ id }) => projectIds.has(id)),
});

export interface ScopedParentTimeUpdate {
  id: string;
  timeSpent: number;
  timeEstimate: number;
  timeSpentOnDay: TimeSpentOnDay;
}
export interface ScopedTaskStructureChange {
  before: TaskGraph;
  after: TaskGraph;
  created: Task[];
  deleted: Task[];
  parentTimeUpdates?: ScopedParentTimeUpdate[];
}

const placement = (task: Task): TaskPlacement => ({
  id: task.id,
  projectId: task.projectId,
  parentId: task.parentId ?? null,
  subTaskIds: [...task.subTaskIds],
});

const byId = <T extends { id: string }>(entities: T[]): Map<string, T> =>
  new Map(entities.map((entity) => [entity.id, entity]));

const compareId = (a: { id: string }, b: { id: string }): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

const graph = (data: AppDataComplete, selected: ReadonlySet<string>): TaskGraph => ({
  tasks: Object.values(data.task.entities)
    .filter((task): task is Task => !!task && selected.has(task.projectId))
    .map(placement)
    .sort(compareId),
  projects: Object.values(data.project.entities)
    .filter((project) => !!project && selected.has(project.id))
    .map((project) => ({
      id: project!.id,
      taskIds: [...project!.taskIds],
      backlogTaskIds: [...project!.backlogTaskIds],
    }))
    .sort(compareId),
});

const safeId = (id: unknown): id is string =>
  isValidEntityId(id) && !Object.hasOwn(Object.prototype, id);
const validIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.every(safeId) && new Set(ids).size === ids.length;

/** Validate the exact ownership graph, including both sides of every relationship.
 * Walking from roots also detects cycles and disconnected subtrees. */
const validateGraph = (
  value: TaskGraph,
  scope: ReadonlySet<string>,
): Map<string, TaskPlacement> => {
  if (!value || !Array.isArray(value.tasks) || !Array.isArray(value.projects))
    throw new Error('Invalid scoped task graph');
  for (const project of value.projects) {
    if (
      !project ||
      !safeId(project.id) ||
      !scope.has(project.id) ||
      !validIds(project.taskIds) ||
      !validIds(project.backlogTaskIds)
    )
      throw new Error('Invalid scoped project membership');
  }
  for (const task of value.tasks) {
    if (
      !task ||
      !safeId(task.id) ||
      !safeId(task.projectId) ||
      !scope.has(task.projectId) ||
      (task.parentId !== null && !safeId(task.parentId)) ||
      !validIds(task.subTaskIds)
    )
      throw new Error('Invalid scoped task placement');
  }
  const tasks = byId(value.tasks);
  const projects = byId(value.projects);
  if (tasks.size !== value.tasks.length || projects.size !== value.projects.length)
    throw new Error('Duplicate scoped task or project');
  const roots = value.projects.flatMap((project) =>
    [...project.taskIds, ...project.backlogTaskIds].map((id) => ({
      id,
      projectId: project.id,
    })),
  );
  const seen = new Set<string>();
  const stack = roots.map((root) => ({ ...root, parentId: null as string | null }));
  while (stack.length) {
    const entry = stack.pop()!;
    const task = tasks.get(entry.id);
    if (
      !task ||
      seen.has(entry.id) ||
      task.projectId !== entry.projectId ||
      task.parentId !== entry.parentId
    )
      throw new Error('Invalid scoped task tree relationship');
    seen.add(task.id);
    stack.push(
      ...task.subTaskIds.map((id) => ({
        id,
        projectId: task.projectId,
        parentId: task.id,
      })),
    );
  }
  if (seen.size !== tasks.size) throw new Error('Unreachable or cyclic scoped task');
  return tasks;
};

const content = (task: Task): Record<string, unknown> => {
  const result: Record<string, unknown> = Object.fromEntries(
    Object.entries(task).filter(([, value]) => value !== undefined),
  );
  for (const key of ['modified', 'projectId', 'parentId', 'subTaskIds'])
    delete result[key];
  return result;
};

export const isScopedTaskTimestamp = (value: unknown): boolean =>
  value == null ||
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

export const isScopedDayString = (value: unknown): boolean =>
  value == null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));

export const isScopedPriority = (value: unknown): boolean =>
  value == null ||
  value === 1 ||
  value === 2 ||
  value === 3 ||
  value === 'low' ||
  value === 'medium' ||
  value === 'high';

export const isScopedTagIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 200 &&
  value.every(
    (id) =>
      typeof id === 'string' &&
      id.length >= 1 &&
      id.length <= 128 &&
      id !== TODAY_TAG.id &&
      !Object.hasOwn(Object.prototype, id) &&
      !/[\x00-\x1f]/.test(id),
  ) &&
  new Set(value).size === value.length;

export const isScopedTimeSpentOnDay = (value: unknown): value is TimeSpentOnDay => {
  if (value == null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [day, amount] of Object.entries(value as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0)
      return false;
  }
  return true;
};

export const taskLabel = (
  task: { id: string; title?: string } | undefined,
  fallbackId: string,
): string => {
  const title = task?.title?.trim();
  return title ? `"${title}" (${fallbackId})` : fallbackId;
};

// Reconstruct new entities from explicitly supported fields. New tasks with
// recurrence or external issue metadata remain guarded with blocking-task context.
const newTaskFrom = (task: Task, node: TaskPlacement): Task => {
  if (
    !task ||
    task.id !== node.id ||
    typeof task.title !== 'string' ||
    typeof task.isDone !== 'boolean' ||
    !isScopedTaskTimestamp(task.doneOn) ||
    !isScopedTaskTimestamp(task.wontDoOn) ||
    !isScopedTaskTimestamp(task.remindAt) ||
    !isScopedTaskTimestamp(task.deadlineRemindAt) ||
    !isScopedDayString(task.dueDay) ||
    !isScopedTaskTimestamp(task.dueWithTime) ||
    !isScopedDayString(task.deadlineDay) ||
    !isScopedTaskTimestamp(task.deadlineWithTime) ||
    !isScopedPriority(task.priority) ||
    !isScopedTagIds(task.tagIds ?? []) ||
    !isScopedTimeSpentOnDay(task.timeSpentOnDay ?? {}) ||
    !Number.isFinite(task.timeSpent ?? 0) ||
    (task.timeSpent ?? 0) < 0 ||
    (task.notes !== undefined && typeof task.notes !== 'string') ||
    !Number.isFinite(task.timeEstimate) ||
    task.timeEstimate < 0 ||
    !Number.isSafeInteger(task.created) ||
    task.created < 0
  )
    throw new Error(`Invalid scoped task creation for ${taskLabel(task, node.id)}`);
  if (task.issueProviderId || task.issueId || task.issueType || task.reminderId) {
    const reasons = [
      task.issueProviderId || task.issueId || task.issueType
        ? 'external issue metadata'
        : '',
      task.reminderId ? 'legacy reminder' : '',
    ]
      .filter(Boolean)
      .join(' and ');
    throw new Error(
      `Unsupported scoped task creation for ${taskLabel(task, node.id)}: ${reasons}`,
    );
  }
  const normalizedDay = normalizeTimeSpentOnDay(task.timeSpentOnDay ?? {});
  const normalized: Task = {
    ...DEFAULT_TASK,
    id: node.id,
    projectId: node.projectId,
    title: task.title,
    created: task.created,
    isDone: task.isDone,
    ...(task.doneOn !== undefined ? { doneOn: task.doneOn } : {}),
    ...(task.wontDoOn !== undefined ? { wontDoOn: task.wontDoOn } : {}),
    ...(task.remindAt !== undefined ? { remindAt: task.remindAt } : {}),
    ...(task.deadlineRemindAt !== undefined
      ? { deadlineRemindAt: task.deadlineRemindAt }
      : {}),
    ...(task.dueDay !== undefined ? { dueDay: task.dueDay } : {}),
    ...(task.dueWithTime !== undefined ? { dueWithTime: task.dueWithTime } : {}),
    ...(task.deadlineDay !== undefined ? { deadlineDay: task.deadlineDay } : {}),
    ...(task.deadlineWithTime !== undefined
      ? { deadlineWithTime: task.deadlineWithTime }
      : {}),
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
    tagIds: [...(task.tagIds ?? [])],
    timeSpent: task.timeSpent ?? 0,
    timeSpentOnDay: normalizedDay,
    timeEstimate: task.timeEstimate,
    ...(task.notes !== undefined ? { notes: task.notes } : {}),
    ...(node.parentId ? { parentId: node.parentId } : {}),
    subTaskIds: [...node.subTaskIds],
  };
  if (!deepEqual(content(task), content(normalized)) || !deepEqual(placement(task), node))
    throw new Error(
      `Unsupported scoped task creation data for ${taskLabel(task, node.id)}`,
    );
  return normalized;
};

const hasTask = (data: AppDataComplete, id: string): boolean =>
  !!data.task.entities[id] ||
  !!data.archiveYoung.task.entities[id] ||
  !!data.archiveOld.task.entities[id];

const assertIsolatedGraph = (
  data: AppDataComplete,
  tasks: Map<string, TaskPlacement>,
  selected: ReadonlySet<string>,
): void => {
  for (const task of Object.values(data.task.entities)) {
    if (
      task &&
      !selected.has(task.projectId) &&
      ((task.parentId && tasks.has(task.parentId)) ||
        task.subTaskIds.some((id) => tasks.has(id)))
    )
      throw new Error(
        'Scoped task has a relationship outside the authorized project tree',
      );
  }
  for (const project of Object.values(data.project.entities)) {
    if (
      project &&
      !selected.has(project.id) &&
      [...project.taskIds, ...project.backlogTaskIds].some((id) => tasks.has(id))
    )
      throw new Error('Scoped task is referenced by an excluded project');
  }
};

const hasNonZeroTime = (task: Task | undefined): boolean =>
  !!task &&
  (task.timeSpent !== 0 ||
    task.timeEstimate !== 0 ||
    Object.values(task.timeSpentOnDay ?? {}).some((time) => time !== 0));

const normalizeTimeSpentOnDay = (value: unknown): TimeSpentOnDay => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid scoped parent timeSpentOnDay');
  }
  const result: Record<string, number> = {};
  for (const [day, amount] of Object.entries(value as Record<string, unknown>)) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new Error('Invalid scoped parent timeSpentOnDay value');
    }
    if (amount > 0) result[day] = amount;
  }
  return result;
};

const computeParentRollup = (
  subTaskIds: readonly string[],
  lookup: (id: string) => Task | undefined,
): { timeSpent: number; timeEstimate: number; timeSpentOnDay: TimeSpentOnDay } => {
  const subTasks = subTaskIds
    .map((id) => lookup(id))
    .filter((task): task is Task => !!task);
  const timeSpentOnDay: Record<string, number> = {};
  for (const subTask of subTasks) {
    for (const [day, amount] of Object.entries(subTask.timeSpentOnDay ?? {})) {
      if (amount) timeSpentOnDay[day] = (timeSpentOnDay[day] ?? 0) + amount;
    }
  }
  return {
    timeSpentOnDay,
    timeSpent: calcTotalTimeSpent(timeSpentOnDay),
    timeEstimate: sumSubTaskTimeLeft(subTasks),
  };
};

const collectAffectedParents = (
  previous: Map<string, TaskPlacement>,
  next: Map<string, TaskPlacement>,
): Set<string> => {
  const parents = new Set<string>();
  const addAncestors = (startId: string | null | undefined): void => {
    let cursor = startId ?? null;
    while (cursor && next.has(cursor) && !parents.has(cursor)) {
      parents.add(cursor);
      cursor = next.get(cursor)?.parentId ?? null;
    }
  };
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    const oldParent = previous.get(id)?.parentId;
    const newParent = next.get(id)?.parentId;
    if (oldParent === newParent) continue;
    if (oldParent && next.has(oldParent)) addAncestors(oldParent);
    if (newParent && next.has(newParent)) addAncestors(newParent);
  }
  return parents;
};

const parentDepth = (id: string, tasks: Map<string, TaskPlacement>): number => {
  let depth = 0;
  let cursor = tasks.get(id)?.parentId ?? null;
  while (cursor && tasks.has(cursor)) {
    depth++;
    cursor = tasks.get(cursor)?.parentId ?? null;
  }
  return depth;
};

/** Compute verified parent time rollups for reparenting and tracked subtask
 * deletion under a surviving parent. Throws if a parent's after totals disagree
 * with the rollup of its remaining children. */
const buildParentTimeUpdates = (
  before: AppDataComplete,
  after: AppDataComplete,
  previous: Map<string, TaskPlacement>,
  next: Map<string, TaskPlacement>,
): ScopedParentTimeUpdate[] | undefined => {
  const affectedParents = collectAffectedParents(previous, next);
  if (!affectedParents.size) return undefined;
  const hasAnyTime =
    [...affectedParents].some(
      (id) =>
        hasNonZeroTime(before.task.entities[id]) ||
        hasNonZeroTime(after.task.entities[id]),
    ) ||
    [...new Set([...previous.keys(), ...next.keys()])].some(
      (id) =>
        previous.get(id)?.parentId !== next.get(id)?.parentId &&
        (hasNonZeroTime(before.task.entities[id]) ||
          hasNonZeroTime(after.task.entities[id])),
    );
  if (!hasAnyTime) return undefined;

  const ordered = [...affectedParents].sort((a, b) => {
    const diff = parentDepth(b, next) - parentDepth(a, next);
    return diff !== 0 ? diff : a < b ? -1 : a > b ? 1 : 0;
  });
  const computed = new Map<string, ScopedParentTimeUpdate>();
  const lookup = (id: string): Task | undefined => {
    const entity = after.task.entities[id];
    const override = computed.get(id);
    if (!entity || !override) return entity;
    return { ...entity, ...override };
  };
  const updates: ScopedParentTimeUpdate[] = [];
  for (const id of ordered) {
    const afterTask = after.task.entities[id];
    const beforeTask = before.task.entities[id];
    if (!afterTask) continue;
    const rollup = computeParentRollup(next.get(id)!.subTaskIds, lookup);
    const actualDay = normalizeTimeSpentOnDay(afterTask.timeSpentOnDay ?? {});
    if (
      afterTask.timeSpent !== rollup.timeSpent ||
      afterTask.timeEstimate !== rollup.timeEstimate ||
      !deepEqual(actualDay, rollup.timeSpentOnDay)
    ) {
      throw new Error(
        `Unsupported scoped parent time reconciliation for ${taskLabel(afterTask, id)}`,
      );
    }
    const update: ScopedParentTimeUpdate = { id, ...rollup };
    computed.set(id, update);
    const beforeDay = normalizeTimeSpentOnDay(beforeTask?.timeSpentOnDay ?? {});
    if (
      !beforeTask ||
      beforeTask.timeSpent !== rollup.timeSpent ||
      beforeTask.timeEstimate !== rollup.timeEstimate ||
      !deepEqual(beforeDay, rollup.timeSpentOnDay)
    ) {
      updates.push(update);
    }
  }
  return updates.length ? updates : undefined;
};

const verifyParentTimeUpdates = (
  current: AppDataComplete,
  previous: Map<string, TaskPlacement>,
  next: Map<string, TaskPlacement>,
  updates: ScopedParentTimeUpdate[] | undefined,
): void => {
  if (!updates?.length) {
    assertSafeParentTime(current, previous, next);
    return;
  }
  const affectedParents = collectAffectedParents(previous, next);
  const seen = new Set<string>();
  const byUpdate = new Map<string, ScopedParentTimeUpdate>();
  for (const entry of updates) {
    if (
      !entry ||
      !safeId(entry.id) ||
      seen.has(entry.id) ||
      !affectedParents.has(entry.id) ||
      typeof entry.timeSpent !== 'number' ||
      !Number.isFinite(entry.timeSpent) ||
      entry.timeSpent < 0 ||
      typeof entry.timeEstimate !== 'number' ||
      !Number.isFinite(entry.timeEstimate) ||
      entry.timeEstimate < 0
    ) {
      throw new Error('Invalid scoped parent time update');
    }
    seen.add(entry.id);
    byUpdate.set(entry.id, {
      id: entry.id,
      timeSpent: entry.timeSpent,
      timeEstimate: entry.timeEstimate,
      timeSpentOnDay: normalizeTimeSpentOnDay(entry.timeSpentOnDay),
    });
  }
  const ordered = [...affectedParents].sort((a, b) => {
    const diff = parentDepth(b, next) - parentDepth(a, next);
    return diff !== 0 ? diff : a < b ? -1 : a > b ? 1 : 0;
  });
  const computed = new Map<string, ScopedParentTimeUpdate>();
  const lookup = (id: string): Task | undefined => {
    const entity = current.task.entities[id];
    const override = computed.get(id);
    if (!entity || !override) return entity;
    return { ...entity, ...override };
  };
  for (const id of ordered) {
    const rollup = computeParentRollup(next.get(id)!.subTaskIds, lookup);
    const currentTask = current.task.entities[id];
    const currentDay = normalizeTimeSpentOnDay(currentTask?.timeSpentOnDay ?? {});
    const changed =
      !currentTask ||
      currentTask.timeSpent !== rollup.timeSpent ||
      currentTask.timeEstimate !== rollup.timeEstimate ||
      !deepEqual(currentDay, rollup.timeSpentOnDay);
    const expected = byUpdate.get(id);
    if (expected) {
      if (
        expected.timeSpent !== rollup.timeSpent ||
        expected.timeEstimate !== rollup.timeEstimate ||
        !deepEqual(expected.timeSpentOnDay, rollup.timeSpentOnDay)
      ) {
        throw new Error(
          `Unsupported scoped parent time reconciliation for ${taskLabel(currentTask, id)}`,
        );
      }
      computed.set(id, expected);
    } else if (changed) {
      throw new Error(
        `Unsupported scoped parent time reconciliation for ${taskLabel(currentTask, id)}`,
      );
    }
  }
};

// Native subtask CRUD can transfer tracked time to/from a parent. Until its
// tracked-time reconciliation is available, do not change membership with
// nonzero time on a surviving parent or one of its affected children.
const assertSafeParentTime = (
  data: AppDataComplete,
  previous: Map<string, TaskPlacement>,
  next: Map<string, TaskPlacement>,
): void => {
  const affected = new Set<string>();
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    const oldParent = previous.get(id)?.parentId;
    const newParent = next.get(id)?.parentId;
    if (oldParent === newParent) continue;
    if (oldParent && next.has(oldParent)) {
      affected.add(oldParent);
      affected.add(id);
    }
    if (newParent && next.has(newParent)) {
      affected.add(newParent);
      affected.add(id);
    }
  }
  for (const id of affected) {
    const task = data.task.entities[id];
    if (
      task &&
      (task.timeSpent !== 0 ||
        task.timeEstimate !== 0 ||
        Object.values(task.timeSpentOnDay ?? {}).some((time) => time !== 0))
    )
      throw new Error(
        `Unsupported scoped parent time reconciliation for ${taskLabel(task, id)}`,
      );
  }
};

/** Extract structural changes from full local states. In particular, an entity
 * moved out of scope is not a deletion and cannot be emitted as one. */
export const validateScopedTaskSnapshot = (
  data: AppDataComplete,
  projectIds: readonly string[],
): void => {
  const selected = new Set(projectIds);
  const tasks = validateGraph(graph(data, selected), selected);
  assertIsolatedGraph(data, tasks, selected);
};

export const buildScopedTaskStructure = (
  before: AppDataComplete,
  after: AppDataComplete,
  projectIds: readonly string[],
): ScopedTaskStructureChange | undefined => {
  const selected = new Set(projectIds);
  const previous = graph(before, selected);
  const next = graph(after, selected);
  if (deepEqual(previous, next)) return undefined;
  const previousTasks = validateGraph(previous, selected);
  const nextTasks = validateGraph(next, selected);
  assertIsolatedGraph(before, previousTasks, selected);
  assertIsolatedGraph(after, nextTasks, selected);
  const parentTimeUpdates = buildParentTimeUpdates(
    before,
    after,
    previousTasks,
    nextTasks,
  );
  if (
    !deepEqual(
      previous.projects.map(({ id }) => id),
      next.projects.map(({ id }) => id),
    )
  )
    throw new Error('Unsupported scoped project creation or deletion');
  const created = next.tasks
    .filter(({ id }) => !previousTasks.has(id))
    .map((node) => {
      if (hasTask(before, node.id))
        throw new Error(
          'Unsupported scoped cross-project boundary or archive transition',
        );
      return newTaskFrom(after.task.entities[node.id]!, node);
    });
  const deleted = previous.tasks
    .filter(({ id }) => !nextTasks.has(id))
    .map(({ id }) => {
      if (hasTask(after, id))
        throw new Error(
          'Unsupported scoped cross-project boundary or archive transition',
        );
      return structuredClone(before.task.entities[id]!);
    });
  return {
    before: previous,
    after: next,
    created,
    deleted,
    ...(parentTimeUpdates ? { parentTimeUpdates } : {}),
  };
};

/** Remove only the graph changes accounted for by a structural transition from
 * detached snapshots; the caller still compares all unsupported state slices. */
export const normalizeScopedTaskStructure = (
  base: AppDataComplete,
  next: AppDataComplete,
  transition: ScopedTaskStructureChange,
): void => {
  const before = byId(transition.before.tasks);
  for (const { id } of transition.created) delete next.task.entities[id];
  for (const { id } of transition.deleted) delete base.task.entities[id];
  base.task.ids = base.task.ids.filter((id) => !!base.task.entities[id]).sort();
  next.task.ids = next.task.ids.filter((id) => !!next.task.entities[id]).sort();
  for (const id of next.task.ids) {
    const task = next.task.entities[id]!;
    const old = before.get(id)!;
    const normalized = {
      ...task,
      projectId: old.projectId,
      parentId: old.parentId ?? undefined,
      subTaskIds: old.subTaskIds,
    };
    if (!old.parentId) delete normalized.parentId;
    next.task.entities[id] = normalized;
    const baseTask = base.task.entities[id]!;
    if (!baseTask.parentId) {
      const baseRest = { ...baseTask };
      delete baseRest.parentId;
      base.task.entities[id] = baseRest;
    }
  }
  for (const update of transition.parentTimeUpdates ?? []) {
    const baseTask = base.task.entities[update.id];
    const nextTask = next.task.entities[update.id];
    if (baseTask && nextTask) {
      next.task.entities[update.id] = {
        ...nextTask,
        timeSpent: baseTask.timeSpent,
        timeEstimate: baseTask.timeEstimate,
        timeSpentOnDay: baseTask.timeSpentOnDay,
      };
    }
  }
  for (const project of transition.before.projects) {
    next.project.entities[project.id] = {
      ...next.project.entities[project.id]!,
      taskIds: project.taskIds,
      backlogTaskIds: project.backlogTaskIds,
    };
  }
  // Native deletion removes task references from shared tags and sections.
  // Compare the remaining selected members without masking unrelated edits.
  const projectIds = transition.before.projects.map(({ id }) => id);
  const baseMembership = projectSnapshotForScope(base, projectIds);
  const nextMembership = projectSnapshotForScope(next, projectIds);
  base.tag = baseMembership.tag;
  base.section = baseMembership.section;
  next.tag = nextMembership.tag;
  next.section = nextMembership.section;
};

/** Return native replay operations in dependency order. Preflight the full
 * receiver graph and creation/deletion identity before generating any operation. */
export const planScopedTaskStructure = (
  current: AppDataComplete,
  projectIds: readonly string[],
  transition: ScopedTaskStructureChange,
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
  acceptRemoteDeletion = false,
): { operations: Operation[]; vectorClock: VectorClock } => {
  const selected = new Set(projectIds);
  const previous = validateGraph(transition.before, selected);
  const next = validateGraph(transition.after, selected);
  if (
    !deepEqual(
      transition.before.projects.map(({ id }) => id),
      transition.after.projects.map(({ id }) => id),
    ) ||
    !Array.isArray(transition.created) ||
    !Array.isArray(transition.deleted)
  )
    throw new Error('Invalid scoped project transition');
  const created = byId(transition.created);
  const deleted = byId(transition.deleted);
  const expectedCreated = transition.after.tasks.filter(({ id }) => !previous.has(id));
  const expectedDeleted = transition.before.tasks.filter(({ id }) => !next.has(id));
  if (
    created.size !== transition.created.length ||
    deleted.size !== transition.deleted.length ||
    created.size !== expectedCreated.length ||
    deleted.size !== expectedDeleted.length ||
    expectedCreated.some(({ id }) => !created.has(id)) ||
    expectedDeleted.some(({ id }) => !deleted.has(id))
  )
    throw new Error('Invalid scoped task lifecycle identities');
  for (const node of expectedCreated) newTaskFrom(created.get(node.id)!, node);
  for (const node of expectedDeleted)
    if (!deepEqual(placement(deleted.get(node.id)!), node))
      throw new Error('Invalid scoped task deletion');

  const actual = graph(current, selected);
  const actualTasks = validateGraph(actual, selected);
  assertIsolatedGraph(current, actualTasks, selected);
  const affectedProjects = new Set<string>();
  const nextProjects = byId(transition.after.projects);
  for (const project of transition.before.projects) {
    if (!deepEqual(project, nextProjects.get(project.id)))
      affectedProjects.add(project.id);
  }
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    const old = previous.get(id);
    const updated = next.get(id);
    if (deepEqual(old, updated)) continue;
    if (old) affectedProjects.add(old.projectId);
    if (updated) affectedProjects.add(updated.projectId);
  }
  const affectedActual = graphForProjects(actual, affectedProjects);
  if (deepEqual(affectedActual, graphForProjects(transition.after, affectedProjects))) {
    if (
      expectedDeleted.some(({ id }) => hasTask(current, id)) ||
      expectedCreated.some(
        ({ id }) =>
          !deepEqual(content(current.task.entities[id]!), content(created.get(id)!)),
      )
    )
      throw new Error('Conflicting scoped task lifecycle retry');
    return { operations: [], vectorClock };
  }
  if (!deepEqual(affectedActual, graphForProjects(transition.before, affectedProjects)))
    throw new Error('Concurrent scoped task structure conflict');
  verifyParentTimeUpdates(current, previous, next, transition.parentTimeUpdates);
  for (const node of expectedCreated)
    if (hasTask(current, node.id))
      throw new Error('Scoped task identity already exists outside the graph');
  for (const node of expectedDeleted)
    if (
      !acceptRemoteDeletion &&
      !deepEqual(content(current.task.entities[node.id]!), content(deleted.get(node.id)!))
    )
      throw new Error('Concurrent scoped task deletion conflict');

  const operations: Operation[] = [];
  let clock = vectorClock;
  const native = (
    actionType: ActionType,
    opType: OpType,
    payload: unknown,
    entityId?: string,
    entityIds?: string[],
  ): void => {
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType,
      opType,
      entityType: 'TASK',
      entityId,
      entityIds,
      payload,
      clientId,
      vectorClock: clock,
      timestamp,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  };
  const patch = (
    entityType: 'TASK' | 'PROJECT',
    id: string,
    fields: Record<string, unknown>,
  ): void => {
    clock = incrementVectorClock(clock, clientId);
    operations.push(
      createLWWUpdateOp(
        entityType,
        id,
        fields,
        clientId,
        clock,
        timestamp,
        'patch',
        entityType === 'TASK' ? [] : undefined,
        true,
      ),
    );
  };
  // Final-tree order ensures a new or moved parent exists before its children.
  const stack = transition.after.projects
    .flatMap((project) => [...project.taskIds, ...project.backlogTaskIds])
    .reverse();
  while (stack.length) {
    const node = next.get(stack.pop()!)!;
    const old = previous.get(node.id);
    if (!old) {
      const task = { ...newTaskFrom(created.get(node.id)!, node), subTaskIds: [] };
      if (node.parentId)
        native(
          ActionType.TASK_ADD_SUB,
          OpType.Create,
          { task, parentId: node.parentId, isIgnoreShortSyntax: true },
          node.id,
        );
      else
        native(
          ActionType.TASK_SHARED_ADD,
          OpType.Create,
          {
            task,
            workContextId: node.projectId,
            workContextType: WorkContextType.PROJECT,
            isAddToBacklog: transition.after.projects
              .find(({ id }) => id === node.projectId)!
              .backlogTaskIds.includes(node.id),
            isAddToBottom: true,
            isIgnoreShortSyntax: true,
          },
          node.id,
        );
    } else if (old.projectId !== node.projectId || old.parentId !== node.parentId) {
      patch('TASK', node.id, {
        projectId: node.projectId,
        parentId: node.parentId ?? undefined,
      });
    }
    stack.push(...[...node.subTaskIds].reverse());
  }
  if (expectedDeleted.length)
    native(
      ActionType.TASK_SHARED_DELETE_MULTIPLE,
      OpType.Delete,
      { taskIds: expectedDeleted.map(({ id }) => id) },
      undefined,
      expectedDeleted.map(({ id }) => id),
    );
  for (const node of transition.after.tasks) {
    if (!deepEqual(previous.get(node.id)?.subTaskIds ?? [], node.subTaskIds))
      patch('TASK', node.id, { subTaskIds: node.subTaskIds });
  }
  for (const update of transition.parentTimeUpdates ?? []) {
    patch('TASK', update.id, {
      timeSpent: update.timeSpent,
      timeEstimate: update.timeEstimate,
      timeSpentOnDay: update.timeSpentOnDay,
    });
  }
  for (const project of transition.after.projects) {
    const old = transition.before.projects.find(({ id }) => id === project.id)!;
    if (
      !deepEqual(old.taskIds, project.taskIds) ||
      !deepEqual(old.backlogTaskIds, project.backlogTaskIds)
    )
      patch('PROJECT', project.id, {
        taskIds: project.taskIds,
        backlogTaskIds: project.backlogTaskIds,
      });
  }
  return { operations, vectorClock: clock };
};
