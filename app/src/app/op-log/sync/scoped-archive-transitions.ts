import { deepEqual } from '@sp/sync-core';
import { Task } from '../../features/tasks/task.model';
import { ArchiveModel } from '../../features/time-tracking/time-tracking.model';
import { AppDataComplete } from '../model/model-config';
import { isValidEntityId } from '../validation/is-valid-entity-id';
import { ActionType, Operation, OpType, VectorClock } from '../core/operation.types';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';
import { WorkContextType } from '../../features/work-context/work-context.model';

export type ArchiveTier = 'archiveYoung' | 'archiveOld';

export interface ScopedArchiveEntry {
  tier: ArchiveTier;
  task: Task;
  /** Live counterpart when archiving or restoring changes completion fields. */
  liveTask?: Task;
}

export interface ScopedArchiveTierMove {
  from: ArchiveTier;
  to: ArchiveTier;
  task: Task;
}

export interface ScopedArchiveTransition {
  archived: ScopedArchiveEntry[];
  deleted?: ScopedArchiveEntry[];
  restored: ScopedArchiveEntry[];
  movedBetweenTiers: ScopedArchiveTierMove[];
}

export const scopedArchiveOperation = (
  projectIds: readonly string[],
  transition: ScopedArchiveTransition,
  clientId: string,
  clock: VectorClock,
  timestamp: number,
): Operation => ({
  id: uuidv7(),
  actionType: ActionType.ARCHIVE_SCOPED_TRANSFER,
  opType: OpType.Batch,
  entityType: 'TASK',
  entityIds: [
    ...transition.archived,
    ...(transition.deleted ?? []),
    ...transition.restored,
    ...transition.movedBetweenTiers,
  ].map(({ task }) => task.id),
  payload: { projectIds: [...projectIds], transition },
  clientId,
  vectorClock: incrementVectorClock(clock, clientId),
  timestamp,
  schemaVersion: CURRENT_SCHEMA_VERSION,
});

const TIERS: readonly ArchiveTier[] = ['archiveYoung', 'archiveOld'];

const safeId = (id: unknown): id is string =>
  isValidEntityId(id) && !Object.hasOwn(Object.prototype, id);

const comparableTask = (task: Task): Record<string, unknown> => {
  const result: Record<string, unknown> = Object.fromEntries(
    Object.entries(task).filter(([, value]) => value !== undefined),
  );
  delete result['modified'];
  return result;
};

const completionOnly = (archive: Task, live: Task): boolean => {
  const previous = comparableTask(archive);
  const current = comparableTask(live);
  for (const field of ['isDone', 'doneOn', 'wontDoOn']) {
    delete previous[field];
    delete current[field];
  }
  return deepEqual(previous, current);
};

const archiveEntry = (tier: ArchiveTier, task: Task, live: Task): ScopedArchiveEntry => {
  const entry = { tier, task: structuredClone(task) };
  if (deepEqual(comparableTask(task), comparableTask(live))) return entry;
  if (!completionOnly(task, live)) {
    throw new Error(
      `Archive transition cannot simultaneously mutate task content (${task.title} / ${task.id})`,
    );
  }
  return { ...entry, liveTask: structuredClone(live) };
};

const selectedTasksInTier = (
  archive: ArchiveModel,
  selected: ReadonlySet<string>,
): Map<string, Task> => {
  const result = new Map<string, Task>();
  for (const id of archive.task.ids) {
    const task = archive.task.entities[id];
    if (task && selected.has(task.projectId)) result.set(id, task);
  }
  return result;
};

const selectedLiveTasks = (
  data: AppDataComplete,
  selected: ReadonlySet<string>,
): Map<string, Task> => {
  const result = new Map<string, Task>();
  for (const id of data.task.ids) {
    const task = data.task.entities[id];
    if (task && selected.has(task.projectId)) result.set(id, task);
  }
  return result;
};

/** Extract strictly scoped archive lifecycle transitions between live, archiveYoung
 * and archiveOld. Excludes all tasks outside the authorized project scope. */
