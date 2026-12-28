import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { TODAY_TAG } from '../../features/tag/tag.const';
import {
  PROJECT_FEATURE_NAME,
  projectReducer,
} from '../../features/project/store/project.reducer';
import { DEFAULT_TASK, Task } from '../../features/tasks/task.model';
import { TASK_FEATURE_NAME, taskReducer } from '../../features/tasks/store/task.reducer';
import { NOTE_FEATURE_NAME, noteReducer } from '../../features/note/store/note.reducer';
import { TAG_FEATURE_NAME, tagReducer } from '../../features/tag/store/tag.reducer';
import { SECTION_FEATURE_NAME } from '../../features/section/store/section.reducer';
import { RootState } from '../../root-store/root-state';
import { taskSharedCrudMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer';
import { sectionSharedMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/section-shared.reducer';
import { lwwUpdateMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/lww-update.meta-reducer';
import { convertOpToAction } from '../apply/operation-converter.util';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import {
  createScopedProjectChangeBatch,
  ScopedConflictError,
} from './scoped-project-reconciliation';
import {
  initialProjectionMatches,
  planScopedProjectBootstrap,
} from './scoped-project-bootstrap';

describe('Scoped project bootstrap', () => {
  const scope = { targetId: 'a'.repeat(32), revision: 1, projectIds: ['work'] };
  const task = (
    id: string,
    projectId: string,
    parentId?: string,
    subTaskIds: string[] = [],
  ): Task => ({
    ...DEFAULT_TASK,
    id,
    title: id,
    projectId,
    created: 1,
    ...(parentId ? { parentId } : {}),
    subTaskIds,
  });
  const source = (): AppDataComplete => {
    const data = withDefaultModelSlices({});
    return {
      ...data,
      project: {
        ids: ['work'],
        entities: {
          work: {
            ...DEFAULT_PROJECT,
            id: 'work',
            title: 'Work',
            taskIds: ['root'],
            noteIds: ['note1'],
          },
        },
      },
      task: {
        ...data.task,
        ids: ['root', 'child'],
        entities: {
          root: task('root', 'work', undefined, ['child']),
          child: task('child', 'work', 'root'),
        },
      },
      note: {
        ids: ['note1'],
        entities: {
          note1: {
            id: 'note1',
            projectId: 'work',
            isPinnedToToday: false,
            content: 'Work note',
            created: 1,
            modified: 1,
          },
        },
        todayOrder: [],
      },
    };
  };
  const receiver = (): AppDataComplete => {
    const data = withDefaultModelSlices({});
    return {
      ...data,
      project: {
        ids: ['personal'],
        entities: {
          personal: {
            ...DEFAULT_PROJECT,
            id: 'personal',
            title: 'Personal',
            taskIds: ['privateTask'],
          },
        },
      },
      task: {
        ...data.task,
        ids: ['privateTask'],
        entities: { privateTask: task('privateTask', 'personal') },
      },
    };
  };
  const plan = (
    incoming: AppDataComplete,
    current: AppDataComplete,
  ): ReturnType<typeof planScopedProjectBootstrap> =>
    planScopedProjectBootstrap(
      scope,
      projectSnapshotForScope(incoming, scope.projectIds),
      current,
      'receiver',
      {},
      1,
    );
  const replay = (
    current: AppDataComplete,
    bootstrap: ReturnType<typeof planScopedProjectBootstrap>,
  ): AppDataComplete => {
    const root = {
      ...current,
      [TASK_FEATURE_NAME]: current.task,
      [PROJECT_FEATURE_NAME]: current.project,
      [TAG_FEATURE_NAME]: current.tag,
      [SECTION_FEATURE_NAME]: current.section,
      [NOTE_FEATURE_NAME]: current.note,
    } as unknown as RootState;
    const reduce = sectionSharedMetaReducer(
      taskSharedCrudMetaReducer(
        lwwUpdateMetaReducer((state: RootState, action) => ({
          ...state,
          [TASK_FEATURE_NAME]: taskReducer(state[TASK_FEATURE_NAME], action),
          [PROJECT_FEATURE_NAME]: projectReducer(state[PROJECT_FEATURE_NAME], action),
          [TAG_FEATURE_NAME]: tagReducer(state[TAG_FEATURE_NAME], action),
          [NOTE_FEATURE_NAME]: noteReducer(state[NOTE_FEATURE_NAME], action),
        })),
      ),
    );
    const applied = bootstrap.operations.reduce(
      (state, operation) => reduce(state, convertOpToAction(operation)) as RootState,
      root,
    );
    return {
      ...current,
      project: applied[PROJECT_FEATURE_NAME],
      task: applied[TASK_FEATURE_NAME],
      tag: applied[TAG_FEATURE_NAME],
      note: applied[NOTE_FEATURE_NAME],
      section: applied[SECTION_FEATURE_NAME],
      archiveYoung: bootstrap.archiveYoung,
      archiveOld: bootstrap.archiveOld,
    };
  };

  it('accepts a completed task indexed only on one device and keeps the due date', () => {
    const incoming = source();
    const dueDay = '2026-01-01';
    incoming.task.entities['root'] = {
      ...incoming.task.entities['root']!,
      isDone: true,
      doneOn: 2,
      dueDay,
    };
    const current = replay(receiver(), plan(incoming, receiver()));
    current.planner.days[dueDay] = ['root'];
    expect(initialProjectionMatches(scope, current, incoming)).toBeTrue();
    expect(plan(incoming, current).operations).toEqual([]);
    expect(current.task.entities['root']?.dueDay).toBe(dueDay);
    expect(current.planner.days[dueDay]).toEqual(['root']);
    const next = createScopedProjectChangeBatch(
      scope,
      { ...scope, sequence: 0 },
      incoming,
      current,
    );
    expect(next.changes).toEqual([]);
    expect(next.taskStructure).toBeUndefined();
    // A stale planner row on a different day must not mask a scheduling error.
    current.planner.days['2026-01-02'] = ['root'];
    expect(initialProjectionMatches(scope, current, incoming)).toBeFalse();
    expect(() => plan(incoming, current)).toThrowError(/replace existing selected data/);
  });

  it('resolves Today theme differences without replacing local ordering or echoing them', () => {
    const current = receiver();
    const incoming = source();
    const today = TODAY_TAG.id;
    current.tag = {
      ids: [today],
      entities: {
        [today]: { ...TODAY_TAG, created: 1, taskIds: ['privateTask'] },
      },
    };
    incoming.tag = {
      ids: [today],
      entities: {
        [today]: {
          ...TODAY_TAG,
          created: 2,
          theme: { ...TODAY_TAG.theme, primary: '#123456', warn: '#abcdef' },
        },
      },
    };
    const remote = projectSnapshotForScope(incoming, scope.projectIds);
    try {
      plan(remote, current);
      fail('The incoming theme must prompt for a choice');
    } catch (error) {
      expect(error).toBeInstanceOf(ScopedConflictError);
      expect((error as ScopedConflictError).conflicts).toEqual([
        jasmine.objectContaining({ id: today, field: 'theme', title: 'Today' }),
      ]);
    }
    for (const choice of ['USE_LOCAL', 'USE_REMOTE'] as const) {
      const result = planScopedProjectBootstrap(
        scope,
        remote,
        current,
        'receiver',
        {},
        1,
        choice,
      );
      const applied = replay(current, result);
      const tag = applied.tag.entities[today]!;
      expect(tag.created).toBe(1);
      expect(tag.taskIds).toEqual(['privateTask']);
      expect(tag.theme).toEqual(
        choice === 'USE_LOCAL' ? TODAY_TAG.theme : remote.tag.entities[today]!.theme,
      );
      expect(initialProjectionMatches(scope, applied, result.expected)).toBeTrue();
      const next = createScopedProjectChangeBatch(
        scope,
        { ...scope, sequence: 0 },
        remote,
        applied,
      );
      expect(next.changes).toEqual([]);
      expect(next.taskStructure).toBeUndefined();
    }
  });

  it('treats independent Today creation timestamps as local metadata', () => {
    const current = receiver();
    const incoming = source();
    const id = TODAY_TAG.id;
    current.tag = { ids: [id], entities: { [id]: { ...TODAY_TAG, created: 1 } } };
    incoming.tag = { ids: [id], entities: { [id]: { ...TODAY_TAG, created: 2 } } };
    const applied = replay(current, plan(incoming, current));
    expect(applied.tag.entities[id]?.created).toBe(1);
    expect(initialProjectionMatches(scope, applied, incoming)).toBeTrue();
  });

  it('imports a selected project, nested tasks and notes without replacing private local records', () => {
    const current = receiver();
    const incoming = source();
    const applied = replay(current, plan(incoming, current));
    expect(applied.project.entities['personal']).toEqual(
      current.project.entities['personal'],
    );
    expect(applied.task.entities['privateTask']).toEqual(
      current.task.entities['privateTask'],
    );
    expect(applied.task.entities['root']?.subTaskIds).toEqual(['child']);
    expect(applied.task.entities['child']?.parentId).toBe('root');
    expect(applied.note.entities['note1']?.content).toBe('Work note');
    expect(initialProjectionMatches(scope, applied, incoming)).toBeTrue();
  });

  for (const choice of ['USE_LOCAL', 'USE_REMOTE'] as const) {
    it(`resolves existing fields with ${choice} and imports a new project alongside them`, () => {
      const incoming = source();
      const current = replay(receiver(), plan(incoming, receiver()));
      current.task.entities['child'] = {
        ...current.task.entities['child']!,
        title: 'Local title',
      };
      current.project.entities['work'] = {
        ...current.project.entities['work']!,
        title: 'Local project',
      };
      current.note.entities['note1'] = {
        ...current.note.entities['note1']!,
        content: 'Local note',
      };
      incoming.project.ids = ['work', 'new'];
      incoming.project.entities['new'] = {
        ...DEFAULT_PROJECT,
        id: 'new',
        title: 'New',
        taskIds: ['fresh'],
      };
      incoming.task.ids.push('fresh');
      incoming.task.entities['fresh'] = task('fresh', 'new');
      const selection = { ...scope, projectIds: ['work', 'new'] };
      const projected = projectSnapshotForScope(incoming, selection.projectIds);
      expect(() =>
        planScopedProjectBootstrap(selection, projected, current, 'receiver', {}, 1),
      ).toThrowError(ScopedConflictError);
      const result = planScopedProjectBootstrap(
        selection,
        projected,
        current,
        'receiver',
        {},
        1,
        choice,
      );
      const applied = replay(current, result);
      expect(applied.task.entities['child']?.title).toBe(
        choice === 'USE_LOCAL' ? 'Local title' : 'child',
      );
      expect(applied.note.entities['note1']?.content).toBe(
        choice === 'USE_LOCAL' ? 'Local note' : 'Work note',
      );
      expect(applied.project.entities['work']?.title).toBe(
        choice === 'USE_LOCAL' ? 'Local project' : 'Work',
      );
      expect(applied.task.entities['fresh']?.projectId).toBe('new');
      expect(applied.task.entities['privateTask']).toEqual(
        current.task.entities['privateTask'],
      );
      expect(initialProjectionMatches(selection, applied, result.expected)).toBeTrue();
    });

    it(`resolves selected add-on records with ${choice} without touching other plugins`, () => {
      const selection = { ...scope, pluginIds: ['shared'] };
      const incoming = source();
      incoming.pluginUserData = [{ id: 'shared', data: 'remote' }];
      const current = replay(receiver(), plan(incoming, receiver()));
      current.pluginUserData = [
        { id: 'shared', data: 'local' },
        { id: 'private', data: 'private' },
      ];
      const projected = projectSnapshotForScope(
        incoming,
        selection.projectIds,
        selection.pluginIds,
      );
      expect(() =>
        planScopedProjectBootstrap(selection, projected, current, 'receiver', {}, 1),
      ).toThrowError(ScopedConflictError);
      const result = planScopedProjectBootstrap(
        selection,
        projected,
        current,
        'receiver',
        {},
        1,
        choice,
      );
      expect(result.expected.pluginUserData).toEqual([
        { id: 'shared', data: choice === 'USE_LOCAL' ? 'local' : 'remote' },
      ]);
      expect(result.operations.map((op) => op.entityId)).toEqual(
        choice === 'USE_LOCAL' ? [] : ['shared'],
      );
      expect(JSON.stringify(result)).not.toContain('private');
    });
  }

  it('preserves an independent local task regardless of the choice for overlapping data', () => {
    const incoming = source();
    const current = replay(receiver(), plan(incoming, receiver()));
    current.task.entities['extra'] = task('extra', 'work');
    current.task.ids.push('extra');
    current.project.entities['work'] = {
      ...current.project.entities['work']!,
      taskIds: ['root', 'extra'],
    };
    const projected = projectSnapshotForScope(incoming, scope.projectIds);
    for (const choice of ['USE_LOCAL', 'USE_REMOTE'] as const) {
      const result = planScopedProjectBootstrap(
        scope,
        projected,
        current,
        'receiver',
        {},
        1,
        choice,
      );
      const applied = replay(current, result);
      expect(applied.task.entities['extra']).toEqual(current.task.entities['extra']);
      expect(applied.task.entities['privateTask']).toEqual(
        current.task.entities['privateTask'],
      );
      expect(initialProjectionMatches(scope, applied, result.expected)).toBeTrue();
    }
  });

  it('rejects an initial task identity already owned by an excluded project', () => {
    const current = receiver();
    current.task.entities['root'] = task('root', 'personal');
    current.task.ids.push('root');
    current.project.entities['personal'] = {
      ...current.project.entities['personal']!,
      taskIds: ['privateTask', 'root'],
    };
    expect(() => plan(source(), current)).toThrowError(/conflicts/);
  });

  it('emits no redundant operations when retried against an already-applied state', () => {
    const incoming = source();
    const current = receiver();
    incoming.note.entities['note1'] = {
      ...incoming.note.entities['note1']!,
      isPinnedToToday: true,
    };
    incoming.note.todayOrder = ['note1'];
    const applied = replay(current, plan(incoming, current));
    expect(applied.note.todayOrder).toEqual(['note1']);
    const retry = plan(incoming, applied);
    expect(retry.operations).toEqual([]);
  });

  it('merges selected archived records without deleting excluded archived records', () => {
    const incoming = source();
    const current = receiver();
    incoming.archiveYoung = {
      ...incoming.archiveYoung,
      task: { ids: ['oldWork'], entities: { oldWork: task('oldWork', 'work') } },
    };
    current.archiveYoung = {
      ...current.archiveYoung,
      task: {
        ids: ['oldPrivate'],
        entities: { oldPrivate: task('oldPrivate', 'personal') },
      },
    };
    const result = plan(incoming, current);
    expect(result.archiveYoung.task.ids).toEqual(['oldPrivate', 'oldWork']);
    expect(result.archiveYoung.task.entities['oldPrivate']).toEqual(
      current.archiveYoung.task.entities['oldPrivate'],
    );
    expect(result.archiveYoung.task.entities['oldWork']).toEqual(
      incoming.archiveYoung.task.entities['oldWork'],
    );
  });

  it('imports modern task.remindAt reminders during bootstrap', () => {
    const incoming = source();
    incoming.task.entities['root'] = {
      ...incoming.task.entities['root']!,
      remindAt: 1_700_000_000_000,
      dueWithTime: 1_700_000_000_000,
    };
    const applied = replay(receiver(), plan(incoming, receiver()));
    expect(applied.task.entities['root']?.remindAt).toBe(1_700_000_000_000);
    expect(initialProjectionMatches(scope, applied, incoming)).toBeTrue();
  });

  it('migrates legacy TASK reminders into task.remindAt during bootstrap', () => {
    const incoming = source();
    incoming.task.entities['root'] = {
      ...incoming.task.entities['root']!,
      reminderId: 'rem-1',
    };
    incoming.reminders = [
      {
        id: 'rem-1',
        type: 'TASK',
        relatedId: 'root',
        remindAt: 1_700_000_123_000,
        title: 'Root reminder',
      },
    ];
    const result = planScopedProjectBootstrap(
      scope,
      incoming,
      receiver(),
      'receiver',
      {},
      1,
    );
    const applied = replay(receiver(), result);
    expect(applied.task.entities['root']?.remindAt).toBe(1_700_000_123_000);
    expect(applied.task.entities['root']?.dueWithTime).toBe(1_700_000_123_000);
    expect(applied.task.entities['root']?.reminderId).toBeUndefined();
    expect(initialProjectionMatches(scope, applied, incoming)).toBeTrue();
  });

  it('rejects unmigratable legacy NOTE reminders during bootstrap', () => {
    const incoming = source();
    incoming.reminders = [
      {
        id: 'rem-note',
        type: 'NOTE',
        relatedId: 'note1',
        remindAt: 1_700_000_123_000,
        title: 'Note reminder',
      },
    ];
    expect(() =>
      planScopedProjectBootstrap(scope, incoming, receiver(), 'receiver', {}, 1),
    ).toThrowError(/note reminder/i);
  });
});
