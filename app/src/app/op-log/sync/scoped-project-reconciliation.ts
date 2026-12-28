import { IN_PROGRESS_TAG, TODAY_TAG } from '../../features/tag/tag.const';
import { Tag } from '../../features/tag/tag.model';
import { deepEqual } from '@sp/sync-core';
import { AppStateSnapshot } from '../core/types/backup.types';
import { ActionType, Operation, OpType, VectorClock } from '../core/operation.types';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import { createLWWUpdateOp } from './lww-update-op.util';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { uuidv7 } from '../../util/uuid-v7';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import {
  buildScopedTaskStructure,
  isScopedDayString,
  isScopedPriority,
  isScopedTagIds,
  isScopedTaskTimestamp,
  isScopedTimeSpentOnDay,
  normalizeScopedTaskStructure,
  planScopedTaskStructure,
  ScopedTaskStructureChange,
} from './scoped-task-structure';
import {
  applyScopedArchiveTransition,
  buildScopedArchiveTransition,
  normalizeScopedArchiveTransition,
  planScopedArchiveOperations,
  ScopedArchiveTransition,
  validateScopedArchiveTransition,
} from './scoped-archive-transitions';
import {
  buildScopedPluginChanges,
  planScopedPluginOperations,
  ScopedPluginChangeBatch,
} from './scoped-plugin-data';
import {
  buildCrossScopeMoves,
  planCrossScopeMoveOperations,
  ScopedCrossScopeMoves,
  validateCrossScopeMoves,
} from './scoped-cross-scope-moves';

export interface ProjectSyncScope {
  targetId: string;
  revision: number;
  projectIds: readonly string[];
  pluginIds?: readonly string[];
}

type ScopedEntity = 'task' | 'project' | 'note';
type FieldValue = string | number | boolean | string[] | Record<string, number> | null;
type ScopedValue = FieldValue;
type EntityFields = Record<string, unknown>;

export interface ScopedFieldChange {
  entity: ScopedEntity;
  id: string;
  field: string;
  before: FieldValue;
  after: FieldValue;
  title?: string;
  modified?: number;
}

export interface ScopedProjectChangeBatch {
  targetId: string;
  revision: number;
  sequence: number;
  changes: ScopedFieldChange[];
  tagDefs?: Tag[];
  taskStructure?: ScopedTaskStructureChange;
  archiveTransition?: ScopedArchiveTransition;
  pluginChanges?: ScopedPluginChangeBatch;
  crossScopeMoves?: ScopedCrossScopeMoves;
}

export interface ScopedProjectCursor {
  targetId: string;
  revision: number;
  sequence: number;
}

// Only scalar content fields whose replay cannot change membership are admitted.
// Structural changes need an atomic project/task/reference reconciliation policy.
const isNonNegativeFinite = (value: FieldValue): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const FIELDS = {
  task: {
    isDone: (value: FieldValue): boolean => typeof value === 'boolean',
    doneOn: isScopedTaskTimestamp,
    wontDoOn: isScopedTaskTimestamp,
    remindAt: isScopedTaskTimestamp,
    deadlineRemindAt: isScopedTaskTimestamp,
    dueDay: isScopedDayString,
    dueWithTime: isScopedTaskTimestamp,
    deadlineDay: isScopedDayString,
    deadlineWithTime: isScopedTaskTimestamp,
    priority: isScopedPriority,
    tagIds: isScopedTagIds,
    timeSpent: isNonNegativeFinite,
    timeSpentOnDay: isScopedTimeSpentOnDay,
    title: (value: FieldValue): boolean => typeof value === 'string',
    notes: (value: FieldValue): boolean => value === null || typeof value === 'string',
    timeEstimate: isNonNegativeFinite,
  },
  project: { title: (value: FieldValue): boolean => typeof value === 'string' },
  note: {
    content: (value: FieldValue): boolean => typeof value === 'string',
  },
} as const;

export const scopedFieldNames = (entity: ScopedEntity): string[] =>
  Object.keys(FIELDS[entity]);

const ENTITY_TYPES = { task: 'TASK', project: 'PROJECT', note: 'NOTE' } as const;

const scopeMatches = (scope: ProjectSyncScope, cursor: ScopedProjectCursor): boolean =>
  cursor.targetId === scope.targetId && cursor.revision === scope.revision;

const isValidField = (
  entity: ScopedEntity,
  field: string,
  value: FieldValue,
): boolean => {
  if (!Object.hasOwn(FIELDS, entity) || !Object.hasOwn(FIELDS[entity], field))
    return false;
  const validators: Record<string, (value: FieldValue) => boolean> = FIELDS[entity];
  return validators[field](value);
};

const normalizeDayMap = (value: Record<string, unknown>): Record<string, number> => {
  const result: Record<string, number> = {};
  for (const key of Object.keys(value).sort()) {
    const amount = value[key];
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new Error('Unsupported scoped field value');
    }
    if (amount > 0) result[key] = amount;
  }
  return result;
};

const fieldValue = (value: unknown, field?: string): FieldValue => {
  if (value === undefined || value === null) return null;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  if (field === 'tagIds' && Array.isArray(value)) {
    return [...value];
  }
  if (field === 'timeSpentOnDay' && typeof value === 'object' && !Array.isArray(value)) {
    return normalizeDayMap(value as Record<string, unknown>);
  }
  throw new Error('Unsupported scoped field value');
};

const entityDisplayTitle = (
  entity: ScopedEntity,
  record: EntityFields | undefined,
  id: string,
): string => {
  if (entity === 'note') {
    const content =
      typeof record?.['content'] === 'string' ? record['content'].trim() : '';
    return content ? content.slice(0, 48) : id;
  }
  const title = typeof record?.['title'] === 'string' ? record['title'].trim() : '';
  return title || id;
};