export const buildScopedArchiveTransition = (
  before: AppDataComplete,
  after: AppDataComplete,
  projectIds: readonly string[],
): ScopedArchiveTransition | undefined => {
  const selected = new Set(projectIds);
  const liveBefore = selectedLiveTasks(before, selected);
  const liveAfter = selectedLiveTasks(after, selected);
  const youngBefore = selectedTasksInTier(before.archiveYoung, selected);
  const youngAfter = selectedTasksInTier(after.archiveYoung, selected);
  const oldBefore = selectedTasksInTier(before.archiveOld, selected);
  const oldAfter = selectedTasksInTier(after.archiveOld, selected);

  const archived: ScopedArchiveEntry[] = [];
  const deleted: ScopedArchiveEntry[] = [];
  const restored: ScopedArchiveEntry[] = [];
  const movedBetweenTiers: ScopedArchiveTierMove[] = [];

  const tierMapBefore: Record<ArchiveTier, Map<string, Task>> = {
    archiveYoung: youngBefore,
    archiveOld: oldBefore,
  };
  const tierMapAfter: Record<ArchiveTier, Map<string, Task>> = {
    archiveYoung: youngAfter,
    archiveOld: oldAfter,
  };

  for (const [id, task] of liveBefore) {
    if (liveAfter.has(id)) continue;
    const targetTier = TIERS.find((tier) => tierMapAfter[tier].has(id));
    if (!targetTier) continue;
    const nextTask = tierMapAfter[targetTier].get(id)!;
    if (!selected.has(nextTask.projectId)) {
      throw new Error('Archive transition crosses outside the authorized scope');
    }
    archived.push(archiveEntry(targetTier, nextTask, task));
  }

  for (const tier of TIERS) {
    for (const [id, task] of tierMapBefore[tier]) {
      if (tierMapAfter[tier].has(id)) continue;
      if (liveAfter.has(id)) {
        const nextTask = liveAfter.get(id)!;
        if (!selected.has(nextTask.projectId)) {
          throw new Error('Restore transition crosses outside the authorized scope');
        }
        restored.push(archiveEntry(tier, task, nextTask));
        continue;
      }
      const otherTier: ArchiveTier =
        tier === 'archiveYoung' ? 'archiveOld' : 'archiveYoung';
      if (tierMapAfter[otherTier].has(id)) {
        const nextTask = tierMapAfter[otherTier].get(id)!;
        if (!selected.has(nextTask.projectId)) {
          throw new Error('Archive tier move crosses outside the authorized scope');
        }
        if (!deepEqual(comparableTask(task), comparableTask(nextTask))) {
          throw new Error('Archive tier move cannot simultaneously mutate task content');
        }
        movedBetweenTiers.push({
          from: tier,
          to: otherTier,
          task: structuredClone(nextTask),
        });
      } else if (
        task.isDone &&
        (Number.isFinite(task.doneOn) || (task.doneOn == null && !!task.parentId)) &&
        !after.task.entities[id] &&
        !after.archiveYoung.task.entities[id] &&
        !after.archiveOld.task.entities[id]
      ) {
        deleted.push({ tier, task: structuredClone(task) });
      }
    }
  }

  if (
    !archived.length &&
    !restored.length &&
    !movedBetweenTiers.length &&
    !deleted.length
  ) {
    return undefined;
  }
  const byId = <T extends { task: Task }>(a: T, b: T): number =>
    a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0;
  archived.sort(byId);
  restored.sort(byId);
  movedBetweenTiers.sort(byId);
  deleted.sort(byId);
  return {
    archived,
    restored,
    movedBetweenTiers,
    ...(deleted.length ? { deleted } : {}),
  };
};

/** Strip accounted-for archive transitions from detached base/next snapshots so
 * remaining comparisons still catch any unsupported archive or time-tracking edits. */
