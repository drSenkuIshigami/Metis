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
  parentId?: string;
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

const taskLabel = (
  task: { id: string; title?: string } | undefined,
  id: string,
): string => {
  const title = task?.title?.trim();
  return title ? `"${title}" (${id})` : id;
};

const topoSortByParent = (items: readonly CrossScopeImport[]): CrossScopeImport[] => {
  const byId = new Map(items.map((item) => [item.id, item]));
  const depth = (item: CrossScopeImport): number => {
    let d = 0;
    let cursor = item.task.parentId;
    const seen = new Set<string>([item.id]);
    while (cursor && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      d++;
      cursor = byId.get(cursor)!.task.parentId;
    }
    if (cursor && seen.has(cursor)) throw new Error('Cyclic cross-scope task tree');
    return d;
  };
  return [...items].sort((a, b) => {
    const diff = depth(a) - depth(b);
    return diff !== 0 ? diff : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
};

/** Classify tasks and complete parent/subtask trees that crossed the authorized
 * project boundary between before and after snapshots. Moving a tree out of scope
 * revokes it from the target projection without emitting a source deletion. */
export const buildCrossScopeMoves = (
  before: AppDataComplete,
  after: AppDataComplete,
  projectIds: readonly string[],
): ScopedCrossScopeMoves | undefined => {
  const selected = new Set(projectIds);
  const exportedOut: CrossScopeExport[] = [];
  const importedIn: CrossScopeImport[] = [];
  const exportedIds = new Set<string>();
  const importedIds = new Set<string>();

  for (const [id, prev] of Object.entries(before.task.entities)) {
    if (!prev || !selected.has(prev.projectId)) continue;
    const next = after.task.entities[id];
    if (next && !selected.has(next.projectId)) {
      exportedIds.add(id);
      exportedOut.push({
        id,
        fromProjectId: prev.projectId,
        revokedFromScope: true,
        ...(prev.parentId &&
        selected.has(before.task.entities[prev.parentId]?.projectId ?? '')
          ? { parentId: prev.parentId }
          : {}),
      });
    }
  }

  for (const [id, next] of Object.entries(after.task.entities)) {
    if (!next || !selected.has(next.projectId)) continue;
    const prev = before.task.entities[id];
    if (prev && !selected.has(prev.projectId)) {
      if (next.issueProviderId || next.issueId || next.issueType || next.reminderId) {
        const reasons = [
          next.issueProviderId || next.issueId || next.issueType
            ? 'external issue metadata'
            : '',
          next.reminderId ? 'legacy reminder' : '',
        ]
          .filter(Boolean)
          .join(' and ');
        throw new Error(
          `Cross-scope import with ${reasons} is unsupported for task ${taskLabel(next, id)}`,
        );
      }
      importedIds.add(id);
    }
  }

  // Verify no parent/child split remains across the boundary after tree classification.
  for (const id of exportedIds) {
    const prev = before.task.entities[id]!;
    const next = after.task.entities[id]!;
    if (
      prev.parentId &&
      selected.has(before.task.entities[prev.parentId]?.projectId ?? '') &&
      !exportedIds.has(prev.parentId)
    ) {
      const parentAfter = after.task.entities[prev.parentId];
      if (parentAfter && selected.has(parentAfter.projectId)) {
        // Detaching a subtask to an excluded project is valid only if parentAfter dropped it.
        if (parentAfter.subTaskIds.includes(id)) {
          throw new Error(
            `Cross-scope move left subtask ${taskLabel(next, id)} attached to in-scope parent ${taskLabel(parentAfter, prev.parentId)}`,
          );
        }
      }
    }
    for (const childId of prev.subTaskIds ?? []) {
      const childAfter = after.task.entities[childId];
      if (childAfter && selected.has(childAfter.projectId) && !exportedIds.has(childId)) {
        throw new Error(
          `Cross-scope move cannot split parent ${taskLabel(next, id)} from in-scope subtask ${taskLabel(childAfter, childId)}`,
        );
      }
    }
  }

  for (const id of importedIds) {
    const next = after.task.entities[id]!;
    if (next.parentId && !importedIds.has(next.parentId)) {
      const parentAfter = after.task.entities[next.parentId];
      if (parentAfter && !selected.has(parentAfter.projectId)) {
        throw new Error(
          `Cross-scope import cannot split subtask ${taskLabel(next, id)} from excluded parent ${taskLabel(parentAfter, next.parentId)}`,
        );
      }
    }
    const keptSubTaskIds = (next.subTaskIds ?? []).filter(
      (childId) =>
        importedIds.has(childId) ||
        selected.has(after.task.entities[childId]?.projectId ?? ''),
    );
    const parentId =
      next.parentId &&
      (importedIds.has(next.parentId) ||
        selected.has(after.task.entities[next.parentId]?.projectId ?? ''))
        ? next.parentId
        : undefined;
    importedIn.push({
      id,
      toProjectId: next.projectId,
      task: structuredClone({
        ...next,
        ...(parentId ? { parentId } : { parentId: undefined }),
        subTaskIds: keptSubTaskIds,
      }),
    });
  }

  if (!exportedOut.length && !importedIn.length) return undefined;
  exportedOut.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { exportedOut, importedIn: topoSortByParent(importedIn) };
};

export const validateCrossScopeMoves = (
  moves: ScopedCrossScopeMoves,
  projectIds: readonly string[],
): void => {
  const selected = new Set(projectIds);
  const seen = new Set<string>();
  const importedIds = new Set(moves.importedIn.map(({ id }) => id));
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
    if (item.task.parentId && !safeId(item.task.parentId)) {
      throw new Error(
        `Invalid parent reference in cross-scope import for ${taskLabel(item.task, item.id)}`,
      );
    }
    if (seen.has(item.id)) throw new Error('Duplicate task in cross-scope moves');
    seen.add(item.id);
    if (
      item.task.parentId === item.id ||
      item.task.subTaskIds.some((id) => !importedIds.has(id))
    ) {
      throw new Error('Invalid cross-scope task tree');
    }
  }
};

/** Emit target-side operations for tasks or complete parent/subtask trees entering
 * or leaving the target's scope. Outbound revocations remove only the target's local
 * copy — callers never emit a source deletion for a cross-scope move. */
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
  const exportedIds = new Set(moves.exportedOut.map(({ id }) => id));
  for (const item of moves.exportedOut) {
    const existing = current.task.entities[item.id];
    if (!existing) continue;
    if (
      existing.projectId !== item.fromProjectId ||
      existing.subTaskIds.some((id) => !exportedIds.has(id))
    ) {
      throw new Error(
        'Cross-scope export would remove an unauthorized task or an incomplete tree',
      );
    }
  }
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
  const orderedImports = topoSortByParent(moves.importedIn);
  const importedIds = new Set(orderedImports.map(({ id }) => id));
  for (const item of orderedImports) {
    const existing = current.task.entities[item.id];
    if (existing) {
      if (existing.projectId === item.toProjectId) continue;
      throw new Error(
        `Cross-scope import collides with an existing task ${taskLabel(existing, item.id)}`,
      );
    }
    const parentId = item.task.parentId;
    if (
      parentId &&
      !importedIds.has(parentId) &&
      current.task.entities[parentId]?.projectId !== item.toProjectId
    ) {
      throw new Error(
        `Cross-scope import parent ${parentId} is missing for subtask ${taskLabel(item.task, item.id)}`,
      );
    }
    clock = incrementVectorClock(clock, clientId);
    if (parentId) {
      operations.push({
        id: uuidv7(),
        actionType: ActionType.TASK_ADD_SUB,
        opType: OpType.Create,
        entityType: 'TASK',
        entityId: item.id,
        payload: {
          task: structuredClone({ ...item.task, subTaskIds: [] }),
          parentId,
          isIgnoreShortSyntax: true,
        },
        clientId,
        vectorClock: clock,
        timestamp,
        schemaVersion: CURRENT_SCHEMA_VERSION,
      });
    } else {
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
  }
  return { operations, vectorClock: clock };
};