const entityModifiedAt = (record: EntityFields | undefined): number | undefined => {
  const mod = record?.['modified'];
  return typeof mod === 'number' && Number.isFinite(mod) && mod > 0 ? mod : undefined;
};

const syncTaskTagMembership = (
  data: AppDataComplete,
  taskId: string,
  tagIds: readonly string[],
  tagDefs?: ReadonlyMap<string, Tag>,
): void => {
  const wanted = new Set(tagIds);
  for (const existingTagId of Object.keys(data.tag.entities)) {
    if (existingTagId === TODAY_TAG.id) continue;
    const tag = data.tag.entities[existingTagId];
    if (!tag) continue;
    const hasTask = tag.taskIds.includes(taskId);
    if (wanted.has(existingTagId) && !hasTask) {
      data.tag.entities[existingTagId] = { ...tag, taskIds: [...tag.taskIds, taskId] };
    } else if (!wanted.has(existingTagId) && hasTask) {
      data.tag.entities[existingTagId] = {
        ...tag,
        taskIds: tag.taskIds.filter((id) => id !== taskId),
      };
    }
  }
  for (const tagId of wanted) {
    if (tagId === TODAY_TAG.id || data.tag.entities[tagId]) continue;
    const def = tagDefs?.get(tagId);
    if (def) {
      data.tag.entities[tagId] = { ...structuredClone(def), taskIds: [taskId] };
      data.tag.ids = [...new Set([...data.tag.ids.map(String), tagId])];
    }
  }
};

/** Completed tasks can still have a local planner entry for their due day.
 * Keep the due date on the task and ignore only this derived index in comparisons. */
export const omitCompletedPlannerEntries = (data: AppDataComplete): void => {
  for (const [day, ids] of Object.entries(data.planner.days)) {
    const retained = ids.filter((id) => {
      const task = data.task.entities[id];
      return !task?.isDone || task.dueDay !== day || !!task.dueWithTime;
    });
    if (retained.length) data.planner.days[day] = retained;
    else delete data.planner.days[day];
  }
};

const stripPlannerAndTodayForTasks = (
  data: AppDataComplete,
  taskIds: ReadonlySet<string>,
): void => {
  if (!taskIds.size) return;
  const today = data.tag.entities[TODAY_TAG.id];
  if (today) {
    data.tag.entities[TODAY_TAG.id] = {
      ...today,
      taskIds: today.taskIds.filter((id) => !taskIds.has(id)),
    };
  }
  if (data.planner?.days) {
    const nextDays: Record<string, string[]> = {};
    for (const [day, ids] of Object.entries(data.planner.days)) {
      const filtered = (ids ?? []).filter((id) => !taskIds.has(id));
      if (filtered.length) nextDays[day] = filtered;
    }
    data.planner = { ...data.planner, days: nextDays };
  }
};

const syncPlannerAndTodayForTask = (
  data: AppDataComplete,
  taskId: string,
  dueDay: string | null | undefined,
): void => {
  stripPlannerAndTodayForTasks(data, new Set([taskId]));
  if (!dueDay) return;
  const days = { ...(data.planner?.days ?? {}) };
  const list = days[dueDay] ?? [];
  if (!list.includes(taskId)) {
    days[dueDay] = [...list, taskId];
    data.planner = { ...(data.planner ?? { days: {} }), days };
  }
};

// Completing a task removes only the system in-progress tag. Keep all other
// memberships local and account for the tag's reverse index in the checkpoint.
const removeInProgress = (data: AppDataComplete, id: string): void => {
  const task = data.task.entities[id]!;
  if (!task.tagIds.includes(IN_PROGRESS_TAG.id)) return;
  data.task.entities[id] = {
    ...task,
    tagIds: task.tagIds.filter((tagId) => tagId !== IN_PROGRESS_TAG.id),
  };
  const tag = data.tag.entities[IN_PROGRESS_TAG.id];
  if (tag)
    data.tag.entities[IN_PROGRESS_TAG.id] = {
      ...tag,
      taskIds: tag.taskIds.filter((taskId) => taskId !== id),
    };
};

// Work on a detached graph so the original checkpoint retains the full task history.
const withoutLiveTasks = (
  source: AppDataComplete,
  ids: ReadonlySet<string>,
): AppDataComplete => {
  if (!ids.size) return source;
  const data = structuredClone(source);
  for (const id of ids) delete data.task.entities[id];
  data.task.ids = data.task.ids.filter((id) => !ids.has(id));
  for (const task of Object.values(data.task.entities)) {
    if (task && task.subTaskIds.some((id) => ids.has(id))) {
      data.task.entities[task.id] = {
        ...task,
        subTaskIds: task.subTaskIds.filter((id) => !ids.has(id)),
      };
    }
  }
  for (const project of Object.values(data.project.entities)) {
    if (!project) continue;
    data.project.entities[project.id] = {
      ...project,
      taskIds: project.taskIds.filter((id) => !ids.has(id)),
      backlogTaskIds: project.backlogTaskIds.filter((id) => !ids.has(id)),
    };
  }
  return data;
};

/** Produce a change batch solely from already-projected state. Unsupported changes
 * stop delivery; silently acknowledging them would lose edits. */
