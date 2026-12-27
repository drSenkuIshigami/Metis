import { createSelector } from '@ngrx/store';
import { Dictionary } from '@ngrx/entity';
import { selectTodayTaskIds } from '../../work-context/store/work-context.selectors';
import {
  selectCurrentTaskId,
  selectLaterTodayStructure,
  selectTaskEntities,
  SnapshotStructureEntry,
} from '../../tasks/store/task.selectors';
import {
  selectProjectFeatureState,
  selectUnarchivedVisibleProjects,
} from '../../project/store/project.selectors';
import { INBOX_PROJECT } from '../../project/project.const';
import {
  selectStartOfNextDayDiffMs,
  selectTodayStr,
} from '../../../root-store/app-state/app-state.selectors';
import {
  WidgetCurrentTask,
  WidgetData,
  WidgetDay,
  WidgetProject,
  WidgetTag,
  WidgetTask,
} from '../widget-data.model';
import { selectTagFeatureState } from '../../tag/store/tag.reducer';
import { Task } from '../../tasks/task.model';
import { sortDoneTasksByDoneDate } from '../../work-context/work-context.util';
import {
  getEndOfTodayTime,
  isInLaterTodayWindow,
} from '../../tasks/util/later-today-window';
import { selectSectionsByContextIdMap } from '../../section/store/section.selectors';
import { groupTasksBySection } from '../../section/section.util';
import { Section } from '../../section/section.model';
import { TODAY_TAG } from '../../tag/tag.const';
import { getDeviceLabel } from '../../tracking-presence/get-device-label.util';
import {
  PRESENCE_STALE_AFTER_MS,
  RemoteSessionView,
} from '../../tracking-presence/tracking-presence.model';
import { getRepeatableTaskId } from '../../task-repeat-cfg/get-repeatable-task-id.util';
import { selectWidgetNextDayPlans } from './widget-next-days.selectors';

/**
 * The instant the logical day `dayStr` stops being "today": local midnight after it,
 * plus the user's start-of-next-day offset. This is the whole of what native needs to
 * judge staleness (`now >= validUntil`), so the app's day rules never get mirrored
 * into Kotlin/Swift — see WidgetData.validUntil.
 *
 * Pure in its arguments — deliberately no Date.now(), so the day boundary stays
 * deterministic (only the task order below reads the clock). `new Date(y, m, d)`
 * normalizes month/year overflow and lands on LOCAL midnight, which keeps the
 * boundary right across DST where a naive +24h would drift by an hour.
 */
export const getWidgetValidUntil = (
  dayStr: string,
  startOfNextDayDiffMs: number,
): number => {
  const [year, month, day] = dayStr.split('-').map(Number);
  return new Date(year, month - 1, day + 1).getTime() + startOfNextDayDiffMs;
};

/**
 * The local device's own current task, in widget-blob shape, or null when nothing
 * is being tracked locally. Exported and pure so the local half of the
 * `currentTask` contract is unit-testable without a store.
 */
export const buildLocalCurrentTask = (
  currentTaskId: string | null,
  taskEntities: Dictionary<Task>,
): WidgetCurrentTask | null => {
  if (!currentTaskId) {
    return null;
  }
  const task = taskEntities[currentTaskId];
  if (!task) {
    return null;
  }
  const currentTask: WidgetCurrentTask = {
    id: task.id,
    title: task.title,
    deviceLabel: getDeviceLabel(),
    isLocal: true,
  };
  if (task.projectId) {
    currentTask.projectId = task.projectId;
  }
  return currentTask;
};

/**
 * Fallback for when nothing is tracked locally: the last-known remote
 * tracking-presence session (SuperSync only), resolved against known task
 * entities. `view` is read from TrackingPresenceService — a service signal, not
 * store state — so this is called from WidgetDataService rather than composed
 * into the createSelector below. Degrades to null (never a title-less stub) when
 * the remote task isn't known locally, is stale, or nothing is tracking.
 */
