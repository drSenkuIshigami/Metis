import { DEFAULT_TASK, Task } from '../../features/tasks/task.model';
import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import {
  createScopedProjectChangeBatch,
  planScopedProjectReconciliation,
  rebaseScopedProjection,
} from './scoped-project-reconciliation';
import {
  buildCrossScopeMoves,
  planCrossScopeMoveOperations,
  validateCrossScopeMoves,
} from './scoped-cross-scope-moves';

describe('Scoped cross-scope moves', () => {
  const task = (id: string, projectId: string): Task => ({
    ...DEFAULT_TASK,
    id,
    title: id,
    projectId,
    created: 1,
  });

  const state = (items: Task[]): AppDataComplete => {
    const data = withDefaultModelSlices({});
    return {
      ...data,
      task: {
        ...data.task,
        ids: items.map((t) => t.id),
        entities: Object.fromEntries(items.map((t) => [t.id, t])),
      },
    };
  };

  it('records outbound moves without exposing excluded project IDs', () => {
    const before = state([task('t1', 'work'), task('t2', 'personal')]);
    const after = state([task('t1', 'personal'), task('t2', 'work')]);
    const moves = buildCrossScopeMoves(before, after, ['work'])!;
    expect(moves.exportedOut).toEqual([
      { id: 't1', fromProjectId: 'work', revokedFromScope: true },
    ]);
    expect(JSON.stringify(moves.exportedOut)).not.toContain('personal');
    expect(moves.importedIn.map((item) => [item.id, item.toProjectId])).toEqual([
      ['t2', 'work'],
    ]);
    expect(() => validateCrossScopeMoves(moves, ['work'])).not.toThrow();
  });

  it('rejects malformed or out-of-scope move descriptors', () => {
    expect(() =>
      validateCrossScopeMoves(
        {
          exportedOut: [{ id: 't1', fromProjectId: 'personal', revokedFromScope: true }],
          importedIn: [],
        },
        ['work'],
      ),
    ).toThrowError(/Invalid cross-scope export/);
  });
  it('never revokes a local task outside the selection or an incomplete tree', () => {
    const moves = buildCrossScopeMoves(
      state([task('root', 'work')]),
      state([task('root', 'personal')]),
      ['work'],
    )!;
    const excluded = state([task('root', 'personal')]);
    const parent = state([
      { ...task('root', 'work'), subTaskIds: ['child'] },
      task('child', 'work'),
    ]);
    for (const receiver of [excluded, parent]) {
      expect(() =>
        planCrossScopeMoveOperations(receiver, ['work'], moves, 'client', {}, 1),
      ).toThrowError(/unauthorized task or an incomplete tree/);
    }
  });

  it('emits target-side revoke and import operations for cross-scope moves', () => {
    const before = state([task('t1', 'work'), task('t2', 'personal')]);
    const after = state([task('t1', 'personal'), task('t2', 'work')]);
    const moves = buildCrossScopeMoves(before, after, ['work'])!;
    const receiver = state([task('t1', 'work')]);
    const plan = planCrossScopeMoveOperations(
      receiver,
      ['work'],
      moves,
      'client1',
      {},
      1,
    );
    expect(() =>
      planCrossScopeMoveOperations(before, ['work'], moves, 'client1', {}, 1),
    ).toThrowError(/collides with an existing task/);
    expect(plan.operations.length).toBe(2);
    expect(plan.operations[0].entityIds).toEqual(['t1']);
    expect(plan.operations[1].entityId).toBe('t2');
  });

  it('wires flat cross-scope moves through batch creation, planning and rebase', () => {
    const scope = { targetId: 't1', revision: 1, projectIds: ['work'] };
    const cursor = { targetId: 't1', revision: 1, sequence: 0 };
    const base = withDefaultModelSlices({});
    const before: AppDataComplete = {
      ...base,
      project: {
        ids: ['work', 'personal'],
        entities: {
          work: { ...DEFAULT_PROJECT, id: 'work', title: 'Work', taskIds: ['t1'] },
          personal: {
            ...DEFAULT_PROJECT,
            id: 'personal',
            title: 'Personal',
            taskIds: ['t2'],
          },
        },
      },
      task: {
        ...base.task,
        ids: ['t1', 't2'],
        entities: { t1: task('t1', 'work'), t2: task('t2', 'personal') },
      },
    };
    const after: AppDataComplete = {
      ...structuredClone(before),
      project: {
        ids: ['work', 'personal'],
        entities: {
          work: { ...DEFAULT_PROJECT, id: 'work', title: 'Work', taskIds: ['t2'] },
          personal: {
            ...DEFAULT_PROJECT,
            id: 'personal',
            title: 'Personal',
            taskIds: ['t1'],
          },
        },
      },
      task: {
        ...base.task,
        ids: ['t1', 't2'],
        entities: { t1: task('t1', 'personal'), t2: task('t2', 'work') },
      },
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.crossScopeMoves?.exportedOut.map(({ id }) => id)).toEqual(['t1']);
    expect(batch.crossScopeMoves?.importedIn.map(({ id }) => id)).toEqual(['t2']);
    expect(JSON.stringify(batch)).not.toContain('personal');
    const receiver = withDefaultModelSlices(
      projectSnapshotForScope(before, scope.projectIds),
    );
    const planned = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      receiver,
      'client1',
      {},
      1,
    );
    expect(planned.operations.length).toBeGreaterThanOrEqual(2);
    const rebased = rebaseScopedProjection(scope, receiver, batch) as AppDataComplete;
    expect(rebased.task.entities['t1']).toBeUndefined();
    expect(rebased.task.entities['t2']?.projectId).toBe('work');
    expect(rebased.project.entities['work']?.taskIds).toEqual(['t2']);
  });

  it('moves a parent and subtask tree across scope in topological order and rejects split moves', () => {
    const parent: Task = {
      ...task('parent', 'personal'),
      title: 'Big Feature',
      subTaskIds: ['child'],
    };
    const child: Task = {
      ...task('child', 'personal'),
      title: 'Write API',
      parentId: 'parent',
    };
    const before = state([parent, child]);
    const after = state([
      { ...parent, projectId: 'work' },
      { ...child, projectId: 'work' },
    ]);
    const moves = buildCrossScopeMoves(before, after, ['work'])!;
    expect(moves.importedIn.map((item) => item.id)).toEqual(['parent', 'child']);
    const plan = planCrossScopeMoveOperations(
      state([]),
      ['work'],
      moves,
      'client1',
      {},
      1,
    );
    expect(plan.operations.map((op) => op.entityId)).toEqual(['parent', 'child']);
    expect(plan.operations[0].actionType).toBe('[Task Shared] addTask');
    expect(plan.operations[1].actionType).toBe('[Task] Add SubTask');

    const split = state([parent, { ...child, projectId: 'work' }]);
    expect(() => buildCrossScopeMoves(before, split, ['work'])).toThrowError(
      /Write API|Big Feature/,
    );
  });
});
