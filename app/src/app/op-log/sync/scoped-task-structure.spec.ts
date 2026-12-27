import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { DEFAULT_TASK, Task } from '../../features/tasks/task.model';
import { PROJECT_FEATURE_NAME } from '../../features/project/store/project.reducer';
import { TASK_FEATURE_NAME, taskReducer } from '../../features/tasks/store/task.reducer';
import { TAG_FEATURE_NAME } from '../../features/tag/store/tag.reducer';
import { DEFAULT_TAG } from '../../features/tag/tag.const';
import { SECTION_FEATURE_NAME } from '../../features/section/store/section.reducer';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { convertOpToAction } from '../apply/operation-converter.util';
import { RootState } from '../../root-store/root-state';
import { taskSharedCrudMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer';
import { sectionSharedMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/section-shared.reducer';
import { lwwUpdateMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/lww-update.meta-reducer';
import {
  createScopedProjectChangeBatch,
  planScopedProjectReconciliation,
  rebaseScopedProjection,
  ProjectSyncScope,
  ScopedProjectChangeBatch,
  ScopedConflictError,
  ScopedProjectCursor,
} from './scoped-project-reconciliation';

describe('Scoped structural task reconciliation', () => {
  const scope: ProjectSyncScope = {
    targetId: 'a'.repeat(32),
    revision: 1,
    projectIds: ['work', 'office'],
  };
  const cursor: ScopedProjectCursor = {
    targetId: scope.targetId,
    revision: 1,
    sequence: 0,
  };
  const makeTask = (
    id: string,
    projectId: string,
    parentId?: string,
    subTaskIds: string[] = [],
  ): Task => ({
    ...DEFAULT_TASK,
    id,
    projectId,
    title: id,
    created: 1,
    ...(parentId ? { parentId } : {}),
    subTaskIds,
  });
  const snapshot = (): AppDataComplete => {
    const defaults = withDefaultModelSlices({});
    return {
      ...defaults,
      project: {
        ids: ['work', 'office', 'personal'],
        entities: {
          work: {
            ...DEFAULT_PROJECT,
            id: 'work',
            title: 'Work',
            taskIds: ['root'],
            isEnableBacklog: true,
          },
          office: {
            ...DEFAULT_PROJECT,
            id: 'office',
            title: 'Office',
            taskIds: ['other'],
          },
          personal: {
            ...DEFAULT_PROJECT,
            id: 'personal',
            title: 'Personal',
            taskIds: ['privateTask'],
          },
        },
      },
      task: {
        ...defaults.task,
        ids: ['root', 'child', 'other', 'privateTask'],
        entities: {
          root: makeTask('root', 'work', undefined, ['child']),
          child: makeTask('child', 'work', 'root'),
          other: makeTask('other', 'office'),
          privateTask: makeTask('privateTask', 'personal'),
        },
      },
    };
  };
  const put = (data: AppDataComplete, task: Task): void => {
    data.task.entities[task.id] = task;
    if (!data.task.ids.includes(task.id)) data.task.ids.push(task.id);
  };
  const plan = (
    batch: ScopedProjectChangeBatch,
    current: AppDataComplete,
  ): ReturnType<typeof planScopedProjectReconciliation> =>
    planScopedProjectReconciliation(scope, cursor, batch, current, 'receiver', {}, 1);
  const apply = (
    batch: ScopedProjectChangeBatch,
    current: AppDataComplete,
  ): AppDataComplete => {
    const serializedBatch = JSON.parse(JSON.stringify(batch)) as ScopedProjectChangeBatch;
    const operations = plan(serializedBatch, current).operations;
    const root = {
      ...current,
      [TASK_FEATURE_NAME]: current.task,
      [PROJECT_FEATURE_NAME]: current.project,
      [TAG_FEATURE_NAME]: current.tag,
      [SECTION_FEATURE_NAME]: current.section,
    } as unknown as RootState;
    const replay = sectionSharedMetaReducer(
      taskSharedCrudMetaReducer(
        lwwUpdateMetaReducer((state: RootState, action) => ({
          ...state,
          [TASK_FEATURE_NAME]: taskReducer(state[TASK_FEATURE_NAME], action),
        })),
      ),
    );
    const applied = operations.reduce(
      (state, op) => replay(state, convertOpToAction(op)) as RootState,
      root,
    );
    return {
      ...current,
      task: applied[TASK_FEATURE_NAME],
      project: applied[PROJECT_FEATURE_NAME],
      tag: applied[TAG_FEATURE_NAME],
      section: applied[SECTION_FEATURE_NAME],
    };
  };

  it('creates nested tasks in dependency order, preserves excluded data, and recognizes replay', () => {
    const before = snapshot();
    const after = snapshot();
    put(after, makeTask('newRoot', 'work', undefined, ['newChild']));
    put(after, makeTask('newChild', 'work', 'newRoot', ['newLeaf']));
    put(after, { ...makeTask('newLeaf', 'work', 'newChild'), isDone: true, doneOn: 123 });
    after.project.entities['work'] = {
      ...after.project.entities['work']!,
      backlogTaskIds: ['newRoot'],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.taskStructure?.created.length).toBe(3);
    expect(JSON.stringify(batch)).not.toContain('privateTask');
    const applied = apply(batch, snapshot());
    expect(applied.task.entities['newRoot']?.subTaskIds).toEqual(['newChild']);
    expect(applied.task.entities['newChild']?.parentId).toBe('newRoot');
    expect(applied.task.entities['newChild']?.subTaskIds).toEqual(['newLeaf']);
    expect(applied.task.entities['newLeaf']?.parentId).toBe('newChild');
    expect(applied.task.entities['newLeaf']?.isDone).toBeTrue();
    expect(applied.task.entities['newLeaf']?.doneOn).toBe(123);
    expect(applied.project.entities['work']?.backlogTaskIds).toEqual(['newRoot']);
    expect(applied.task.entities['privateTask']).toEqual(
      before.task.entities['privateTask'],
    );
    expect(plan(batch, applied).operations).toEqual([]);
  });

  it('deletes a complete subtree and rejects a concurrently edited descendant', () => {
    const before = snapshot();
    const after = snapshot();
    after.task.ids = after.task.ids.filter((id) => id !== 'root' && id !== 'child');
    delete after.task.entities['root'];
    delete after.task.entities['child'];
    after.project.entities['work'] = { ...after.project.entities['work']!, taskIds: [] };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    const concurrent = snapshot();
    put(concurrent, { ...concurrent.task.entities['child']!, title: 'Concurrent edit' });
    expect(() => plan(batch, concurrent)).toThrowError(ScopedConflictError);
    const remote = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      concurrent,
      'receiver',
      {},
      1,
      'USE_REMOTE',
    );
    expect(remote.operations.some((op) => op.entityIds?.includes('child'))).toBeTrue();
    const applied = apply(batch, snapshot());
    expect(applied.task.entities['root']).toBeUndefined();
    expect(applied.task.entities['child']).toBeUndefined();
    expect(applied.project.entities['work']?.taskIds).toEqual([]);
    expect(applied.task.entities['privateTask']).toEqual(
      before.task.entities['privateTask'],
    );
    expect(plan(batch, applied).operations).toEqual([]);
  });

  it('removes a deleted task from a shared tag while keeping the excluded member', () => {
    const before = snapshot();
    before.tag = {
      ids: ['shared'],
      entities: {
        shared: {
          ...DEFAULT_TAG,
          id: 'shared',
          title: 'Shared',
          taskIds: ['root', 'privateTask'],
        },
      },
    };
    put(before, { ...before.task.entities['root']!, tagIds: ['shared'] });
    put(before, { ...before.task.entities['privateTask']!, tagIds: ['shared'] });
    const after = structuredClone(before);
    after.task.ids = after.task.ids.filter((id) => id !== 'root' && id !== 'child');
    delete after.task.entities['root'];
    delete after.task.entities['child'];
    after.project.entities['work'] = { ...after.project.entities['work']!, taskIds: [] };
    after.tag.entities['shared'] = {
      ...after.tag.entities['shared']!,
      taskIds: ['privateTask'],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(JSON.stringify(batch)).not.toContain('privateTask');
    const applied = apply(batch, before);
    expect(applied.tag.entities['shared']?.taskIds).toEqual(['privateTask']);
    expect(applied.task.entities['privateTask']).toEqual(
      before.task.entities['privateTask'],
    );
  });

  it('moves a whole tree between authorized projects and restores project ordering', () => {
    const before = snapshot();
    const after = snapshot();
    put(after, { ...after.task.entities['root']!, projectId: 'office' });
    put(after, { ...after.task.entities['child']!, projectId: 'office' });
    after.project.entities['work'] = { ...after.project.entities['work']!, taskIds: [] };
    after.project.entities['office'] = {
      ...after.project.entities['office']!,
      taskIds: ['root', 'other'],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    const applied = apply(batch, snapshot());
    expect(applied.task.entities['root']?.projectId).toBe('office');
    expect(applied.task.entities['child']?.projectId).toBe('office');
    expect(applied.project.entities['work']?.taskIds).toEqual([]);
    expect(applied.project.entities['office']?.taskIds).toEqual(['root', 'other']);
    expect(applied.project.entities['personal']).toEqual(
      before.project.entities['personal'],
    );
    expect(plan(batch, applied).operations).toEqual([]);
    const checkpoint = JSON.parse(
      JSON.stringify(rebaseScopedProjection(scope, before, batch)),
    ) as AppDataComplete;
    const echo = createScopedProjectChangeBatch(scope, cursor, checkpoint, applied);
    expect(echo.taskStructure).toBeUndefined();
    expect(echo.changes).toEqual([]);
  });

  it('reparents a subtask into a different selected project without moving its old parent', () => {
    const before = snapshot();
    const after = snapshot();
    put(after, { ...after.task.entities['root']!, subTaskIds: [] });
    put(after, { ...after.task.entities['other']!, subTaskIds: ['child'] });
    put(after, {
      ...after.task.entities['child']!,
      projectId: 'office',
      parentId: 'other',
    });
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    const applied = apply(batch, snapshot());
    expect(applied.task.entities['root']?.subTaskIds).toEqual([]);
    expect(applied.task.entities['root']?.projectId).toBe('work');
    expect(applied.task.entities['child']?.parentId).toBe('other');
    expect(applied.task.entities['child']?.projectId).toBe('office');
    expect(applied.task.entities['other']?.subTaskIds).toEqual(['child']);
  });

  it('preserves an independent concurrent structural edit in another selected project', () => {
    const before = snapshot();
    const after = snapshot();
    put(after, makeTask('newWork', 'work'));
    after.project.entities['work'] = {
      ...after.project.entities['work']!,
      taskIds: ['root', 'newWork'],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    const concurrent = snapshot();
    put(concurrent, makeTask('newOffice', 'office'));
    concurrent.project.entities['office'] = {
      ...concurrent.project.entities['office']!,
      taskIds: ['other', 'newOffice'],
    };
    const applied = apply(batch, concurrent);
    expect(applied.project.entities['work']?.taskIds).toEqual(['root', 'newWork']);
    expect(applied.project.entities['office']?.taskIds).toEqual(['other', 'newOffice']);
    expect(applied.task.entities['newOffice']).toEqual(
      concurrent.task.entities['newOffice'],
    );
    expect(plan(batch, applied).operations).toEqual([]);
    const rebased = rebaseScopedProjection(scope, concurrent, batch) as AppDataComplete;
    expect(rebased.project.entities['work']?.taskIds).toEqual(['root', 'newWork']);
    expect(rebased.project.entities['office']?.taskIds).toEqual(['other', 'newOffice']);
    expect(rebased.task.entities['privateTask']).toBeUndefined();
  });

  it('exports a complete tree and rejects identity collisions, cyclic graphs and concurrent structure changes', () => {
    const before = snapshot();
    const crossed = snapshot();
    put(crossed, { ...crossed.task.entities['root']!, projectId: 'personal' });
    put(crossed, { ...crossed.task.entities['child']!, projectId: 'personal' });
    crossed.project.entities['work'] = {
      ...crossed.project.entities['work']!,
      taskIds: [],
    };
    crossed.project.entities['personal'] = {
      ...crossed.project.entities['personal']!,
      taskIds: ['privateTask', 'root'],
    };
    const moved = createScopedProjectChangeBatch(scope, cursor, before, crossed);
    expect(moved.crossScopeMoves?.exportedOut.map(({ id }) => id).sort()).toEqual([
      'child',
      'root',
    ]);
    expect(JSON.stringify(moved)).not.toContain('personal');
    expect(apply(moved, snapshot()).task.entities['root']).toBeUndefined();
    const cyclic = snapshot();
    put(cyclic, { ...cyclic.task.entities['root']!, parentId: 'child' });
    put(cyclic, { ...cyclic.task.entities['child']!, subTaskIds: ['root'] });
    cyclic.project.entities['work'] = {
      ...cyclic.project.entities['work']!,
      taskIds: [],
    };
    expect(() =>
      createScopedProjectChangeBatch(scope, cursor, before, cyclic),
    ).toThrowError(/cyclic/);
    const after = snapshot();
    put(after, makeTask('newRoot', 'work'));
    after.project.entities['work'] = {
      ...after.project.entities['work']!,
      taskIds: ['root', 'newRoot'],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    const collision = snapshot();
    put(collision, makeTask('newRoot', 'personal'));
    collision.project.entities['personal'] = {
      ...collision.project.entities['personal']!,
      taskIds: ['privateTask', 'newRoot'],
    };
    expect(() => plan(batch, collision)).toThrowError(/identity already exists/);
    const concurrent = snapshot();
    put(concurrent, makeTask('concurrent', 'work'));
    concurrent.project.entities['work'] = {
      ...concurrent.project.entities['work']!,
      taskIds: ['root', 'concurrent'],
    };
    expect(() => plan(batch, concurrent)).toThrowError(ScopedConflictError);
  });

  it('reparents a tracked subtask with rolled-up parent time updates and no echo', () => {
    const before = snapshot();
    put(before, {
      ...before.task.entities['child']!,
      timeSpent: 3600000,
      timeEstimate: 7200000,
      timeSpentOnDay: { ['2026-12-25']: 3600000 },
    });
    put(before, {
      ...before.task.entities['root']!,
      timeSpent: 3600000,
      timeEstimate: 3600000,
      timeSpentOnDay: { ['2026-12-25']: 3600000 },
    });
    const after = structuredClone(before);
    put(after, {
      ...after.task.entities['root']!,
      subTaskIds: [],
      timeSpent: 0,
      timeEstimate: 0,
      timeSpentOnDay: {},
    });
    put(after, {
      ...after.task.entities['other']!,
      subTaskIds: ['child'],
      timeSpent: 3600000,
      timeEstimate: 3600000,
      timeSpentOnDay: { ['2026-12-25']: 3600000 },
    });
    put(after, {
      ...after.task.entities['child']!,
      projectId: 'office',
      parentId: 'other',
    });
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.taskStructure?.parentTimeUpdates).toBeDefined();
    const applied = apply(batch, before);
    expect(applied.task.entities['root']?.timeSpent).toBe(0);
    expect(applied.task.entities['other']?.timeSpent).toBe(3600000);
    expect(applied.task.entities['other']?.timeEstimate).toBe(3600000);
    const rebased = rebaseScopedProjection(scope, before, batch) as AppDataComplete;
    const echo = createScopedProjectChangeBatch(scope, cursor, rebased, applied);
    expect(echo.changes).toEqual([]);
    expect(echo.taskStructure).toBeUndefined();
  });

  it('rejects reparenting when parent time disagrees with child rollup or deletes tracked child', () => {
    const before = snapshot();
    put(before, {
      ...before.task.entities['child']!,
      timeSpent: 1000,
      timeEstimate: 2000,
      timeSpentOnDay: { ['2026-12-25']: 1000 },
    });
    put(before, {
      ...before.task.entities['root']!,
      timeSpent: 1000,
      timeEstimate: 1000,
      timeSpentOnDay: { ['2026-12-25']: 1000 },
    });
    const badParent = structuredClone(before);
    put(badParent, { ...badParent.task.entities['root']!, subTaskIds: [] });
    put(badParent, {
      ...badParent.task.entities['other']!,
      subTaskIds: ['child'],
      timeSpent: 9999,
    });
    put(badParent, {
      ...badParent.task.entities['child']!,
      projectId: 'office',
      parentId: 'other',
    });
    expect(() =>
      createScopedProjectChangeBatch(scope, cursor, before, badParent),
    ).toThrowError(/parent time reconciliation/);

    const deletedChild = structuredClone(before);
    delete deletedChild.task.entities['child'];
    deletedChild.task.ids = deletedChild.task.ids.filter((id) => id !== 'child');
    put(deletedChild, {
      ...deletedChild.task.entities['root']!,
      subTaskIds: [],
      timeSpent: 0,
      timeEstimate: 0,
      timeSpentOnDay: {},
    });
    const batch = createScopedProjectChangeBatch(scope, cursor, before, deletedChild);
    expect(batch.taskStructure?.parentTimeUpdates).toEqual([
      { id: 'root', timeSpent: 0, timeEstimate: 0, timeSpentOnDay: {} },
    ]);
    const deletionPlan = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      before,
      'receiver',
      {},
      1,
    );
    expect(deletionPlan.operations.some((op) => op.entityId === 'root')).toBeTrue();
    const tampered = structuredClone(batch);
    tampered.taskStructure!.parentTimeUpdates![0]!.timeSpent = 9999;
    expect(() =>
      planScopedProjectReconciliation(scope, cursor, tampered, before, 'receiver', {}, 1),
    ).toThrowError(/parent time reconciliation/);
  });
});