export const createScopedProjectChangeBatch = (
  scope: ProjectSyncScope,
  cursor: ScopedProjectCursor,
  before: AppStateSnapshot,
  after: AppStateSnapshot,
): ScopedProjectChangeBatch => {
  if (
    !scopeMatches(scope, cursor) ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    cursor.sequence >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error('Invalid scoped delivery cursor');
  }
  const pluginIds = scope.pluginIds ?? [];
  const base = projectSnapshotForScope(before, scope.projectIds, pluginIds);
  const next = projectSnapshotForScope(after, scope.projectIds, pluginIds);
  const beforeFull = withDefaultModelSlices(before);
  const afterFull = withDefaultModelSlices(after);
  const archiveTransition = buildScopedArchiveTransition(
    beforeFull,
    afterFull,
    scope.projectIds,
  );
  if (archiveTransition) normalizeScopedArchiveTransition(base, next, archiveTransition);
  const pluginChanges = buildScopedPluginChanges(beforeFull, afterFull, pluginIds);
  if (pluginChanges) {
    base.pluginUserData = [];
    next.pluginUserData = [];
    base.pluginMetadata = [];
    next.pluginMetadata = [];
  }
  const crossScopeMoves = buildCrossScopeMoves(beforeFull, afterFull, scope.projectIds);
  // Compare ordinary creations, deletions and moves after accounting for the
  // separate archive and boundary operations. They can share an offline batch.
  const leaving = new Set([
    ...(archiveTransition?.archived.map(({ task }) => task.id) ?? []),
    ...(crossScopeMoves?.exportedOut.map(({ id }) => id) ?? []),
  ]);
  const entering = new Set([
    ...(archiveTransition?.restored.map(({ task }) => task.id) ?? []),
    ...(crossScopeMoves?.importedIn.map(({ id }) => id) ?? []),
  ]);
  const graphBefore = withoutLiveTasks(beforeFull, leaving);
  const graphAfter = withoutLiveTasks(afterFull, entering);
  if (archiveTransition || leaving.size || entering.size) {
    for (const [data, ids] of [
      [base, leaving],
      [next, entering],
    ] as const) {
      const remaining = projectSnapshotForScope(
        withoutLiveTasks(data, ids),
        scope.projectIds,
        pluginIds,
      );
      data.task = remaining.task;
      data.project = remaining.project;
      data.tag = remaining.tag;
      data.section = remaining.section;
      data.planner = remaining.planner;
    }
  }
  const taskStructure = buildScopedTaskStructure(
    graphBefore,
    graphAfter,
    scope.projectIds,
  );
  if (taskStructure) normalizeScopedTaskStructure(base, next, taskStructure);
  let removedInProgress = false;
  for (const id of next.task.ids) {
    const previous = base.task.entities[id];
    const current = next.task.entities[id];
    if (
      previous &&
      current?.isDone &&
      !previous.isDone &&
      previous.tagIds.includes(IN_PROGRESS_TAG.id) &&
      !current.tagIds.includes(IN_PROGRESS_TAG.id) &&
      deepEqual(
        previous.tagIds.filter((tagId) => tagId !== IN_PROGRESS_TAG.id),
        current.tagIds,
      )
    ) {
      removeInProgress(base, id);
      removedInProgress = true;
    }
  }
  if (removedInProgress) {
    // The last active task can also remove the tag from the projection.
    const membership = projectSnapshotForScope(base, scope.projectIds, pluginIds);
    base.tag = membership.tag;
    base.section = membership.section;
  }
  const changes: ScopedFieldChange[] = [];
  const tagDefsById = new Map<string, Tag>();
  const dueChangedTasks = new Set<string>();
  const tagChangedTasks = new Set<string>();
  const touchedTagIds = new Set<string>();
  const afterTagDefs = new Map<string, Tag>();
  for (const tag of Object.values(afterFull.tag.entities)) {
    if (tag && tag.id !== TODAY_TAG.id) afterTagDefs.set(tag.id, tag);
  }
  const entities = Object.keys(FIELDS) as ScopedEntity[];
  for (const entity of entities) {
    for (const id of next[entity].ids) {
      const previous = base[entity].entities[id] as EntityFields | undefined;
      const current = next[entity].entities[id] as EntityFields | undefined;
      if (typeof id !== 'string' || !previous || !current)
        throw new Error('Unsupported scoped entity creation');
      const title = entityDisplayTitle(entity, current, id);
      const modified = entityModifiedAt(current);
      for (const field of Object.keys(FIELDS[entity])) {
        if (deepEqual(previous[field], current[field])) continue;
        const beforeValue = fieldValue(previous[field], field);
        const afterValue = fieldValue(current[field], field);
        if (
          !isValidField(entity, field, beforeValue) ||
          !isValidField(entity, field, afterValue)
        ) {
          throw new Error(
            `Invalid scoped field change (${entity} "${title}" field "${field}")`,
          );
        }
        if (!deepEqual(beforeValue, afterValue)) {
          changes.push({
            entity,
            id,
            field,
            before: beforeValue,
            after: afterValue,
            title,
            ...(modified ? { modified } : {}),
          });
          if (entity === 'task' && (field === 'dueDay' || field === 'dueWithTime')) {
            dueChangedTasks.add(id);
          }
          if (entity === 'task' && field === 'tagIds') {
            tagChangedTasks.add(id);
            for (const tagId of (beforeValue as string[] | null) ?? []) {
              touchedTagIds.add(tagId);
            }
            for (const tagId of (afterValue as string[] | null) ?? []) {
              touchedTagIds.add(tagId);
              const def = afterTagDefs.get(tagId);
              if (def && !base.tag.entities[tagId]) {
                tagDefsById.set(tagId, { ...structuredClone(def), taskIds: [] });
              }
            }
          }
        }
        // Compare the rest of the detached snapshot to catch changes in any
        // unsupported field, including references, archives and shared slices.
        if (Object.hasOwn(previous, field)) current[field] = previous[field];
        else delete current[field];
      }
      // Native LWW replay stamps modified on the receiving device. It is
      // display metadata, not part of the replicated content or conflict base.
      if (Object.hasOwn(previous, 'modified')) current['modified'] = previous['modified'];
      else delete current['modified'];
    }
  }
  for (const task of [
    ...(taskStructure?.created ?? []),
    ...(taskStructure?.deleted ?? []),
    ...(crossScopeMoves?.importedIn.map((i) => i.task) ?? []),
  ]) {
    dueChangedTasks.add(task.id);
    for (const tagId of task.tagIds ?? []) touchedTagIds.add(tagId);
  }
  for (const item of crossScopeMoves?.exportedOut ?? []) {
    dueChangedTasks.add(item.id);
  }
  if (tagChangedTasks.size || touchedTagIds.size) {
    // Compare only tag definitions & memberships for tasks whose tagIds did NOT change.
    // Drop tags that become empty after removing changed/created/deleted task refs so
    // adding a brand-new tag or removing the last reference to a tag never triggers a
    // false "Unsupported scoped state change".
    const strippedIds = new Set<string>([
      ...tagChangedTasks,
      ...(taskStructure?.created.map((t) => t.id) ?? []),
      ...(taskStructure?.deleted.map((t) => t.id) ?? []),
      ...(crossScopeMoves?.importedIn.map((i) => i.id) ?? []),
      ...(crossScopeMoves?.exportedOut.map((i) => i.id) ?? []),
    ]);
    for (const data of [base, next]) {
      for (const taskId of strippedIds) {
        for (const tag of Object.values(data.tag.entities)) {
          if (!tag || tag.id === TODAY_TAG.id) continue;
          data.tag.entities[tag.id] = {
            ...tag,
            taskIds: tag.taskIds.filter((id) => id !== taskId),
          };
        }
      }
      for (const tagId of touchedTagIds) {
        if (tagId === TODAY_TAG.id) continue;
        const tag = data.tag.entities[tagId];
        if (!tag || tag.taskIds.length === 0) {
          delete data.tag.entities[tagId];
          data.tag.ids = data.tag.ids.map(String).filter((id) => id !== tagId);
        }
      }
    }
  }
  // Phone and PC can represent the same dueDay in either TODAY_TAG.taskIds or
  // planner.days[dueDay] across UTC/local midnight boundaries. Treat that pure
  // index difference as equivalent when the task's dueDay itself matches.
  for (const id of next.task.ids) {
    if (dueChangedTasks.has(id)) continue;
    const beforeDue = base.task.entities[id]?.dueDay;
    const afterDue = next.task.entities[id]?.dueDay;
    if (!beforeDue || beforeDue !== afterDue) continue;
    const baseInToday = !!base.tag.entities[TODAY_TAG.id]?.taskIds.includes(id);
    const nextInToday = !!next.tag.entities[TODAY_TAG.id]?.taskIds.includes(id);
    const baseInPlanner = !!base.planner?.days?.[beforeDue]?.includes(id);
    const nextInPlanner = !!next.planner?.days?.[afterDue]?.includes(id);
    if (
      (baseInToday && nextInPlanner && !nextInToday && !baseInPlanner) ||
      (nextInToday && baseInPlanner && !baseInToday && !nextInPlanner)
    ) {
      dueChangedTasks.add(id);
    }
  }
  if (dueChangedTasks.size) {
    stripPlannerAndTodayForTasks(base, dueChangedTasks);
    stripPlannerAndTodayForTasks(next, dueChangedTasks);
  }
  // Collect tagDefs referenced by newly created or cross-scope imported tasks too.
  for (const task of [
    ...(taskStructure?.created ?? []),
    ...(crossScopeMoves?.importedIn.map((i) => i.task) ?? []),
  ]) {
    for (const tagId of task.tagIds ?? []) {
      const def = afterTagDefs.get(tagId);
      if (def && !tagDefsById.has(tagId)) {
        tagDefsById.set(tagId, { ...structuredClone(def), taskIds: [] });
      }
    }
  }
  const tagDefs = tagDefsById.size
    ? [...tagDefsById.values()].sort((a, b) => a.id.localeCompare(b.id))
    : undefined;
  // The encrypted checkpoint is JSON on disk. Optional undefined object
  // fields and task adapter insertion order carry no projected user intent.
  for (const data of [base, next]) {
    data.task.isDataLoaded = true;
    omitCompletedPlannerEntries(data);
    // Native task creation appends to tag lists on the receiving device.
    // Compare ordinary membership without imposing the sender's local order.
    for (const tag of Object.values(data.tag.entities)) {
      if (tag && tag.id !== TODAY_TAG.id) tag.taskIds.sort();
    }
    // The virtual Today tag is profile-wide. Only its selected task order
    // participates in ongoing sync. A bootstrap theme choice is local.
    const today = data.tag.entities[TODAY_TAG.id];
    if (today) {
      data.tag.entities[TODAY_TAG.id] = {
        ...today,
        created: 0,
        theme: {},
      };
    }
    data.archiveYoung.lastTimeTrackingFlush = 0;
    data.archiveOld.lastTimeTrackingFlush = 0;
    for (const state of [
      data.task,
      data.project,
      data.tag,
      data.note,
      data.section,
      data.taskRepeatCfg,
      data.archiveYoung.task,
      data.archiveOld.task,
    ]) {
      state.ids.sort();
      for (const entity of Object.values(state.entities))
        if (entity) delete (entity as Record<string, unknown>)['modified'];
    }
  }
  if (!deepEqual(JSON.parse(JSON.stringify(base)), JSON.parse(JSON.stringify(next))))
    throw new Error('Unsupported scoped state change');
  return {
    targetId: scope.targetId,
    revision: scope.revision,
    sequence: cursor.sequence + 1,
    changes,
    ...(tagDefs ? { tagDefs } : {}),
    ...(taskStructure ? { taskStructure } : {}),
    ...(archiveTransition ? { archiveTransition } : {}),
    ...(pluginChanges ? { pluginChanges } : {}),
    ...(crossScopeMoves ? { crossScopeMoves } : {}),
  };
};

