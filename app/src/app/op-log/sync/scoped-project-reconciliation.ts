import { IN_PROGRESS_TAG } from '../../features/tag/tag.const';
import { deepEqual } from '@sp/sync-core';
import { AppStateSnapshot } from '../core/types/backup.types';
import { Operation, VectorClock } from '../core/operation.types';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import { createLWWUpdateOp } from './lww-update-op.util';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import {
  buildScopedTaskStructure,
  isScopedTaskTimestamp,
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
type FieldValue = string | number | boolean | null;
type ScopedValue = FieldValue;
type EntityFields = Record<string, unknown>;

interface ScopedFieldChange {
  entity: ScopedEntity;
  id: string;
  field: string;
  before: FieldValue;
  after: FieldValue;
}

export interface ScopedProjectChangeBatch {
  targetId: string;
  revision: number;
  sequence: number;
  changes: ScopedFieldChange[];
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
const FIELDS = {
  task: {
    isDone: (value: FieldValue): boolean => typeof value === 'boolean',
    doneOn: isScopedTaskTimestamp,
    wontDoOn: isScopedTaskTimestamp,
    remindAt: isScopedTaskTimestamp,
    deadlineRemindAt: isScopedTaskTimestamp,
    title: (value: FieldValue): boolean => typeof value === 'string',
    notes: (value: FieldValue): boolean => value === null || typeof value === 'string',
    timeEstimate: (value: FieldValue): boolean =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0,
  },
  project: { title: (value: FieldValue): boolean => typeof value === 'string' },
  note: {
    content: (value: FieldValue): boolean => typeof value === 'string',
  },
} as const;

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

const fieldValue = (value: unknown): FieldValue => {
  if (value === undefined || value === null) return null;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  throw new Error('Unsupported scoped field value');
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
  const archiveTransition = buildScopedArchiveTransition(
    withDefaultModelSlices(before),
    withDefaultModelSlices(after),
    scope.projectIds,
  );
  if (archiveTransition) {
    normalizeScopedArchiveTransition(base, next, archiveTransition);
    // Compare membership after removing the tasks handled by the archive transition.
    for (const data of [base, next]) {
      const remaining = projectSnapshotForScope(data, scope.projectIds, pluginIds);
      data.project = remaining.project;
      data.tag = remaining.tag;
      data.section = remaining.section;
      data.planner = remaining.planner;
    }
  }
  const pluginChanges = buildScopedPluginChanges(
    withDefaultModelSlices(before),
    withDefaultModelSlices(after),
    pluginIds,
  );
  if (pluginChanges) {
    base.pluginUserData = [];
    next.pluginUserData = [];
    base.pluginMetadata = [];
    next.pluginMetadata = [];
  }
  const beforeFull = withDefaultModelSlices(before);
  const afterFull = withDefaultModelSlices(after);
  const rawMoves = archiveTransition
    ? undefined
    : buildCrossScopeMoves(beforeFull, afterFull, scope.projectIds);
  // Keep multi-task parent/subtask tree crossings on the strict structural guard.
  const crossScopeMoves =
    rawMoves &&
    [
      ...rawMoves.exportedOut.map(({ id }) => id),
      ...rawMoves.importedIn.map(({ id }) => id),
    ].every(
      (id) =>
        !beforeFull.task.entities[id]?.parentId &&
        !beforeFull.task.entities[id]?.subTaskIds?.length &&
        !afterFull.task.entities[id]?.parentId &&
        !afterFull.task.entities[id]?.subTaskIds?.length,
    )
      ? rawMoves
      : undefined;
  const moveNormalizedBefore = crossScopeMoves ? structuredClone(beforeFull) : beforeFull;
  const moveNormalizedAfter = crossScopeMoves ? structuredClone(afterFull) : afterFull;
  if (crossScopeMoves) {
    const exportedIds = new Set(crossScopeMoves.exportedOut.map(({ id }) => id));
    const importedIds = new Set(crossScopeMoves.importedIn.map(({ id }) => id));
    for (const id of exportedIds) {
      delete moveNormalizedBefore.task.entities[id];
      delete base.task.entities[id];
    }
    moveNormalizedBefore.task.ids = moveNormalizedBefore.task.ids.filter(
      (id) => !exportedIds.has(id),
    );
    base.task.ids = base.task.ids.filter((id) => !exportedIds.has(id));
    for (const id of importedIds) {
      delete moveNormalizedAfter.task.entities[id];
      delete next.task.entities[id];
    }
    moveNormalizedAfter.task.ids = moveNormalizedAfter.task.ids.filter(
      (id) => !importedIds.has(id),
    );
    next.task.ids = next.task.ids.filter((id) => !importedIds.has(id));
    for (const state of [moveNormalizedBefore, base]) {
      for (const project of Object.values(state.project.entities)) {
        if (!project) continue;
        state.project.entities[project.id] = {
          ...project,
          taskIds: project.taskIds.filter((id) => !exportedIds.has(id)),
          backlogTaskIds: project.backlogTaskIds.filter((id) => !exportedIds.has(id)),
        };
      }
    }
    for (const state of [moveNormalizedAfter, next]) {
      for (const project of Object.values(state.project.entities)) {
        if (!project) continue;
        state.project.entities[project.id] = {
          ...project,
          taskIds: project.taskIds.filter((id) => !importedIds.has(id)),
          backlogTaskIds: project.backlogTaskIds.filter((id) => !importedIds.has(id)),
        };
      }
    }
    const baseMembership = projectSnapshotForScope(base, scope.projectIds, pluginIds);
    const nextMembership = projectSnapshotForScope(next, scope.projectIds, pluginIds);
    base.tag = baseMembership.tag;
    base.section = baseMembership.section;
    next.tag = nextMembership.tag;
    next.section = nextMembership.section;
  }
  const taskStructure = archiveTransition
    ? undefined
    : buildScopedTaskStructure(
        moveNormalizedBefore,
        moveNormalizedAfter,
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
      !current.tagIds.includes(IN_PROGRESS_TAG.id)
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
  const entities = Object.keys(FIELDS) as ScopedEntity[];
  for (const entity of entities) {
    for (const id of next[entity].ids) {
      const previous = base[entity].entities[id] as EntityFields | undefined;
      const current = next[entity].entities[id] as EntityFields | undefined;
      if (typeof id !== 'string' || !previous || !current)
        throw new Error('Unsupported scoped entity creation');
      for (const field of Object.keys(FIELDS[entity])) {
        if (deepEqual(previous[field], current[field])) continue;
        const beforeValue = fieldValue(previous[field]);
        const afterValue = fieldValue(current[field]);
        if (
          !isValidField(entity, field, beforeValue) ||
          !isValidField(entity, field, afterValue)
        ) {
          throw new Error('Invalid scoped field change');
        }
        if (beforeValue !== afterValue)
          changes.push({ entity, id, field, before: beforeValue, after: afterValue });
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
  // The encrypted checkpoint is JSON on disk. Optional undefined object
  // fields and task adapter insertion order carry no projected user intent.
  for (const data of [base, next]) {
    data.task.isDataLoaded = true;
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
    ...(taskStructure ? { taskStructure } : {}),
    ...(archiveTransition ? { archiveTransition } : {}),
    ...(pluginChanges ? { pluginChanges } : {}),
    ...(crossScopeMoves ? { crossScopeMoves } : {}),
  };
};

export type ScopedConflictResolution = 'USE_LOCAL' | 'USE_REMOTE';

export interface ScopedConflictItem {
  entity: ScopedEntity;
  id: string;
  field: string;
  base: ScopedValue;
  local: ScopedValue;
  remote: ScopedValue;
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
  const pluginPlan = batch.pluginChanges
    ? planScopedPluginOperations(
        batch.pluginChanges,
        pluginIds,
        clientId,
        vectorClock,
        timestamp,
      )
    : { operations: [], vectorClock };
  const archiveOpsPlan = batch.archiveTransition
    ? planScopedArchiveOperations(
        currentSlices,
        scope.projectIds,
        batch.archiveTransition,
        clientId,
        pluginPlan.vectorClock,
        timestamp,
      )
    : { operations: [], vectorClock: pluginPlan.vectorClock };
  const crossMovePlan = batch.crossScopeMoves
    ? planCrossScopeMoveOperations(
        currentSlices,
        scope.projectIds,
        batch.crossScopeMoves,
        clientId,
        archiveOpsPlan.vectorClock,
        timestamp,
      )
    : { operations: [], vectorClock: archiveOpsPlan.vectorClock };
  const structuralPlan = batch.taskStructure
    ? planScopedTaskStructure(
        currentSlices,
        scope.projectIds,
        batch.taskStructure,
        clientId,
        crossMovePlan.vectorClock,
        timestamp,
      )
    : { operations: [], vectorClock: crossMovePlan.vectorClock };
  const lifecycleIds = new Set([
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
  const conflicts: ScopedConflictItem[] = [];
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
    const actual = fieldValue(entity[change.field]);
    const clearProgress =
      change.entity === 'task' &&
      change.field === 'isDone' &&
      change.after === true &&
      projected.task.entities[change.id]!.tagIds.includes(IN_PROGRESS_TAG.id);
    if (actual === change.after && !clearProgress) continue; // Retry after a durable write but before cursor commit.
    if (actual !== change.before && actual !== change.after) {
      if (conflictResolution === 'USE_LOCAL') continue;
      if (conflictResolution !== 'USE_REMOTE') {
        conflicts.push({
          entity: change.entity,
          id: change.id,
          field: change.field,
          base: change.before,
          local: actual,
          remote: change.after,
        });
        continue;
      }
    }
    const patch = patches.get(key) ?? {
      entity: change.entity,
      id: change.id,
      changes: {},
    };
    patch.changes[change.field] = change.after === null ? undefined : change.after;
    if (clearProgress) {
      patch.changes['tagIds'] = projected.task.entities[change.id]!.tagIds.filter(
        (tagId) => tagId !== IN_PROGRESS_TAG.id,
      );
    }
    patches.set(key, patch);
  }
  if (conflicts.length) throw new ScopedConflictError(conflicts);
  let nextClock = structuralPlan.vectorClock;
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
      ...pluginPlan.operations,
      ...archiveOpsPlan.operations,
      ...crossMovePlan.operations,
      ...structuralPlan.operations,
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
): AppStateSnapshot => {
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
  if (batch.archiveTransition) {
    const merged = applyScopedArchiveTransition(
      data,
      scope.projectIds,
      batch.archiveTransition,
    );
    data.archiveYoung = merged.archiveYoung;
    data.archiveOld = merged.archiveOld;
    for (const id of merged.taskIdsRemoved) delete data.task.entities[id];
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
    for (const { id, fromProjectId } of batch.crossScopeMoves.exportedOut) {
      delete data.task.entities[id];
      const project = data.project.entities[fromProjectId];
      if (project) {
        data.project.entities[fromProjectId] = {
          ...project,
          taskIds: project.taskIds.filter((taskId) => taskId !== id),
          backlogTaskIds: project.backlogTaskIds.filter((taskId) => taskId !== id),
        };
      }
    }
    data.task.ids = data.task.ids.filter((id) => !!data.task.entities[id]);
    for (const item of batch.crossScopeMoves.importedIn) {
      if (!data.task.entities[item.id]) {
        data.task.entities[item.id] = structuredClone(item.task);
        data.task.ids.push(item.id);
      }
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
  if (batch.taskStructure) {
    const transition = batch.taskStructure;
    const previous = new Map(transition.before.tasks.map((task) => [task.id, task]));
    for (const task of transition.deleted) delete data.task.entities[task.id];
    data.task.ids = data.task.ids.filter((id) => !!data.task.entities[id]);
    for (const task of transition.created) {
      if (!data.task.entities[task.id]) {
        data.task.entities[task.id] = structuredClone(task);
        data.task.ids.push(task.id);
      }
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
  for (const change of batch.changes) {
    const entity = data[change.entity].entities[change.id] as EntityFields;
    if (change.after === null) delete entity[change.field];
    else entity[change.field] = change.after;
    if (change.entity === 'task' && change.field === 'isDone' && change.after === true)
      removeInProgress(data, change.id);
  }
  return projectSnapshotForScope(data, scope.projectIds, pluginIds);
};
