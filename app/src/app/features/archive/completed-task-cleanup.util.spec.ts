import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { ArchiveOperationHandler } from '../../op-log/apply/archive-operation-handler.service';
import { withDefaultModelSlices } from '../../op-log/model/model-config';
import { DEFAULT_TASK } from '../tasks/task.model';
import { TaskService } from '../tasks/task.service';
import { planCompletedTaskCleanup } from './completed-task-cleanup.util';
import {
  DialogCompletedTasksPreviewComponent,
  twoMonthsAgo,
} from './dialog-completed-tasks-preview.component';

describe('Completed task cleanup', () => {
  const old = { ...DEFAULT_TASK, id: 'old', projectId: 'work', isDone: true, doneOn: 1 };
  it('uses calendar months, a strict cutoff and complete task trees within one project', () => {
    expect(twoMonthsAgo(new Date(2024, 3, 30))).toBe('2024-02-29');
    const data = withDefaultModelSlices({});
    data.task.entities = {
      old,
      parent: { ...old, id: 'parent', subTaskIds: ['child'] },
      child: { ...old, id: 'child', parentId: 'parent', doneOn: 100 },
      other: { ...old, id: 'other', projectId: 'personal' },
      open: { ...old, id: 'open', isDone: false },
    };
    data.archiveOld.task.entities = { archived: { ...old, id: 'archived' } };
    const result = planCompletedTaskCleanup(data, 100, 'work');
    expect(result.live.map((task) => task.id)).toEqual(['old']);
    expect(result.archived.map(({ task }) => task.id)).toEqual(['archived']);
    expect(result.skipped).toBe(1);
    data.task.entities['child'] = { ...data.task.entities['child']!, doneOn: 2 };
    expect(
      planCompletedTaskCleanup(data, 100, 'work').live.map((task) => task.id),
    ).toEqual(['old', 'parent', 'child']);
  });

  it('uses the completed root date for missing child timestamps but protects unfinished or later children', () => {
    const data = withDefaultModelSlices({});
    const parent = { ...old, id: 'parent', subTaskIds: ['child'] };
    const child = { ...old, id: 'child', parentId: parent.id, doneOn: undefined };
    data.task.entities = { parent, child };
    const result = planCompletedTaskCleanup(data, 100, 'work');
    expect(result.live).toEqual([parent, child]);
    expect(result.skipped).toBe(0);
    data.task.entities['child'] = { ...child, isDone: false };
    expect(planCompletedTaskCleanup(data, 100, 'work').live).toEqual([]);
    data.task.entities['child'] = { ...child, doneOn: 100 };
    expect(planCompletedTaskCleanup(data, 100, 'work').live).toEqual([]);
    data.task.entities = {};
    data.archiveOld.task.entities = { parent, child };
    expect(planCompletedTaskCleanup(data, 100, 'work').archived.length).toBe(2);
  });

  it('requires confirmation and rechecks the preview before deleting', async () => {
    const snapshot = withDefaultModelSlices({});
    snapshot.task.entities = { old };
    const read = jasmine.createSpy().and.callFake(async () => structuredClone(snapshot));
    const removeMultipleTasks = jasmine.createSpy();
    const dispatch = jasmine.createSpy();
    const open = jasmine.createSpy().and.returnValue({ afterClosed: () => of(false) });
    TestBed.configureTestingModule({
      providers: [
        { provide: StateSnapshotService, useValue: { getStateSnapshotAsync: read } },
        { provide: TaskService, useValue: { removeMultipleTasks } },
        {
          provide: ArchiveOperationHandler,
          useValue: { whenLocalOperationsSettled: async () => undefined },
        },
        { provide: Store, useValue: { dispatch } },
        { provide: MatDialog, useValue: { open } },
        { provide: MatDialogRef, useValue: { close: jasmine.createSpy() } },
        { provide: MAT_DIALOG_DATA, useValue: { projectId: 'work' } },
      ],
    });
    const component = TestBed.runInInjectionContext(
      () => new DialogCompletedTasksPreviewComponent(),
    );
    await component.ngOnInit();
    await component.confirmRemoval();
    expect(removeMultipleTasks).not.toHaveBeenCalled();
    open.and.returnValue({ afterClosed: () => of(true) });
    snapshot.task.entities['old'] = { ...old, isDone: false };
    await component.confirmRemoval();
    expect(removeMultipleTasks).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(component.error()).toContain('Tasks changed');
    snapshot.task.entities['old'] = old;
    await component.ngOnInit();
    await component.confirmRemoval();
    expect(removeMultipleTasks).toHaveBeenCalledOnceWith(['old']);
  });
});