export const resolveRemoteCurrentTask = (
  view: RemoteSessionView | null,
  taskEntities: Dictionary<Task>,
): WidgetCurrentTask | null => {
  if (!view || view.isStale || view.session.payload.state !== 'tracking') {
    return null;
  }
  const remoteTaskId = view.session.payload.taskId;
  const task = remoteTaskId ? taskEntities[remoteTaskId] : undefined;
  if (!task) {
    return null;
  }
  const currentTask: WidgetCurrentTask = {
    id: task.id,
    title: task.title,
    deviceLabel: view.session.payload.deviceLabel,
    isLocal: false,
    expiresAt: view.session.receivedAt + PRESENCE_STALE_AFTER_MS,
  };
  if (task.projectId) {
    currentTask.projectId = task.projectId;
  }
  return currentTask;
};

/**
 * Today's tasks in the order the Today screen shows them (#11109): the main list
 * (unsectioned tasks, then each Today section), then the "Later Today" panel's
 * entries in the panel's order (by start time), then the done ones newest-first
 * like the Done list. Membership stays today's task ids; only the order follows
 * the screen. Reusing the panel's selector and the work view's section grouping
 * keeps the two from drifting apart. Not mirrored: the per-device customizer
 * sort/group (localStorage, not store state) and collapsed sections — the widget
 * cannot collapse, so their tasks stay listed.
 *
 * Like the main list, only a task's OWN upcoming start moves it to the later
 * block. A parent the panel lists for a scheduled subtask shows in both lists on
 * screen; the widget has one row per task and keeps its manual main-list place.
 *
 * shortcut: the order is a snapshot. Memoization freezes `now` until an input
 * changes, and nothing pushes while the app is in the background, so an
 * appointment whose start passes stays in the later block (still in time order)
 * until a selector input changes — a push alone (pause, sync end) re-sends the
 * memoized order. Following the clock needs start times in the blob and native
 * ordering.
 */
const orderTodayTasksLikeTodayScreen = (
  todayTaskIds: string[],
  taskEntities: Dictionary<Task>,
  screen: {
    laterTodayStructure: readonly SnapshotStructureEntry[];
    todaySections: readonly Section[];
    endOfTodayTime: number;
  },
): Task[] => {
  const now = Date.now();
  const laterTodayRank = new Map(
    screen.laterTodayStructure.map((entry, i) => [entry.id, i]),
  );
  const mainList: Task[] = [];
  const laterToday: Task[] = [];
  const done: Task[] = [];
  for (const task of todayTaskIds.map((id) => taskEntities[id])) {
    if (!task) {
      continue;
    }
    if (task.isDone) {
      done.push(task);
    } else if (
      laterTodayRank.has(task.id) &&
      isInLaterTodayWindow(task.dueWithTime, now, screen.endOfTodayTime)
    ) {
      laterToday.push(task);
    } else {
      mainList.push(task);
    }
  }
  laterToday.sort(
    (a, b) => (laterTodayRank.get(a.id) ?? 0) - (laterTodayRank.get(b.id) ?? 0),
  );
  const { dict, noSection } = groupTasksBySection(mainList, screen.todaySections);
  return [
    ...noSection,
    ...screen.todaySections.flatMap((section) => dict[section.id]),
    ...laterToday,
    ...sortDoneTasksByDoneDate(done),
  ];
};

/** Rows a widget can show for a project or a next day; the native list's MAX_TASKS. */
const MAX_WIDGET_PROJECT_TASKS = 20;
const MAX_WIDGET_TAG_TASKS = 20;
const MAX_WIDGET_OVERDUE_TASKS = 20;
const MAX_WIDGET_ALL_OPEN_TASKS = 40;

export const normalizeWidgetPriority = (
  priority: Task['priority'],
): 1 | 2 | 3 | undefined => {
  if (priority === 3 || priority === 'high') return 3;
  if (priority === 2 || priority === 'medium') return 2;
  if (priority === 1 || priority === 'low') return 1;
  return undefined;
};

const enrichWidgetTask = (
  base: WidgetTask,
  task: Task,
  dayStr: string,
  currentTaskId: string | null,
): WidgetTask => {
  const enriched: WidgetTask = { ...base };
  const dueWithTime =
    typeof task.dueWithTime === 'number' && task.dueWithTime > 0
      ? task.dueWithTime
      : undefined;
  const dueDay =
    !dueWithTime && typeof task.dueDay === 'string' && task.dueDay.length > 0
      ? task.dueDay
      : undefined;
  if (dueWithTime) {
    enriched.dueWithTime = dueWithTime;
    if (!task.isDone && dueWithTime < Date.now()) {
      enriched.isOverdue = true;
    }
  } else if (dueDay) {
    enriched.dueDay = dueDay;
    if (!task.isDone && dueDay < dayStr) {
      enriched.isOverdue = true;
    }
  }
  const priority = normalizeWidgetPriority(task.priority);
  if (priority) {
    enriched.priority = priority;
  }
  if (Array.isArray(task.tagIds) && task.tagIds.length > 0) {
    enriched.tagIds = task.tagIds.slice(0, 5);
  }
  if (currentTaskId && task.id === currentTaskId) {
    enriched.isRunning = true;
  }
  return enriched;
};