export type ScopedConflictResolution = 'USE_LOCAL' | 'USE_REMOTE';

export interface ScopedConflictItem {
  entity: ScopedEntity | 'tag';
  id: string;
  field: string;
  base: ScopedValue;
  local: ScopedValue;
  remote: ScopedValue;
  title?: string;
  localModified?: number;
  remoteModified?: number;
}

export class ScopedConflictError extends Error {
  readonly conflicts: ScopedConflictItem[];
  constructor(conflicts: ScopedConflictItem[]) {
    super(`Concurrent scoped field conflict (${conflicts.length})`);
    this.name = 'ScopedConflictError';
    this.conflicts = conflicts;
  }
}

/** Validate incoming changes against current authoritative project ownership and
 * prepare replay-compatible patches. The caller advances the cursor only after
 * durably applying every operation. No source state is mutated here. */
export const planScopedProjectReconciliation = (
  scope: ProjectSyncScope,
  cursor: ScopedProjectCursor,
  batch: ScopedProjectChangeBatch,
  current: AppStateSnapshot,
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
  conflictResolution?: ScopedConflictResolution,
): { operations: Operation[]; nextCursor: ScopedProjectCursor } => {
  if (
    !scopeMatches(scope, cursor) ||
    !scopeMatches(scope, batch) ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0 ||
    !Number.isSafeInteger(batch.sequence) ||
    batch.sequence !== cursor.sequence + 1 ||
    !Array.isArray(batch.changes)
  ) {
    throw new Error('Invalid scoped delivery sequence or revision');
  }
  const pluginIds = scope.pluginIds ?? [];
  if (batch.archiveTransition) {
    validateScopedArchiveTransition(batch.archiveTransition, scope.projectIds);
  }
  if (batch.crossScopeMoves) {
    validateCrossScopeMoves(batch.crossScopeMoves, scope.projectIds);
  }
  const projected = projectSnapshotForScope(current, scope.projectIds, pluginIds);
  const currentSlices = withDefaultModelSlices(current);
  const conflicts: ScopedConflictItem[] = [];
  const skipNonScalarOps = conflictResolution === 'USE_LOCAL';
  const tagOps: Operation[] = [];
  let tagClock = vectorClock;
  const requestedTags = new Set<string>();
  for (const task of [
    ...(batch.taskStructure?.created ?? []),
    ...(batch.crossScopeMoves?.importedIn.map((item) => item.task) ?? []),
  ]) {
    if (!isScopedTagIds(task.tagIds)) throw new Error('Invalid scoped task tags');
    for (const id of task.tagIds) requestedTags.add(id);
  }
  for (const change of batch.changes) {
    if (
      change?.entity === 'task' &&
      change.field === 'tagIds' &&
      isScopedTagIds(change.after)
    ) {
      for (const id of change.after) requestedTags.add(id);
    }
  }
  const definitions = new Set<string>();
  if (!skipNonScalarOps && batch.tagDefs?.length) {
    for (const def of batch.tagDefs) {
      if (
        !def ||
        typeof def.id !== 'string' ||
        !requestedTags.has(def.id) ||
        definitions.has(def.id) ||
        typeof def.title !== 'string' ||
        def.id === TODAY_TAG.id ||
        Object.hasOwn(Object.prototype, def.id)
      ) {
        throw new Error('Invalid scoped tag definition');
      }
      definitions.add(def.id);
      if (currentSlices.tag.entities[def.id]) continue;
      tagClock = incrementVectorClock(tagClock, clientId);
      tagOps.push({
        id: uuidv7(),
        actionType: ActionType.TAG_ADD,
        opType: OpType.Create,
        entityType: 'TAG',
        entityId: def.id,
        payload: { tag: { ...structuredClone(def), taskIds: [] } },
        clientId,
        vectorClock: tagClock,
        timestamp,
        schemaVersion: CURRENT_SCHEMA_VERSION,
      });
    }
  }
  if (
    !skipNonScalarOps &&
    [...requestedTags].some(
      (id) => !currentSlices.tag.entities[id] && !definitions.has(id),
    )
  ) {
    throw new Error('Missing scoped tag definition');
  }
  const pluginPlan =
    !skipNonScalarOps && batch.pluginChanges
      ? planScopedPluginOperations(
          batch.pluginChanges,
          pluginIds,
          clientId,
          tagClock,
          timestamp,
        )
      : { operations: [], vectorClock: tagClock };
  // A retry or post-apply check must not replay already stored plugin records.
  if (batch.pluginChanges && !skipNonScalarOps) {
    const { userDataUpserts, metadataUpserts } = batch.pluginChanges;
    pluginPlan.operations = pluginPlan.operations.filter((op) => {
      const data = op.entityType === 'PLUGIN_USER_DATA';
      const records = data ? currentSlices.pluginUserData : currentSlices.pluginMetadata;
      const stored = records?.find((record) => record.id === op.entityId);
      const wanted = (data ? userDataUpserts : metadataUpserts).find(
        (record) => record.id === op.entityId,
      );
      return !deepEqual(stored, wanted);
    });
  }
  let structuralPlan = {
    operations: [] as Operation[],
    vectorClock: pluginPlan.vectorClock,
  };
  if (!skipNonScalarOps && batch.taskStructure) {
    try {
      const separateIds = new Set([
        ...(batch.archiveTransition?.archived.map(({ task }) => task.id) ?? []),
        ...(batch.archiveTransition?.restored.map(({ task }) => task.id) ?? []),
        ...(batch.crossScopeMoves?.exportedOut.map(({ id }) => id) ?? []),
        ...(batch.crossScopeMoves?.importedIn.map(({ id }) => id) ?? []),
      ]);
      if (
        batch.taskStructure.before.tasks.some(({ id }) => separateIds.has(id)) ||
        batch.taskStructure.after.tasks.some(({ id }) => separateIds.has(id))
      ) {
        throw new Error('Duplicate scoped task lifecycle');
      }
      structuralPlan = planScopedTaskStructure(
        withoutLiveTasks(currentSlices, separateIds),
        scope.projectIds,
        batch.taskStructure,
        clientId,
        pluginPlan.vectorClock,
        timestamp,
        conflictResolution === 'USE_REMOTE',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Structure conflict';
      if (/conflict/i.test(msg) && conflictResolution !== 'USE_REMOTE') {
        conflicts.push({
          entity: 'task',
          id:
            batch.taskStructure.deleted[0]?.id ??
            batch.taskStructure.created[0]?.id ??
            batch.taskStructure.after.tasks[0]?.id ??
            scope.targetId,
          field: 'structure',
          base: null,
          local: 'local task structure',
          remote: msg,
          title:
            batch.taskStructure.deleted[0]?.title ??
            batch.taskStructure.created[0]?.title,
        });
      } else {
        throw err;
      }
    }
  }
  let archiveOpsPlan = {
    operations: [] as Operation[],
    vectorClock: structuralPlan.vectorClock,
  };
  if (!skipNonScalarOps && batch.archiveTransition) {
    try {
      if (conflictResolution !== 'USE_REMOTE') {
        applyScopedArchiveTransition(
          currentSlices,
          scope.projectIds,
          batch.archiveTransition,
        );
      }
      archiveOpsPlan = planScopedArchiveOperations(
        currentSlices,
        scope.projectIds,
        batch.archiveTransition,
        clientId,
        structuralPlan.vectorClock,
        timestamp,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Archive conflict';
      if (/conflict/i.test(msg) && conflictResolution !== 'USE_REMOTE') {
        const refTask =
          batch.archiveTransition.archived[0]?.task ??
          batch.archiveTransition.restored[0]?.task ??
          batch.archiveTransition.movedBetweenTiers[0]?.task ??
          batch.archiveTransition.deleted?.[0]?.task;
        const localEntity = refTask ? currentSlices.task.entities[refTask.id] : undefined;
        conflicts.push({
          entity: 'task',
          id: refTask?.id ?? scope.targetId,
          field: 'archive',
          base: null,
          local: 'local archive state',
          remote: msg,
          ...(refTask
            ? { title: entityDisplayTitle('task', localEntity ?? refTask, refTask.id) }
            : {}),
          ...(localEntity && entityModifiedAt(localEntity)
            ? { localModified: entityModifiedAt(localEntity) }
            : {}),
          ...(refTask && entityModifiedAt(refTask)
            ? { remoteModified: entityModifiedAt(refTask) }
            : {}),
        });
      } else {
        throw err;
      }
    }
  }
  let crossMovePlan = {
    operations: [] as Operation[],
    vectorClock: archiveOpsPlan.vectorClock,
  };
  if (!skipNonScalarOps && batch.crossScopeMoves) {
    crossMovePlan = planCrossScopeMoveOperations(
      currentSlices,
      scope.projectIds,
      batch.crossScopeMoves,
      clientId,
      archiveOpsPlan.vectorClock,
      timestamp,
    );
  }
  const lifecycleIds = new Set([
    ...(batch.archiveTransition?.archived.map(({ task }) => task.id) ?? []),
    ...(batch.archiveTransition?.restored.map(({ task }) => task.id) ?? []),
    ...(batch.archiveTransition?.deleted?.map(({ task }) => task.id) ?? []),
    ...(batch.taskStructure?.deleted.map(({ id }) => id) ?? []),
    ...(batch.taskStructure?.created.map(({ id }) => id) ?? []),
    ...(batch.crossScopeMoves?.exportedOut.map(({ id }) => id) ?? []),
    ...(batch.crossScopeMoves?.importedIn.map(({ id }) => id) ?? []),
  ]);
  const patches = new Map<
    string,
    { entity: ScopedEntity; id: string; changes: EntityFields }
  >();
  const seen = new Set<string>();
  for (const change of batch.changes) {
    if (
      !change ||
      typeof change.id !== 'string' ||
      typeof change.field !== 'string' ||
      !isValidField(change.entity, change.field, change.before) ||
      !isValidField(change.entity, change.field, change.after)
    )
      throw new Error('Invalid scoped change');
    if (change.entity === 'task' && lifecycleIds.has(change.id))
      throw new Error(
        'Cannot separately edit a task created or deleted by the same scoped batch',
      );
    const state = projected[change.entity];
    const entity = Object.hasOwn(state.entities, change.id)
      ? (state.entities[change.id] as EntityFields)
      : undefined;
    if (!entity || entity['id'] !== change.id)
      throw new Error('Entity is outside the authorized scope');
    const key = JSON.stringify([change.entity, change.id]);
    const fieldKey = JSON.stringify([key, change.field]);
    if (seen.has(fieldKey)) throw new Error('Duplicate scoped change');
    seen.add(fieldKey);
    const actual = fieldValue(entity[change.field], change.field);
    const clearProgress =
      change.entity === 'task' &&
      change.field === 'isDone' &&
      change.after === true &&
      projected.task.entities[change.id]!.tagIds.includes(IN_PROGRESS_TAG.id);
    if (deepEqual(actual, change.after) && !clearProgress) continue; // Retry after a durable write but before cursor commit.
    if (!deepEqual(actual, change.before) && !deepEqual(actual, change.after)) {
      if (conflictResolution === 'USE_LOCAL') continue;
      if (conflictResolution !== 'USE_REMOTE') {
        const localModified = entityModifiedAt(entity);
        conflicts.push({
          entity: change.entity,
          id: change.id,
          field: change.field,
          base: change.before,
          local: actual,
          remote: change.after,
          title: change.title ?? entityDisplayTitle(change.entity, entity, change.id),
          ...(localModified ? { localModified } : {}),
          ...(change.modified ? { remoteModified: change.modified } : {}),
        });
        continue;
      }
    }
    // Never write a dangling tagId when USE_LOCAL skipped creating remote tagDefs.
    if (
      skipNonScalarOps &&
      change.entity === 'task' &&
      change.field === 'tagIds' &&
      Array.isArray(change.after) &&
      change.after.some((tagId) => !currentSlices.tag.entities[tagId])
    ) {
      continue;
    }
    const patch = patches.get(key) ?? {
      entity: change.entity,
      id: change.id,
      changes: {},
    };
    patch.changes[change.field] = change.after === null ? undefined : change.after;
    if (clearProgress) {
      const baseTags = Array.isArray(patch.changes['tagIds'])
        ? (patch.changes['tagIds'] as string[])
        : projected.task.entities[change.id]!.tagIds;
      patch.changes['tagIds'] = baseTags.filter((tagId) => tagId !== IN_PROGRESS_TAG.id);
    }
    patches.set(key, patch);
  }
  if (conflicts.length) throw new ScopedConflictError(conflicts);
  for (const patch of patches.values()) {
    if (
      patch.entity === 'task' &&
      patch.changes['isDone'] === true &&
      Array.isArray(patch.changes['tagIds'])
    ) {
      patch.changes['tagIds'] = patch.changes['tagIds'].filter(
        (id) => id !== IN_PROGRESS_TAG.id,
      );
    }
  }
  let nextClock = crossMovePlan.vectorClock;
  const operations = [...patches.values()].map((patch) => {
    nextClock = incrementVectorClock(nextClock, clientId);
    return createLWWUpdateOp(
      ENTITY_TYPES[patch.entity],
      patch.id,
      patch.changes,
      clientId,
      nextClock,
      timestamp,
      'patch',
      undefined,
      true,
    );
  });
  return {
    operations: [
      ...tagOps,
      ...pluginPlan.operations,
      ...structuralPlan.operations,
      ...archiveOpsPlan.operations,
      ...crossMovePlan.operations,
      ...operations,
    ],
    nextCursor: {
      targetId: scope.targetId,
      revision: scope.revision,
      sequence: batch.sequence,
    },
  };
};

/** Advance an acknowledged local projection by an incoming delivery only. This
 * keeps unrelated, unsent local edits out of the baseline and prevents echoing
 * remote changes as new local edits. Validation uses the same reconciliation
 * rules as the authoritative receiver before changing detached metadata. */
export const rebaseScopedProjection = (
  scope: ProjectSyncScope,
  baseline: AppStateSnapshot,
  batch: ScopedProjectChangeBatch,
): AppDataComplete => {
  planScopedProjectReconciliation(
    scope,
    { targetId: scope.targetId, revision: scope.revision, sequence: batch.sequence - 1 },
    batch,
    baseline,
    'baseline',
    {},
    0,
  );
  const pluginIds = scope.pluginIds ?? [];
  const data = projectSnapshotForScope(baseline, scope.projectIds, pluginIds);
  const tagDefMap = new Map((batch.tagDefs ?? []).map((tag) => [tag.id, tag]));
  if (batch.taskStructure) {
    const transition = batch.taskStructure;
    const previous = new Map(transition.before.tasks.map((task) => [task.id, task]));
    for (const task of transition.deleted) delete data.task.entities[task.id];
    data.task.ids = data.task.ids.filter((id) => !!data.task.entities[id]);
    for (const task of transition.deleted) {
      stripPlannerAndTodayForTasks(data, new Set([task.id]));
      for (const tag of Object.values(data.tag.entities)) {
        if (!tag || tag.id === TODAY_TAG.id) continue;
        if (tag.taskIds.includes(task.id)) {
          data.tag.entities[tag.id] = {
            ...tag,
            taskIds: tag.taskIds.filter((taskId) => taskId !== task.id),
          };
        }
      }
    }
    for (const task of transition.created) {
      if (!data.task.entities[task.id]) {
        data.task.entities[task.id] = structuredClone(task);
        data.task.ids.push(task.id);
      }
      syncTaskTagMembership(data, task.id, task.tagIds ?? [], tagDefMap);
      syncPlannerAndTodayForTask(data, task.id, task.dueDay);
    }
    for (const task of transition.after.tasks) {
      if (deepEqual(previous.get(task.id), task)) continue;
      const updated = {
        ...data.task.entities[task.id]!,
        projectId: task.projectId,
        parentId: task.parentId ?? undefined,
        subTaskIds: [...task.subTaskIds],
      };
      data.task.entities[task.id] = updated;
    }
    for (const update of transition.parentTimeUpdates ?? []) {
      const target = data.task.entities[update.id];
      if (target) {
        data.task.entities[update.id] = {
          ...target,
          timeSpent: update.timeSpent,
          timeEstimate: update.timeEstimate,
          timeSpentOnDay: structuredClone(update.timeSpentOnDay),
        };
      }
    }
    const previousProjects = new Map(
      transition.before.projects.map((project) => [project.id, project]),
    );
    for (const project of transition.after.projects) {
      if (deepEqual(previousProjects.get(project.id), project)) continue;
      data.project.entities[project.id] = {
        ...data.project.entities[project.id]!,
        taskIds: [...project.taskIds],
        backlogTaskIds: [...project.backlogTaskIds],
      };
    }
  }
  if (batch.archiveTransition) {
    const merged = applyScopedArchiveTransition(
      data,
      scope.projectIds,
      batch.archiveTransition,
    );
    data.archiveYoung = merged.archiveYoung;
    data.archiveOld = merged.archiveOld;
    const removed = new Set(merged.taskIdsRemoved);
    for (const id of removed) delete data.task.entities[id];
    for (const project of Object.values(data.project.entities)) {
      if (!project) continue;
      data.project.entities[project.id] = {
        ...project,
        taskIds: project.taskIds.filter((id) => !removed.has(id)),
        backlogTaskIds: project.backlogTaskIds.filter((id) => !removed.has(id)),
      };
    }
    stripPlannerAndTodayForTasks(data, removed);
    data.task.ids = data.task.ids.filter((id) => !!data.task.entities[id]);
    for (const task of merged.tasksRestored) {
      if (!data.task.entities[task.id]) {
        data.task.entities[task.id] = task;
        data.task.ids.push(task.id);
        const project = data.project.entities[task.projectId];
        if (project && !task.parentId && !project.taskIds.includes(task.id)) {
          data.project.entities[task.projectId] = {
            ...project,
            taskIds: [...project.taskIds, task.id],
          };
        }
      }
    }
  }
  if (batch.crossScopeMoves) {
    const exportedIds = new Set(batch.crossScopeMoves.exportedOut.map(({ id }) => id));
    for (const { id, fromProjectId, parentId } of batch.crossScopeMoves.exportedOut) {
      delete data.task.entities[id];
      const project = data.project.entities[fromProjectId];
      if (project) {
        data.project.entities[fromProjectId] = {
          ...project,
          taskIds: project.taskIds.filter((taskId) => taskId !== id),
          backlogTaskIds: project.backlogTaskIds.filter((taskId) => taskId !== id),
        };
      }
      if (parentId && data.task.entities[parentId]) {
        const parent = data.task.entities[parentId]!;
        data.task.entities[parentId] = {
          ...parent,
          subTaskIds: parent.subTaskIds.filter((childId) => !exportedIds.has(childId)),
        };
      }
      stripPlannerAndTodayForTasks(data, new Set([id]));
      for (const tag of Object.values(data.tag.entities)) {
        if (!tag || tag.id === TODAY_TAG.id) continue;
        if (tag.taskIds.includes(id)) {
          data.tag.entities[tag.id] = {
            ...tag,
            taskIds: tag.taskIds.filter((taskId) => taskId !== id),
          };
        }
      }
    }
    data.task.ids = data.task.ids.filter((id) => !!data.task.entities[id]);
    const importedIds = new Set(batch.crossScopeMoves.importedIn.map(({ id }) => id));
    for (const item of batch.crossScopeMoves.importedIn) {
      if (!data.task.entities[item.id]) {
        data.task.entities[item.id] = structuredClone({
          ...item.task,
          subTaskIds: (item.task.subTaskIds ?? []).filter(
            (cid) => importedIds.has(cid) || !!data.task.entities[cid],
          ),
        });
        data.task.ids.push(item.id);
      }
      if (item.task.parentId && data.task.entities[item.task.parentId]) {
        const parent = data.task.entities[item.task.parentId]!;
        if (!parent.subTaskIds.includes(item.id)) {
          data.task.entities[item.task.parentId] = {
            ...parent,
            subTaskIds: [...parent.subTaskIds, item.id],
          };
        }
      } else {
        const project = data.project.entities[item.toProjectId];
        if (
          project &&
          !project.taskIds.includes(item.id) &&
          !project.backlogTaskIds.includes(item.id)
        ) {
          data.project.entities[item.toProjectId] = {
            ...project,
            taskIds: [...project.taskIds, item.id],
          };
        }
      }
      syncTaskTagMembership(data, item.id, item.task.tagIds ?? [], tagDefMap);
      syncPlannerAndTodayForTask(data, item.id, item.task.dueDay);
    }
  }
  if (batch.pluginChanges) {
    const userData = new Map((data.pluginUserData ?? []).map((e) => [e.id, e]));
    for (const id of batch.pluginChanges.userDataDeletes) userData.delete(id);
    for (const entry of batch.pluginChanges.userDataUpserts)
      userData.set(entry.id, structuredClone(entry));
    data.pluginUserData = [...userData.values()];
    const metadata = new Map((data.pluginMetadata ?? []).map((e) => [e.id, e]));
    for (const id of batch.pluginChanges.metadataDeletes) metadata.delete(id);
    for (const entry of batch.pluginChanges.metadataUpserts)
      metadata.set(entry.id, structuredClone(entry));
    data.pluginMetadata = [...metadata.values()];
  }
  for (const change of batch.changes) {
    const entity = data[change.entity].entities[change.id] as EntityFields;
    if (change.after === null) delete entity[change.field];
    else entity[change.field] = structuredClone(change.after);
    if (change.entity === 'task' && change.field === 'tagIds') {
      syncTaskTagMembership(
        data,
        change.id,
        Array.isArray(change.after) ? change.after : [],
        tagDefMap,
      );
    }
    if (
      change.entity === 'task' &&
      (change.field === 'dueDay' || change.field === 'dueWithTime')
    ) {
      syncPlannerAndTodayForTask(data, change.id, data.task.entities[change.id]!.dueDay);
    }
  }
  for (const change of batch.changes) {
    if (change.entity === 'task' && change.field === 'isDone' && change.after === true)
      removeInProgress(data, change.id);
  }
  return projectSnapshotForScope(data, scope.projectIds, pluginIds);
};
