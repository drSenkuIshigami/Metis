import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { DEFAULT_TASK } from '../../features/tasks/task.model';
import { ActionType } from '../core/operation.types';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import {
  computeScopeRevisionDiff,
  planTargetScopeRemoval,
} from './scoped-scope-revision';

describe('Scoped scope revision transitions', () => {
  const prev = {
    targetId: 'a'.repeat(32),
    revision: 1,
    projectIds: ['projA', 'projB'],
    pluginIds: ['habits', 'goals'],
  };

  it('computes added, removed and retained projects and plugins deterministically', () => {
    const next = {
      ...prev,
      revision: 3,
      projectIds: ['projA', 'projC'],
      pluginIds: ['habits', 'notes'],
    };
    expect(computeScopeRevisionDiff(prev, next)).toEqual({
      fromRevision: 1,
      toRevision: 3,
      addedProjectIds: ['projC'],
      removedProjectIds: ['projB'],
      retainedProjectIds: ['projA'],
      addedPluginIds: ['notes'],
      removedPluginIds: ['goals'],
      retainedPluginIds: ['habits'],
    });
  });

  it('builds target-side removal ops only for dropped projects and plugins', () => {
    const base = withDefaultModelSlices({});
    const current: AppDataComplete = {
      ...base,
      project: {
        ids: ['projA', 'projB', 'privateLocal'],
        entities: {
          projA: { ...DEFAULT_PROJECT, id: 'projA', title: 'A', taskIds: ['tA'] },
          projB: { ...DEFAULT_PROJECT, id: 'projB', title: 'B', taskIds: ['tB'] },
          privateLocal: {
            ...DEFAULT_PROJECT,
            id: 'privateLocal',
            title: 'Private',
            taskIds: ['tP'],
          },
        },
      },
      task: {
        ...base.task,
        ids: ['tA', 'tB', 'tP'],
        entities: {
          tA: { ...DEFAULT_TASK, id: 'tA', projectId: 'projA', title: 'A', created: 1 },
          tB: { ...DEFAULT_TASK, id: 'tB', projectId: 'projB', title: 'B', created: 1 },
          tP: {
            ...DEFAULT_TASK,
            id: 'tP',
            projectId: 'privateLocal',
            title: 'Private',
            created: 1,
          },
        },
      },
      pluginUserData: [
        { id: 'habits:s1', data: '{}' },
        { id: 'goals:s1', data: '{}' },
      ],
      pluginMetadata: [
        { id: 'habits', isEnabled: true },
        { id: 'goals', isEnabled: true },
      ],
      archiveYoung: {
        ...base.archiveYoung,
        task: {
          ids: ['archA', 'archB'],
          entities: {
            archA: {
              ...DEFAULT_TASK,
              id: 'archA',
              projectId: 'projA',
              title: 'A',
              created: 1,
            },
            archB: {
              ...DEFAULT_TASK,
              id: 'archB',
              projectId: 'projB',
              title: 'B',
              created: 1,
            },
          },
        },
      },
    };
    const next = {
      ...prev,
      revision: 2,
      projectIds: ['projA'],
      pluginIds: ['habits'],
    };
    const plan = planTargetScopeRemoval(current, prev, next, 'phone', {}, 10);
    expect(plan.removedProjectIds).toEqual(['projB']);
    expect(plan.removedPluginIds).toEqual(['goals']);
    expect(plan.operations.map((op) => [op.actionType, op.entityId])).toEqual([
      [ActionType.TASK_SHARED_DELETE_PROJECT, 'projB'],
      [ActionType.PLUGIN_DELETE_USER_DATA, 'goals:s1'],
      [ActionType.PLUGIN_DELETE_METADATA, 'goals'],
    ]);
    expect(plan.archiveYoung.task.ids).toEqual(['archA']);
  });
});