/**
 * Done tasks per project kept for the native tap grace (see selectWidgetData).
 * Covers several checkbox taps within the five seconds; more would only be
 * filtered out natively on every push.
 */
const MAX_WIDGET_PROJECT_DONE_TASKS = 5;

/**
 * Projects today's tasks, plus the tasks of every project a widget can be
 * pointed at (#9518), into the exact `widget_data` blob shape, so downstream
 * consumers get referential stability from the selector memoization and cheap
 * change detection via JSON comparison in WidgetDataService.
 *
 * A project list holds up to 20 open tasks in the project's own order (list, then
 * backlog), plus its few most recently done tasks in their place. Native shows a
 * done task only for five seconds after the widget's own checkbox tap on it, by
 * local tap time (WidgetData.PROJECT_DONE_TASK_GRACE_MS). Such a task is among the
 * newest done, so keeping those lets the row stay checked through the push that
 * applies the tap. Done tasks never count against the 20 open rows.
 */
export const selectWidgetData = createSelector(
  selectTodayTaskIds,
  selectTaskEntities,
  selectProjectFeatureState,
  selectUnarchivedVisibleProjects,
  selectTodayStr,
  selectStartOfNextDayDiffMs,
  selectCurrentTaskId,
  selectLaterTodayStructure,
  selectSectionsByContextIdMap,
  selectWidgetNextDayPlans,
  (
    todayTaskIds,
    taskEntities,
    projectState,
    visibleProjects,
    dayStr,
    startOfNextDayDiffMs,
    currentTaskId,
    laterTodayStructure,
    sectionsByContextId,
    nextDayPlans,
  ): WidgetData => {
    const tasks: WidgetTask[] = [];
    const projectColors: { [projectId: string]: string } = {};
    const withProject = (
      widgetTask: WidgetTask,
      projectId?: string | null,
    ): WidgetTask => {
      if (projectId) {
        widgetTask.projectId = projectId;
        const color = projectState.entities[projectId]?.theme?.primary;
        if (color) {
          projectColors[projectId] = color;
        }
      }
      return widgetTask;
    };
    const toWidgetTask = (task: Task): WidgetTask =>
      enrichWidgetTask(
        withProject(
          { id: task.id, title: task.title, isDone: task.isDone },
          task.projectId,
        ),
        task,
        dayStr,
        currentTaskId,
      );

    for (const task of orderTodayTasksLikeTodayScreen(todayTaskIds, taskEntities, {
      laterTodayStructure,
      todaySections: sectionsByContextId.get(TODAY_TAG.id) ?? [],
      endOfTodayTime: getEndOfTodayTime(dayStr, startOfNextDayDiffMs),
    })) {
      tasks.push(toWidgetTask(task));
    }

    const inbox = projectState.entities[INBOX_PROJECT.id];
    const selectableProjects =
      inbox && !inbox.isArchived && !inbox.isHiddenFromMenu
        ? [inbox, ...visibleProjects]
        : visibleProjects;
    const projects: WidgetProject[] = selectableProjects.map((project) => {
      const listed: Task[] = [];
      const done: Task[] = [];
      let openCount = 0;
      for (const taskId of [
        ...(project.taskIds || []),
        ...(project.backlogTaskIds || []),
      ]) {
        const task = taskEntities[taskId];
        if (!task) {
          continue;
        }
        if (task.isDone) {
          done.push(task);
          listed.push(task);
        } else if (openCount < MAX_WIDGET_PROJECT_TASKS) {
          openCount++;
          listed.push(task);
        }
      }
      const recentlyDone = new Set(
        sortDoneTasksByDoneDate(done).slice(0, MAX_WIDGET_PROJECT_DONE_TASKS),
      );
      return {
        id: project.id,
        title: project.title,
        tasks: listed
          .filter((task) => !task.isDone || recentlyDone.has(task))
          .map(toWidgetTask),
      };
    });

    const nextDays: WidgetDay[] = nextDayPlans.map((plan) => {
      const dayTasks = plan.taskIds.flatMap((id) => {
        const task = taskEntities[id];
        return task ? [task] : [];
      });
      // The planner's rule (#8220): a config whose task is already due that day is
      // not listed again; its lastTaskCreationDay can lag behind the task (#7923).
      const coveredRepeatCfgIds = new Set(dayTasks.map((task) => task.repeatCfgId));
      return {
        dayStr: plan.dayStr,
        validUntil: getWidgetValidUntil(plan.dayStr, startOfNextDayDiffMs),
        tasks: [
          ...dayTasks.filter((task) => !task.isDone).map(toWidgetTask),
          ...plan.repeatCfgs
            .filter((cfg) => !coveredRepeatCfgIds.has(cfg.id))
            .map((cfg) =>
              withProject(
                {
                  id: getRepeatableTaskId(cfg.id, plan.dayStr),
                  title: cfg.title as string,
                  isDone: false,
                  isPending: true,
                },
                cfg.projectId,
              ),
            ),
          // As on Today, open tasks (including upcoming repeats) get the first rows.
          ...sortDoneTasksByDoneDate(dayTasks.filter((task) => task.isDone)).map(
            toWidgetTask,
          ),
        ].slice(0, MAX_WIDGET_PROJECT_TASKS),
      };
    });

    return {
      v: 1,
      dayStr,
      validUntil: getWidgetValidUntil(dayStr, startOfNextDayDiffMs),
      tasks,
      projectColors,
      currentTask: buildLocalCurrentTask(currentTaskId, taskEntities),
      projects,
      nextDays,
    };
  },
);