export const normalizeScopedArchiveTransition = (
  base: AppDataComplete,
  next: AppDataComplete,
  transition: ScopedArchiveTransition,
): void => {
  const removeTask = (model: ArchiveModel, id: string): void => {
    delete model.task.entities[id];
    model.task.ids = model.task.ids.filter((value) => value !== id);
  };
  for (const { tier, task } of transition.archived) {
    removeTask(next[tier], task.id);
    delete base.task.entities[task.id];
    base.task.ids = base.task.ids.filter((value) => value !== task.id);
  }
  for (const { tier, task } of transition.deleted ?? []) removeTask(base[tier], task.id);
  for (const { tier, task } of transition.restored) {
    removeTask(base[tier], task.id);
    delete next.task.entities[task.id];
    next.task.ids = next.task.ids.filter((value) => value !== task.id);
  }
  for (const { from, to, task } of transition.movedBetweenTiers) {
    removeTask(base[from], task.id);
    removeTask(next[to], task.id);
  }
};

export const validateScopedArchiveTransition = (
  transition: ScopedArchiveTransition,
  projectIds: readonly string[],
): void => {
  const selected = new Set(projectIds);
  const seen = new Set<string>();
  const check = (task: Task): void => {
    if (
      !task ||
      !safeId(task.id) ||
      !safeId(task.projectId) ||
      !selected.has(task.projectId)
    ) {
      throw new Error(
        'Archive transition references a task outside the authorized scope',
      );
    }
    if (seen.has(task.id)) {
      throw new Error('Duplicate task in scoped archive transition');
    }
    seen.add(task.id);
  };
  for (const entry of [...transition.archived, ...transition.restored]) {
    if (!TIERS.includes(entry.tier)) throw new Error('Invalid archive tier');
    check(entry.task);
    if (
      entry.liveTask &&
      (!completionOnly(entry.task, entry.liveTask) ||
        typeof entry.liveTask.isDone !== 'boolean' ||
        (entry.liveTask.doneOn != null && !Number.isFinite(entry.liveTask.doneOn)) ||
        (entry.liveTask.wontDoOn != null && !Number.isFinite(entry.liveTask.wontDoOn)))
    ) {
      throw new Error('Invalid archive live task');
    }
  }
  for (const entry of transition.deleted ?? []) {
    if (
      !TIERS.includes(entry.tier) ||
      !entry.task?.isDone ||
      (!Number.isFinite(entry.task.doneOn) &&
        !(entry.task.doneOn == null && entry.task.parentId))
    ) {
      throw new Error('Invalid archived task deletion');
    }
    check(entry.task);
  }
  for (const move of transition.movedBetweenTiers) {
    if (!TIERS.includes(move.from) || !TIERS.includes(move.to) || move.from === move.to) {
      throw new Error('Invalid archive tier move');
    }
    check(move.task);
  }
};

/** Apply a validated archive transition to current local archives without modifying
 * excluded projects' archived records or time-tracking slices. */
