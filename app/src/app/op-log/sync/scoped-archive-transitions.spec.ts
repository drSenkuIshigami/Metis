import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { DEFAULT_TASK, Task } from '../../features/tasks/task.model';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import {
  applyScopedArchiveTransition,
  buildScopedArchiveTransition,
  normalizeScopedArchiveTransition,
  planScopedArchiveOperations,
} from './scoped-archive-transitions';

describe('Scoped archive transitions', () => {
  const task = (id: string, projectId: string): Task => ({
    ...DEFAULT_TASK,
    id,
    title: id,
    projectId,
    created: 1,
  });

  const base = (): AppDataComplete => {
    const data = withDefaultModelSlices({});
    return {
      ...data,
      project: {
        ids: ['work', 'personal'],
        entities: {
          work: { ...DEFAULT_PROJECT, id: 'work', title: 'Work', taskIds: ['w1'] },
          personal: {
            ...DEFAULT_PROJECT,
            id: 'personal',
            title: 'Personal',
            taskIds: ['p1'],
          },
        },
      },
      task: {
        ...data.task,
        ids: ['w1', 'p1'],
        entities: { w1: task('w1', 'work'), p1: task('p1', 'personal') },
      },
      archiveYoung: {
        ...data.archiveYoung,
        task: { ids: ['pArch'], entities: { pArch: task('pArch', 'personal') } },
      },
    };
  };

  it('archives a selected task while preserving excluded archive entries', () => {
    const before = base();
    const after = structuredClone(before);
    after.task.ids = ['p1'];
    delete after.task.entities['w1'];
    after.archiveYoung.task.ids.push('w1');
    after.archiveYoung.task.entities['w1'] = task('w1', 'work');

    const transition = buildScopedArchiveTransition(before, after, ['work']);
    expect(transition?.archived).toEqual([
      { tier: 'archiveYoung', task: task('w1', 'work') },
    ]);

    const applied = applyScopedArchiveTransition(before, ['work'], transition!);
    expect(applied.taskIdsRemoved).toEqual(['w1']);
    expect(applied.archiveYoung.task.entities['w1']).toBeDefined();
    expect(applied.archiveYoung.task.entities['pArch']).toEqual(
      task('pArch', 'personal'),
    );

    const normBase = structuredClone(before);
    const normNext = structuredClone(after);
    normalizeScopedArchiveTransition(normBase, normNext, transition!);
    expect(normBase.task.ids).toEqual(['p1']);
    expect(normNext.archiveYoung.task.ids).toEqual(['pArch']);
  });

  it('restores and moves tasks between archiveYoung and archiveOld safely', () => {
    const before = base();
    before.archiveYoung.task.ids.push('wYoung');
    before.archiveYoung.task.entities['wYoung'] = task('wYoung', 'work');
    const after = structuredClone(before);
    after.archiveYoung.task.ids = ['pArch'];
    delete after.archiveYoung.task.entities['wYoung'];
    after.archiveOld.task.ids.push('wYoung');
    after.archiveOld.task.entities['wYoung'] = task('wYoung', 'work');

    const move = buildScopedArchiveTransition(before, after, ['work']);
    expect(move?.movedBetweenTiers).toEqual([
      { from: 'archiveYoung', to: 'archiveOld', task: task('wYoung', 'work') },
    ]);
    const applied = applyScopedArchiveTransition(before, ['work'], move!);
    expect(applied.archiveYoung.task.entities['wYoung']).toBeUndefined();
    expect(applied.archiveOld.task.entities['wYoung']).toBeDefined();
    expect(applied.archiveYoung.task.entities['pArch']).toBeDefined();
  });

  it('rejects concurrent conflicting archive mutations', () => {
    const before = base();
    const after = structuredClone(before);
    after.task.ids = ['p1'];
    delete after.task.entities['w1'];
    after.archiveYoung.task.ids.push('w1');
    after.archiveYoung.task.entities['w1'] = task('w1', 'work');
    const transition = buildScopedArchiveTransition(before, after, ['work'])!;

    const diverged = structuredClone(before);
    diverged.task.entities['w1'] = { ...task('w1', 'work'), title: 'Local edit' };
    expect(() =>
      applyScopedArchiveTransition(diverged, ['work'], transition),
    ).toThrowError(/conflict/);
  });
  it('emits live delete and add operations for archived and restored tasks', () => {
    const before = base();
    const after = structuredClone(before);
    after.task.ids = ['p1'];
    delete after.task.entities['w1'];
    after.archiveYoung.task.ids.push('w1');
    after.archiveYoung.task.entities['w1'] = task('w1', 'work');
    const transition = buildScopedArchiveTransition(before, after, ['work'])!;
    const ops = planScopedArchiveOperations(
      before,
      ['work'],
      transition,
      'client1',
      {},
      1,
    );
    expect(ops.operations.length).toBe(1);
    expect(ops.operations[0].entityIds).toEqual(['w1']);
  });
});