/**
 * Additive widget snapshot adding tag lists, overdue tasks, and all-open tasks
 * for configurable TickTick-style widgets while keeping `selectWidgetData`'s
 * projector signature unchanged for existing unit tests.
 */
export const selectEnrichedWidgetData = createSelector(
  selectWidgetData,
  selectTagFeatureState,
  selectTaskEntities,
  selectCurrentTaskId,
  (base, tagState, taskEntities, currentTaskId): WidgetData => {
    const toTask = (task: Task): WidgetTask =>
      enrichWidgetTask(
        {
          id: task.id,
          title: task.title,
          isDone: task.isDone,
          ...(task.projectId ? { projectId: task.projectId } : {}),
        },
        task,
        base.dayStr,
        currentTaskId,
      );

    const tagColors: { [tagId: string]: string } = {};
    const tags: WidgetTag[] = [];
    for (const id of tagState.ids as string[]) {
      if (id === TODAY_TAG.id) continue;
      const tag = tagState.entities[id];
      if (!tag) continue;
      const color = tag.theme?.primary || tag.color || undefined;
      if (color) {
        tagColors[tag.id] = color;
      }
      const tagTasks: WidgetTask[] = [];
      for (const taskId of tag.taskIds || []) {
        const task = taskEntities[taskId];
        if (!task || task.isDone) continue;
        tagTasks.push(toTask(task));
        if (tagTasks.length >= MAX_WIDGET_TAG_TASKS) break;
      }
      tags.push({
        id: tag.id,
        title: tag.title,
        ...(color ? { color } : {}),
        tasks: tagTasks,
      });
    }

    const overdueTasks: WidgetTask[] = [];
    const allOpenTasks: WidgetTask[] = [];
    for (const task of Object.values(taskEntities)) {
      if (!task || task.isDone || task.parentId) continue;
      const wTask = toTask(task);
      if (wTask.isOverdue && overdueTasks.length < MAX_WIDGET_OVERDUE_TASKS) {
        overdueTasks.push(wTask);
      }
      if (allOpenTasks.length < MAX_WIDGET_ALL_OPEN_TASKS) {
        allOpenTasks.push(wTask);
      }
    }

    return {
      ...base,
      ...(tags.length ? { tags } : {}),
      ...(Object.keys(tagColors).length ? { tagColors } : {}),
      ...(overdueTasks.length ? { overdueTasks } : {}),
      ...(allOpenTasks.length ? { allOpenTasks } : {}),
    };
  },
);