export const applyScopedArchiveTransition = (
  current: Pick<AppDataComplete, 'archiveYoung' | 'archiveOld'> & {
    task: Pick<AppDataComplete['task'], 'entities'>;
  },
  projectIds: readonly string[],
  transition: ScopedArchiveTransition,
): {
  archiveYoung: ArchiveModel;
  archiveOld: ArchiveModel;
  taskIdsRemoved: string[];
  tasksRestored: Task[];
} => {
  validateScopedArchiveTransition(transition, projectIds);
  const archiveYoung = structuredClone(current.archiveYoung);
  const archiveOld = structuredClone(current.archiveOld);
  const models: Record<ArchiveTier, ArchiveModel> = { archiveYoung, archiveOld };
  const taskIdsRemoved: string[] = [];
  const tasksRestored: Task[] = [];

  const upsert = (model: ArchiveModel, task: Task): void => {
    if (model.task.entities[task.id]) {
      if (
        !deepEqual(comparableTask(model.task.entities[task.id]!), comparableTask(task))
      ) {
        throw new Error('Concurrent scoped archive conflict');
      }
      return;
    }
    model.task.ids.push(task.id);
    model.task.entities[task.id] = structuredClone(task);
  };

  const remove = (model: ArchiveModel, task: Task): void => {
    const existing = model.task.entities[task.id];
    if (!existing) return;
    if (!deepEqual(comparableTask(existing), comparableTask(task))) {
      throw new Error('Concurrent scoped archive conflict');
    }
    delete model.task.entities[task.id];
    model.task.ids = model.task.ids.filter((id) => id !== task.id);
  };

  for (const { tier, task, liveTask } of transition.archived) {
    const live = current.task.entities[task.id];
    if (live && !deepEqual(comparableTask(live), comparableTask(liveTask ?? task))) {
      throw new Error('Concurrent scoped archive conflict');
    }
    upsert(models[tier], task);
    if (live) taskIdsRemoved.push(task.id);
  }

  for (const { tier, task, liveTask } of transition.restored) {
    const live = current.task.entities[task.id];
    if (live && !deepEqual(comparableTask(live), comparableTask(liveTask ?? task))) {
      throw new Error('Concurrent scoped restore conflict');
    }
    remove(models[tier], task);
    if (!live) tasksRestored.push(structuredClone(liveTask ?? task));
  }

  const deletedIds = new Set((transition.deleted ?? []).map(({ task }) => task.id));
  if (deletedIds.size) {
    for (const model of [archiveYoung, archiveOld]) {
      for (const task of Object.values(model.task.entities)) {
        if (
          task &&
          !deletedIds.has(task.id) &&
          (task.subTaskIds.some((id) => deletedIds.has(id)) ||
            deletedIds.has(task.parentId ?? '') ||
            deletedIds.has(task.archivedParentId ?? ''))
        ) {
          throw new Error('Concurrent scoped archive conflict with a surviving task');
        }
      }
    }
    for (const { task } of transition.deleted ?? []) {
      if (current.task.entities[task.id])
        throw new Error('Concurrent scoped archive conflict with a restored task');
      // A local age-based flush may already have moved this task to the other tier.
      remove(archiveYoung, task);
      remove(archiveOld, task);
    }
  }
  for (const { from, to, task } of transition.movedBetweenTiers) {
    remove(models[from], task);
    upsert(models[to], task);
  }

  return { archiveYoung, archiveOld, taskIdsRemoved, tasksRestored };
};

/** Emit native live-state operation-log entries corresponding to an already-validated
 * archive transition (removing newly archived tasks from live state and restoring
 * unarchived tasks back into their selected project). */
export const planScopedArchiveOperations = (
  current: Pick<AppDataComplete, 'task'>,
  projectIds: readonly string[],
  transition: ScopedArchiveTransition,
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
): { operations: Operation[]; vectorClock: VectorClock } => {
  validateScopedArchiveTransition(transition, projectIds);
  const operations: Operation[] = [];
  let clock = vectorClock;
  const archivedLiveIds = transition.archived
    .map(({ task }) => task.id)
    .filter((id) => !!current.task.entities[id]);
  if (archivedLiveIds.length) {
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType: ActionType.TASK_SHARED_DELETE_MULTIPLE,
      opType: OpType.Delete,
      entityType: 'TASK',
      entityIds: archivedLiveIds,
      payload: { taskIds: archivedLiveIds },
      clientId,
      vectorClock: clock,
      timestamp,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  }
  for (const { task: archived, liveTask } of transition.restored) {
    const task = liveTask ?? archived;
    if (current.task.entities[task.id]) continue;
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType: ActionType.TASK_SHARED_ADD,
      opType: OpType.Create,
      entityType: 'TASK',
      entityId: task.id,
      payload: {
        task: structuredClone({ ...task, parentId: undefined, subTaskIds: [] }),
        workContextId: task.projectId,
        workContextType: WorkContextType.PROJECT,
        isAddToBacklog: false,
        isAddToBottom: true,
        isIgnoreShortSyntax: true,
      },
      clientId,
      vectorClock: clock,
      timestamp,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  }
  return { operations, vectorClock: clock };
};
