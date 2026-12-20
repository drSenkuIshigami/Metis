import { Task, TaskWithSubTasks } from '../tasks/task.model';
import { findTaskInTree, iterateTaskTree } from '../../util/task-tree';
import { isTodayWithOffset } from '../../util/is-today.util';

/**
 * Order completed tasks by when they were completed, newest first, so the most
 * recently finished task is at the top of the Done list. Copies the input since
 * it usually comes from a memoized selector that must not be mutated. Tasks
 * without a `doneOn` timestamp sort last.
 */
export const sortDoneTasksByDoneDate = <T extends Pick<Task, 'doneOn'>>(
  tasks: T[],
): T[] => [...tasks].sort((a, b) => (b.doneOn ?? 0) - (a.doneOn ?? 0));

// Range-guarded: `isTodayWithOffset` throws on an invalid timestamp, and one
// corrupt task would otherwise error the whole Today Done list stream.
const isValidTsToday = (
  ts: number | null | undefined,
  todayStr: string,
  startOfNextDayDiffMs: number,
): boolean =>
  !!ts &&
  new Date(ts).getTime() > 0 &&
  isTodayWithOffset(ts, todayStr, startOfNextDayDiffMs);

/**
 * Whether a done task belongs to Today's Done list: due today (by day or time)
 * or completed today. Done tasks from earlier days stay in their project's Done
 * list until archived, so Today's list doesn't grow with every unarchived one.
 */
export const isDoneTaskForToday = (
  task: Pick<Task, 'dueDay' | 'dueWithTime' | 'doneOn'>,
  todayStr: string,
  startOfNextDayDiffMs: number,
): boolean =>
  task.dueDay === todayStr ||
  isValidTsToday(task.dueWithTime, todayStr, startOfNextDayDiffMs) ||
  isValidTsToday(task.doneOn, todayStr, startOfNextDayDiffMs);

export const mapEstimateRemainingFromTasks = (tasks: TaskWithSubTasks[]): number => {
  let total = 0;
  for (const { task } of iterateTaskTree(
    tasks?.filter((entry) => entry && !entry.isDone),
    (entry) => !entry.isDone,
  )) {
    if ((task as Partial<TaskWithSubTasks>).subTasks?.length) continue;
    const remaining = +task.timeEstimate - +task.timeSpent;
    if (remaining > 0) total += remaining;
  }
  return total;
};

export const hasTasksToWorkOn = (tasks: TaskWithSubTasks[]): boolean =>
  !!findTaskInTree(
    tasks?.filter((entry) => entry && !entry.isDone),
    (task) => !task.isDone && !(task as Partial<TaskWithSubTasks>).subTasks?.length,
    (entry) => !entry.isDone,
  );
