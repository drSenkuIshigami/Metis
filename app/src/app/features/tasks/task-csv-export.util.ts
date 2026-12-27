import { AppDataComplete } from '../../op-log/model/model-config';
import { getDbDateStr } from '../../util/get-db-date-str';
import { formatText } from '../worklog/worklog-export/worklog-export.util';
import { Task } from './task.model';

export interface TaskExportOptions {
  projectId: string;
  completedOnly: boolean;
  dateField: 'created' | 'completed' | 'due';
  start: string;
  end: string;
}

const dateOf = (timestamp?: number | null): string =>
  timestamp && Number.isFinite(timestamp) ? getDbDateStr(timestamp) : '';

const dueDate = (task: Task): string => dateOf(task.dueWithTime) || task.dueDay || '';

export const selectExportTasks = (
  data: AppDataComplete,
  options: TaskExportOptions,
): Task[] => {
  const entities = {
    ...data.archiveOld.task.entities,
    ...data.archiveYoung.task.entities,
    ...data.task.entities,
  };
  return Object.values(entities).filter((task): task is Task => {
    if (
      !task ||
      task.projectId !== options.projectId ||
      (options.completedOnly && !task.isDone)
    )
      return false;
    if (!options.start && !options.end) return true;
    const date =
      options.dateField === 'due'
        ? dueDate(task)
        : dateOf(options.dateField === 'completed' ? task.doneOn : task.created);
    return (
      !!date &&
      (!options.start || date >= options.start) &&
      (!options.end || date <= options.end)
    );
  });
};

export const exportTasksCsv = (data: AppDataComplete, tasks: Task[]): string => {
  const headers = [
    'Project',
    'Project ID',
    'Task ID',
    'Parent task ID',
    'Title',
    'Status',
    'Created',
    'Completed',
    'Due',
    'Due time',
    'Deadline',
    'Deadline time',
    'Priority',
    'Tags',
    'Notes',
    'Time spent (ms)',
    'Estimate (ms)',
    'Archived',
  ];
  const localTime = (time?: number | null): string =>
    time && Number.isFinite(time) ? new Date(time).toLocaleTimeString('en-GB') : '';
  const rows = tasks.map((task) => [
    data.project.entities[task.projectId]?.title,
    task.projectId,
    task.id,
    task.parentId ?? task.archivedParentId,
    task.title,
    task.isDone ? 'Completed' : 'Open',
    dateOf(task.created),
    dateOf(task.doneOn),
    dueDate(task),
    localTime(task.dueWithTime),
    dateOf(task.deadlineWithTime) || task.deadlineDay || '',
    localTime(task.deadlineWithTime),
    task.priority ?? '',
    task.tagIds.map((id) => data.tag.entities[id]?.title ?? id).join(' | '),
    task.notes,
    task.timeSpent,
    task.timeEstimate,
    data.task.entities[task.id] ? 'No' : 'Yes',
  ]);
  return '\uFEFF' + formatText(headers, rows, ',');
};
