import { Task } from '../../features/tasks/task.model';
import { AppDataComplete } from '../model/model-config';
import { isValidEntityId } from '../validation/is-valid-entity-id';
import { ActionType, Operation, OpType, VectorClock } from '../core/operation.types';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';
import { WorkContextType } from '../../features/work-context/work-context.model';

export interface CrossScopeExport {
  id: string;
  fromProjectId: string;
  /** Destination project is omitted from payloads to avoid leaking excluded IDs. */
  revokedFromScope: true;
}

export interface CrossScopeImport {
  id: string;
  toProjectId: string;
  task: Task;
}

export interface ScopedCrossScopeMoves {
  exportedOut: CrossScopeExport[];
  importedIn: CrossScopeImport[];
}

const safeId = (id: unknown): id is string =>
  isValidEntityId(id) && !Object.hasOwn(Object.prototype, id);

/** Classify tasks that crossed the authorized project boundary between before and
 * after snapshots. Moving a task out of scope revokes it from the target projection
 * without emitting a destructive source deletion. */
export const buildCrossScopeMoves = (
  before: AppDataComplete,
  after: AppDataComplete,
  projectIds: readonly string[],
): ScopedCrossScopeMoves | undefined => {
  const selected = new Set(projectIds);
  const exportedOut: CrossScopeExport[] = [];
  const importedIn: CrossScopeImport[] = [];

  for (const [id, prev] of Object.entries(before.task.entities)) {
    if (!prev || !selected.has(prev.projectId)) continue;
    const next = after.task.entities[id];
    if (next && !selected.has(next.projectId)) {
      exportedOut.push({
        id,
        fromProjectId: prev.projectId,
        revokedFromScope: true,
      });
    }
  }

  for (const [id, next] of Object.entries(after.task.entities)) {
    if (!next || !selected.has(next.projectId)) continue;
    const prev = before.task.entities[id];
    if (prev && !selected.has(prev.projectId)) {
      if (next.issueProviderId || next.issueId || next.issueType || next.reminderId) {
        throw new Error(
          'Cross-scope import with external issue or reminder data is unsupported',
        );
      }
      importedIn.push({
        id,
        toProjectId: next.projectId,
        task: structuredClone({ ...next, parentId: undefined, subTaskIds: [] }),
      });
    }
  }

  if (!exportedOut.length && !importedIn.length) return undefined;
  exportedOut.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  importedIn.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { exportedOut, importedIn };
};

export const validateCrossScopeMoves = (
  moves: ScopedCrossScopeMoves,
  projectIds: readonly string[],
): void => {
  const selected = new Set(projectIds);
  const seen = new Set<string>();
  for (const item of moves.exportedOut) {
    if (
      !safeId(item.id) ||
      !safeId(item.fromProjectId) ||
      !selected.has(item.fromProjectId) ||
      item.revokedFromScope !== true
    ) {
      throw new Error('Invalid cross-scope export descriptor');
    }
    if (seen.has(item.id)) throw new Error('Duplicate task in cross-scope moves');
    seen.add(item.id);
  }
  for (const item of moves.importedIn) {
    if (
      !safeId(item.id) ||
      !safeId(item.toProjectId) ||
      !selected.has(item.toProjectId) ||
      !item.task ||
      item.task.id !== item.id ||
      item.task.projectId !== item.toProjectId
    ) {
      throw new Error('Invalid cross-scope import descriptor');
    }
    if (seen.has(item.id)) throw new Error('Duplicate task in cross-scope moves');
    seen.add(item.id);
  }
};

/** Emit target-side operations for tasks entering or leaving the target's scope.
 * Outbound revocations remove only the target's local copy — callers never emit a
 * source deletion for a cross-scope move. */
export const planCrossScopeMoveOperations = (
  current: Pick<AppDataComplete, 'task'>,
  projectIds: readonly string[],
  moves: ScopedCrossScopeMoves,
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
): { operations: Operation[]; vectorClock: VectorClock } => {
  validateCrossScopeMoves(moves, projectIds);
  const operations: Operation[] = [];
  let clock = vectorClock;
  const revokeIds = moves.exportedOut
    .map(({ id }) => id)
    .filter((id) => !!current.task.entities[id]);
  if (revokeIds.length) {
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType: ActionType.TASK_SHARED_DELETE_MULTIPLE,
      opType: OpType.Delete,
      entityType: 'TASK',
      entityIds: revokeIds,
      payload: { taskIds: revokeIds },
      clientId,
      vectorClock: clock,
      timestamp,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  }
  for (const item of moves.importedIn) {
    const existing = current.task.entities[item.id];
    if (existing) {
      if (existing.projectId === item.toProjectId) continue;
      throw new Error('Cross-scope import collides with an existing task');
    }
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType: ActionType.TASK_SHARED_ADD,
      opType: OpType.Create,
      entityType: 'TASK',
      entityId: item.id,
      payload: {
        task: structuredClone({ ...item.task, parentId: undefined, subTaskIds: [] }),
        workContextId: item.toProjectId,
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
