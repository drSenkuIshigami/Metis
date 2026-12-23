import { deepEqual } from '@sp/sync-core';
import { AppStateSnapshot } from '../core/types/backup.types';
import { Operation, VectorClock } from '../core/operation.types';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import { createLWWUpdateOp } from './lww-update-op.util';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { withDefaultModelSlices } from '../model/model-config';
import {
  buildScopedTaskStructure,
  normalizeScopedTaskStructure,
  planScopedTaskStructure,
  ScopedTaskStructureChange,
} from './scoped-task-structure';

export interface ProjectSyncScope {
  targetId: string;
  revision: number;
  projectIds: readonly string[];
}

type ScopedEntity = 'task' | 'project' | 'note';
type FieldValue = string | number | null;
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
  if (typeof value === 'string' || typeof value === 'number') return value;
  throw new Error('Unsupported scoped field value');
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
  const base = projectSnapshotForScope(before, scope.projectIds);
  const next = projectSnapshotForScope(after, scope.projectIds);
  const taskStructure = buildScopedTaskStructure(
    withDefaultModelSlices(before),
    withDefaultModelSlices(after),
    scope.projectIds,
  );
  if (taskStructure) normalizeScopedTaskStructure(base, next, taskStructure);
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
  };
};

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
  const projected = projectSnapshotForScope(current, scope.projectIds);
  const structuralPlan = batch.taskStructure
    ? planScopedTaskStructure(
        withDefaultModelSlices(current),
        scope.projectIds,
        batch.taskStructure,
        clientId,
        vectorClock,
        timestamp,
      )
    : { operations: [], vectorClock };
  const lifecycleIds = new Set([
    ...(batch.taskStructure?.deleted.map(({ id }) => id) ?? []),
    ...(batch.taskStructure?.created.map(({ id }) => id) ?? []),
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
    const actual = fieldValue(entity[change.field]);
    if (actual === change.after) continue; // Retry after a durable write but before cursor commit.
    if (actual !== change.before) throw new Error('Concurrent scoped field conflict');
    const patch = patches.get(key) ?? {
      entity: change.entity,
      id: change.id,
      changes: {},
    };
    patch.changes[change.field] = change.after === null ? undefined : change.after;
    patches.set(key, patch);
  }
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
    operations: [...structuralPlan.operations, ...operations],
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
  const data = projectSnapshotForScope(baseline, scope.projectIds);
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
  }
  return projectSnapshotForScope(data, scope.projectIds);
};
