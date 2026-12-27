import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { IN_PROGRESS_TAG } from '../../features/tag/tag.const';
import { DEFAULT_TASK } from '../../features/tasks/task.model';
import { TASK_FEATURE_NAME } from '../../features/tasks/store/task.reducer';
import { PROJECT_FEATURE_NAME } from '../../features/project/store/project.reducer';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { extractActionPayload, isLwwUpdatePayload } from '../core/operation.types';
import { convertOpToAction } from '../apply/operation-converter.util';
import { lwwUpdateMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/lww-update.meta-reducer';
import {
  createScopedProjectChangeBatch,
  planScopedProjectReconciliation,
  ProjectSyncScope,
  rebaseScopedProjection,
  ScopedConflictError,
  ScopedProjectCursor,
} from './scoped-project-reconciliation';

describe('Scoped project reconciliation', () => {
  const scope: ProjectSyncScope = {
    targetId: 'a'.repeat(32),
    revision: 1,
    projectIds: ['work'],
  };
  const cursor: ScopedProjectCursor = {
    targetId: scope.targetId,
    revision: scope.revision,
    sequence: 0,
  };
  const snapshot = (
    workTitle = 'Work task',
    personalTitle = 'Personal task',
    notes = 'Initial note',
  ): AppDataComplete => {
    const data = withDefaultModelSlices({});
    return {
      ...data,
      project: {
        ids: ['work', 'personal'],
        entities: {
          work: { ...DEFAULT_PROJECT, id: 'work', title: 'Work', taskIds: ['workTask'] },
          personal: {
            ...DEFAULT_PROJECT,
            id: 'personal',
            title: 'Personal',
            taskIds: ['personalTask'],
          },
        },
      },
      task: {
        ...data.task,
        ids: ['workTask', 'personalTask'],
        entities: {
          workTask: {
            ...DEFAULT_TASK,
            id: 'workTask',
            projectId: 'work',
            title: workTitle,
            notes,
          },
          personalTask: {
            ...DEFAULT_TASK,
            id: 'personalTask',
            projectId: 'personal',
            title: personalTitle,
          },
        },
      },
    };
  };

  it('round-trips mixed live and archived deletions without exporting excluded records', () => {
    const before = snapshot();
    before.task.entities['workTask'] = {
      ...before.task.entities['workTask']!,
      isDone: true,
      doneOn: 1,
    };
    const archived = { ...before.task.entities['workTask']!, id: 'old' };
    before.archiveOld.task.ids.push('old');
    before.archiveOld.task.entities['old'] = archived;
    const after = structuredClone(before);
    after.task.ids = ['personalTask'];
    delete after.task.entities['workTask'];
    after.project.entities['work'] = { ...after.project.entities['work']!, taskIds: [] };
    after.archiveOld.task.ids = [];
    delete after.archiveOld.task.entities['old'];
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.taskStructure?.deleted.map((task) => task.id)).toEqual(['workTask']);
    expect(batch.archiveTransition?.deleted?.map(({ task }) => task.id)).toEqual(['old']);
    expect(JSON.stringify(batch)).not.toContain('personalTask');
    const rebased = rebaseScopedProjection(scope, before, batch);
    expect(rebased.task.entities['workTask']).toBeUndefined();
    expect(rebased.archiveOld.task.entities['old']).toBeUndefined();
    const next = createScopedProjectChangeBatch(scope, cursor, rebased, after);
    expect(next.taskStructure).toBeUndefined();
    expect(next.archiveTransition).toBeUndefined();
  });

  it('reconciles archive and restore alongside creation and deletion without replay', () => {
    const before = snapshot();
    const after = structuredClone(before);
    const old = after.task.entities['workTask']!;
    delete after.task.entities[old.id];
    after.task.ids = ['personalTask', 'newTask'];
    after.task.entities['newTask'] = {
      ...DEFAULT_TASK,
      id: 'newTask',
      projectId: 'work',
      title: 'New',
      created: 42,
    };
    after.project.entities['work'] = {
      ...after.project.entities['work']!,
      taskIds: ['newTask'],
    };
    after.archiveYoung.task.ids.push(old.id);
    after.archiveYoung.task.entities[old.id] = { ...old, isDone: true, doneOn: 123 };

    for (const [start, end] of [
      [before, after],
      [after, before],
    ]) {
      const batch = createScopedProjectChangeBatch(scope, cursor, start, end);
      expect(batch.archiveTransition).toBeDefined();
      expect(batch.taskStructure).toBeDefined();
      expect(JSON.stringify(batch)).not.toContain('personalTask');
      const plan = planScopedProjectReconciliation(
        scope,
        cursor,
        batch,
        start,
        'receiver',
        {},
        1,
      );
      expect(plan.operations.length).toBeGreaterThanOrEqual(2);
      const rebased = rebaseScopedProjection(scope, start, batch);
      expect(rebased.project.entities['work']?.taskIds).toEqual(
        end.project.entities['work']?.taskIds,
      );
      expect(
        planScopedProjectReconciliation(scope, cursor, batch, rebased, 'receiver', {}, 1)
          .operations,
      ).toEqual([]);
      const retry = createScopedProjectChangeBatch(scope, cursor, rebased, end);
      expect(retry.taskStructure).toBeUndefined();
      expect(retry.archiveTransition).toBeUndefined();
      expect(retry.changes).toEqual([]);
    }
  });

  it('handles a project boundary move alongside an archive without sending excluded data', () => {
    const before = snapshot();
    const after = structuredClone(before);
    const old = after.task.entities['workTask']!;
    delete after.task.entities[old.id];
    after.task.ids = ['personalTask'];
    after.archiveYoung.task.ids.push(old.id);
    after.archiveYoung.task.entities[old.id] = { ...old, isDone: true, doneOn: 123 };
    after.task.entities['personalTask'] = {
      ...after.task.entities['personalTask']!,
      projectId: 'work',
      title: 'Now shared',
    };
    after.project.entities['work'] = {
      ...after.project.entities['work']!,
      taskIds: ['personalTask'],
    };
    after.project.entities['personal'] = {
      ...after.project.entities['personal']!,
      taskIds: [],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.archiveTransition?.archived.length).toBe(1);
    expect(batch.crossScopeMoves?.importedIn.map(({ id }) => id)).toEqual([
      'personalTask',
    ]);
    expect(JSON.stringify(batch)).not.toContain('Personal task');
    const receiver = snapshot();
    delete receiver.task.entities['personalTask'];
    receiver.task.ids = ['workTask'];
    receiver.project.entities['personal'] = {
      ...receiver.project.entities['personal']!,
      taskIds: [],
    };
    const rebased = rebaseScopedProjection(scope, receiver, batch);
    expect(rebased.project.entities['work']?.taskIds).toEqual(['personalTask']);
    expect(rebased.archiveYoung.task.entities[old.id]?.isDone).toBeTrue();
    expect(
      planScopedProjectReconciliation(scope, cursor, batch, rebased, 'receiver', {}, 1)
        .operations,
    ).toEqual([]);
  });

  it('only exports selected project changes and prepares a native patch', () => {
    const before = snapshot();
    const after = snapshot('Updated work', 'Private changed title');
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.changes.length).toBe(1);
    expect(JSON.stringify(batch)).not.toContain('Private changed title');
    expect(JSON.stringify(batch)).not.toContain('personalTask');
    const receiver = snapshot('Work task', 'Different personal', 'Concurrent notes');
    const plan = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      receiver,
      'receiver',
      { receiver: 1 },
      1,
    );
    expect(plan.nextCursor.sequence).toBe(1);
    expect(plan.operations.length).toBe(1);
    expect(plan.operations[0].entityId).toBe('workTask');
    expect(extractActionPayload(plan.operations[0].payload)).toEqual({
      id: 'workTask',
      title: 'Updated work',
    });
    expect(isLwwUpdatePayload(plan.operations[0].payload)).toBeTrue();
    const root = {
      [TASK_FEATURE_NAME]: receiver.task,
      [PROJECT_FEATURE_NAME]: receiver.project,
    };
    const replay = lwwUpdateMetaReducer((state) => state);
    const applied = replay(root, convertOpToAction(plan.operations[0])) as typeof root;
    expect(applied[TASK_FEATURE_NAME].entities['workTask']?.title).toBe('Updated work');
    expect(applied[TASK_FEATURE_NAME].entities['workTask']?.notes).toBe(
      'Concurrent notes',
    );
    expect(applied[TASK_FEATURE_NAME].entities['personalTask']).toEqual(
      receiver.task.entities['personalTask'],
    );
    expect(receiver.task.entities['workTask']?.title).toBe('Work task');
    const replayed = { ...receiver, task: applied[TASK_FEATURE_NAME] };
    const reverse = createScopedProjectChangeBatch(scope, cursor, receiver, replayed);
    expect(reverse.changes).toEqual([
      {
        ...batch.changes[0],
        modified: applied[TASK_FEATURE_NAME].entities['workTask']!.modified,
      },
    ]);
  });

  it('replays completion and reopening without echoing completion or removing unrelated tags', () => {
    const active = snapshot();
    active.task.entities['workTask'] = {
      ...active.task.entities['workTask']!,
      tagIds: [IN_PROGRESS_TAG.id],
      remindAt: 100,
      deadlineRemindAt: 101,
    };
    active.tag.ids = [...new Set([...active.tag.ids.map(String), IN_PROGRESS_TAG.id])];
    active.tag.entities[IN_PROGRESS_TAG.id] = {
      ...IN_PROGRESS_TAG,
      taskIds: ['workTask'],
    };
    const completed = snapshot();
    Object.assign(completed.task.entities['workTask']!, {
      isDone: true,
      doneOn: 123,
      wontDoOn: 123,
    });
    const receiver = structuredClone(active);
    receiver.task.entities['workTask']!.tagIds.push('local');
    const replay = lwwUpdateMetaReducer((state) => state);
    const apply = (
      before: AppDataComplete,
      after: AppDataComplete,
      local: AppDataComplete,
    ): AppDataComplete => {
      const batch = JSON.parse(
        JSON.stringify(createScopedProjectChangeBatch(scope, cursor, before, after)),
      );
      const plan = planScopedProjectReconciliation(
        scope,
        cursor,
        batch,
        local,
        'receiver',
        {},
        1,
      );
      expect(plan.operations.length).toBe(1);
      const root = {
        [TASK_FEATURE_NAME]: local.task,
        [PROJECT_FEATURE_NAME]: local.project,
        tag: local.tag,
      };
      const applied = replay(root, convertOpToAction(plan.operations[0])) as typeof root;
      const result = { ...local, task: applied[TASK_FEATURE_NAME], tag: applied.tag };
      expect(
        planScopedProjectReconciliation(scope, cursor, batch, result, 'receiver', {}, 1)
          .operations,
      ).toEqual([]);
      return result;
    };
    const checked = apply(active, completed, receiver);
    expect(checked.task.entities['workTask']!.isDone).toBeTrue();
    expect(checked.task.entities['workTask']!.doneOn).toBe(123);
    expect(checked.task.entities['workTask']!.wontDoOn).toBe(123);
    expect(checked.task.entities['workTask']!.remindAt).toBeUndefined();
    expect(checked.task.entities['workTask']!.deadlineRemindAt).toBeUndefined();
    expect(checked.task.entities['workTask']!.tagIds).toEqual(['local']);
    expect(checked.tag.entities[IN_PROGRESS_TAG.id]!.taskIds).toEqual([]);
    const reopened = apply(completed, snapshot(), checked);
    expect(reopened.task.entities['workTask']!.isDone).toBeFalse();
    expect(reopened.task.entities['workTask']!.doneOn).toBeUndefined();
    expect(reopened.task.entities['workTask']!.wontDoOn).toBeUndefined();
  });

  it('rejects an excluded entity, structural fields, stale scope and mismatched cursors', () => {
    const before = snapshot();
    const batch = createScopedProjectChangeBatch(
      scope,
      cursor,
      before,
      snapshot('Changed'),
    );
    const plan = (
      candidate: typeof batch,
    ): ReturnType<typeof planScopedProjectReconciliation> =>
      planScopedProjectReconciliation(
        scope,
        cursor,
        candidate,
        before,
        'receiver',
        {},
        1,
      );
    expect(() =>
      plan({ ...batch, changes: [{ ...batch.changes[0], id: 'personalTask' }] }),
    ).toThrowError(/outside/);
    expect(() =>
      plan({ ...batch, changes: [{ ...batch.changes[0], field: 'projectId' }] }),
    ).toThrowError(/Invalid scoped change/);
    expect(() => plan({ ...batch, revision: 2 })).toThrowError(/sequence or revision/);
    expect(() => plan({ ...batch, targetId: 'b'.repeat(32) })).toThrowError(
      /sequence or revision/,
    );
    expect(() => plan({ ...batch, sequence: 2 })).toThrowError(/sequence or revision/);
    expect(() =>
      plan({ ...batch, changes: [...batch.changes, ...batch.changes] }),
    ).toThrowError(/Duplicate/);
  });

  it('does not silently acknowledge unsupported structural changes', () => {
    const before = snapshot();
    const after = snapshot();
    after.task.entities['workTask'] = {
      ...after.task.entities['workTask']!,
      projectId: 'personal',
    };
    expect(() =>
      createScopedProjectChangeBatch(scope, cursor, before, after),
    ).toThrowError(/scoped task tree/);
  });

  it('detects overlapping edits and allows a retry after the selected field is applied', () => {
    const batch = createScopedProjectChangeBatch(
      scope,
      cursor,
      snapshot(),
      snapshot('Remote'),
    );
    expect(() =>
      planScopedProjectReconciliation(
        scope,
        cursor,
        batch,
        snapshot('Local'),
        'receiver',
        {},
        1,
      ),
    ).toThrowError(/Concurrent/);
    const retry = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      snapshot('Remote'),
      'receiver',
      {},
      1,
    );
    expect(retry.operations).toEqual([]);
    expect(retry.nextCursor.sequence).toBe(1);
  });

  it('keeps independent delivery cursors per target', () => {
    const otherScope = { ...scope, targetId: 'b'.repeat(32) };
    const otherCursor = { ...cursor, targetId: otherScope.targetId, sequence: 8 };
    const batch = createScopedProjectChangeBatch(
      otherScope,
      otherCursor,
      snapshot(),
      snapshot('Other edit'),
    );
    expect(batch.sequence).toBe(9);
    expect(() =>
      planScopedProjectReconciliation(
        scope,
        cursor,
        batch,
        snapshot(),
        'receiver',
        {},
        1,
      ),
    ).toThrowError(/sequence or revision/);
  });

  it('syncs routine date, priority, time tracking, and new tag changes without echo', () => {
    const before = snapshot();
    const after = structuredClone(before);
    const workTask = after.task.entities['workTask']!;
    after.task.entities['workTask'] = {
      ...workTask,
      dueDay: '2026-12-27',
      deadlineDay: '2026-12-30',
      priority: 'high',
      timeSpent: 3600000,
      timeSpentOnDay: { ['2026-12-26']: 3600000 },
      tagIds: ['tag-new'],
    };
    after.planner.days['2026-12-27'] = ['workTask'];
    after.tag.ids = [...after.tag.ids.map(String), 'tag-new'];
    after.tag.entities['tag-new'] = {
      ...after.tag.entities[IN_PROGRESS_TAG.id]!,
      id: 'tag-new',
      title: 'New',
      taskIds: ['workTask'],
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, after);
    expect(batch.tagDefs?.map((t) => t.id)).toEqual(['tag-new']);
    const plan = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      before,
      'receiver',
      {},
      1,
    );
    expect(plan.operations.some((op) => op.entityId === 'tag-new')).toBeTrue();
    const rebased = rebaseScopedProjection(scope, before, batch);
    expect(rebased.task.entities['workTask']!.dueDay).toBe('2026-12-27');
    expect(rebased.task.entities['workTask']!.tagIds).toEqual(['tag-new']);
    expect(createScopedProjectChangeBatch(scope, cursor, rebased, after).changes).toEqual(
      [],
    );
  });

  it('replays plugin changes once and rejects unreferenced tag definitions', () => {
    const selected = { ...scope, pluginIds: ['habits'] };
    const before = snapshot();
    const after = snapshot();
    after.pluginUserData = [{ id: 'habits', data: 'updated' }];
    const batch = createScopedProjectChangeBatch(selected, cursor, before, after);
    expect(
      planScopedProjectReconciliation(selected, cursor, batch, before, 'receiver', {}, 1)
        .operations.length,
    ).toBe(1);
    expect(
      planScopedProjectReconciliation(selected, cursor, batch, after, 'receiver', {}, 1)
        .operations,
    ).toEqual([]);
    expect(() =>
      planScopedProjectReconciliation(
        selected,
        cursor,
        { ...batch, tagDefs: [{ ...IN_PROGRESS_TAG, taskIds: [] }] },
        before,
        'receiver',
        {},
        1,
      ),
    ).toThrowError(/tag definition/);
  });

  it('skips non-scalar and dangling tag edits on USE_LOCAL and includes conflict metadata', () => {
    const before = snapshot();
    const remote = structuredClone(before);
    remote.task.entities['workTask'] = {
      ...remote.task.entities['workTask']!,
      title: 'Remote title',
      modified: 3000,
      tagIds: ['tag-rem'],
    };
    remote.tag.ids = [...remote.tag.ids.map(String), 'tag-rem'];
    remote.tag.entities['tag-rem'] = {
      ...remote.tag.entities[IN_PROGRESS_TAG.id]!,
      id: 'tag-rem',
      title: 'Remote tag',
      taskIds: ['workTask'],
    };
    const local = structuredClone(before);
    local.task.entities['workTask'] = {
      ...local.task.entities['workTask']!,
      title: 'Local title',
      modified: 4000,
    };
    const batch = createScopedProjectChangeBatch(scope, cursor, before, remote);
    let caught: ScopedConflictError | undefined;
    try {
      planScopedProjectReconciliation(scope, cursor, batch, local, 'receiver', {}, 1);
    } catch (err) {
      caught = err as ScopedConflictError;
    }
    expect(caught instanceof ScopedConflictError).toBeTrue();
    expect(caught?.conflicts[0]?.localModified).toBe(4000);
    expect(caught?.conflicts[0]?.remoteModified).toBe(3000);
    expect(caught?.conflicts[0]?.title).toBeDefined();

    const keepLocal = planScopedProjectReconciliation(
      scope,
      cursor,
      batch,
      local,
      'receiver',
      {},
      1,
      'USE_LOCAL',
    );
    expect(keepLocal.operations).toEqual([]);
  });
});
