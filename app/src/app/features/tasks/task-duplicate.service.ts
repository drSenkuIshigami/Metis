import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import { TaskService } from './task.service';
import { TaskWithSubTasks } from './task.model';
import { addSubTask } from './store/task.actions';
import { PlannerActions } from '../planner/store/planner.actions';
import { isWontDoTask } from './util/is-wont-do-task';

@Injectable({
  providedIn: 'root',
})
export class TaskDuplicateService {
  private readonly _taskService = inject(TaskService);
  private readonly _store = inject(Store);

  duplicate(task: TaskWithSubTasks): string | null {
    if (task.isDone) {
      return null;
    }

    const taskData = {
      isDone: false,
      projectId: task.projectId || undefined,
      tagIds: task.tagIds || [],
      attachments: task.attachments,
      ...(task.notes && { notes: task.notes }),
      ...(task.deadlineDay && { deadlineDay: task.deadlineDay }),
      ...(task.deadlineWithTime && { deadlineWithTime: task.deadlineWithTime }),
      ...(task.deadlineRemindAt && { deadlineRemindAt: task.deadlineRemindAt }),
      ...(task.priority !== undefined && { priority: task.priority }),
    };
    const timeData = {
      ...(task.dueDay && { dueDay: task.dueDay }),
      ...(task.dueWithTime && { dueWithTime: task.dueWithTime }),
      ...(task.timeEstimate && { timeEstimate: task.timeEstimate }),
    };
    const taskId = task.parentId
      ? this._taskService.addSubTaskTo(task.parentId, {
          title: `${task.title} (copy)`,
          ...taskData,
          ...timeData,
        })
      : this._taskService.add(
          `${task.title} (copy)`,
          false,
          { ...taskData, ...timeData },
          false,
        );

    const pending = (task.subTasks ?? []).map((subTask) => ({
      subTask,
      parentId: taskId,
    }));
    const visited = new Set<string>();
    for (let i = 0; i < pending.length; i++) {
      const { subTask, parentId } = pending[i];
      if (visited.has(subTask.id)) continue;
      visited.add(subTask.id);
      const subTaskObj = this._taskService.createNewTaskWithDefaults({
        title: subTask.title,
        additional: {
          parentId,
          isDone: subTask.isDone,
          ...(isWontDoTask(subTask) && {
            doneOn: subTask.doneOn,
            wontDoOn: subTask.wontDoOn,
          }),
          projectId: subTask.projectId,
          ...(subTask.dueDay && { dueDay: subTask.dueDay }),
          ...(subTask.dueWithTime && { dueWithTime: subTask.dueWithTime }),
          timeEstimate: subTask.timeEstimate,
          notes: subTask.notes,
          attachments: subTask.attachments,
          ...(subTask.deadlineDay && { deadlineDay: subTask.deadlineDay }),
          ...(subTask.deadlineWithTime && { deadlineWithTime: subTask.deadlineWithTime }),
          ...(subTask.deadlineRemindAt && { deadlineRemindAt: subTask.deadlineRemindAt }),
          ...(subTask.priority !== undefined && { priority: subTask.priority }),
        },
      });
      this._store.dispatch(
        addSubTask({
          task: subTaskObj,
          parentId,
        }),
      );
      for (const child of (subTask as TaskWithSubTasks).subTasks ?? []) {
        pending.push({ subTask: child, parentId: subTaskObj.id });
      }
      if (subTask.dueDay) {
        this._store.dispatch(
          PlannerActions.planTaskForDay({
            task: subTaskObj,
            day: subTask.dueDay,
          }),
        );
      }
    }

    return taskId;
  }
}
