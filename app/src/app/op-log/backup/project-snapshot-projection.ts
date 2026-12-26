import { EntityState } from '@ngrx/entity';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { AppStateSnapshot } from '../core/types/backup.types';
import {
  ArchiveModel,
  TimeTrackingState,
} from '../../features/time-tracking/time-tracking.model';
import { Task } from '../../features/tasks/task.model';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { TODAY_TAG } from '../../features/tag/tag.const';

type StringEntityState<T> = EntityState<T> & { ids: string[] };

const selectEntities = <T>(
  state: EntityState<T>,
  predicate: (entity: T) => boolean,
): StringEntityState<T> => {
  const ids = state.ids.filter((id): id is string => {
    const entity = state.entities[id];
    return typeof id === 'string' && entity !== undefined && predicate(entity);
  });
  return {
    ids,
    entities: Object.fromEntries(ids.map((id) => [id, state.entities[id]])),
  };
};

/** Build a detached project-only snapshot. Target transport is deliberately gated separately. */
const matchesSelectedPlugin = (
  id: string,
  selectedPlugins: ReadonlySet<string>,
): boolean => {
  if (selectedPlugins.has(id)) return true;
  const separator = id.indexOf(':');
  return separator > 0 && selectedPlugins.has(id.slice(0, separator));
};

export const projectSnapshotForScope = (
  snapshot: AppStateSnapshot,
  projectIds: readonly string[],
  pluginIds: readonly string[] = [],
): AppDataComplete => {
  const source = withDefaultModelSlices(snapshot);
  const defaults = withDefaultModelSlices({});
  const selected = new Set(projectIds);
  const selectedPlugins = new Set(pluginIds);
  const projects = selectEntities(source.project, (project) => selected.has(project.id));
  const liveTasks = selectEntities(source.task, (task) => selected.has(task.projectId));
  const youngTasks = selectEntities(source.archiveYoung.task, (task) =>
    selected.has(task.projectId),
  );
  const oldTasks = selectEntities(source.archiveOld.task, (task) =>
    selected.has(task.projectId),
  );
  const taskIds = new Set([...liveTasks.ids, ...youngTasks.ids, ...oldTasks.ids]);
  const liveIds = new Set(liveTasks.ids);
  const filterLive = (ids: readonly string[]): string[] =>
    ids.filter((id) => liveIds.has(id));
  const filterTasks = (ids: readonly string[]): string[] =>
    ids.filter((id) => taskIds.has(id));
  const notes = selectEntities(
    source.note,
    (note) => note.projectId !== null && selected.has(note.projectId),
  );
  const noteIds = new Set(notes.ids);
  const repeats = selectEntities(
    source.taskRepeatCfg,
    (repeat) => repeat.projectId !== null && selected.has(repeat.projectId),
  );
  const repeatIds = new Set(repeats.ids);
  const tagIds = new Set<string>([TODAY_TAG.id]);
  for (const task of [
    ...Object.values(liveTasks.entities),
    ...Object.values(youngTasks.entities),
    ...Object.values(oldTasks.entities),
  ]) {
    task?.tagIds.forEach((id) => tagIds.add(id));
  }
  for (const repeat of Object.values(repeats.entities)) {
    repeat?.tagIds.forEach((id) => tagIds.add(id));
  }
  const tags = selectEntities(source.tag, (tag) => tagIds.has(tag.id));
  const cleanTask = (task: Task): Task => ({
    ...task,
    subTaskIds: filterTasks(task.subTaskIds),
    ...(task.parentId && !taskIds.has(task.parentId) ? { parentId: undefined } : {}),
    ...(task.archivedParentId && !taskIds.has(task.archivedParentId)
      ? { archivedParentId: undefined }
      : {}),
    ...(task.repeatCfgId && !repeatIds.has(task.repeatCfgId)
      ? { repeatCfgId: undefined }
      : {}),
  });
  const mapEntities = <T>(
    state: StringEntityState<T>,
    map: (entity: T) => T,
  ): StringEntityState<T> => ({
    ids: state.ids,
    entities: Object.fromEntries(
      Object.entries(state.entities).map(([id, entity]) => [
        id,
        entity === undefined ? undefined : map(entity),
      ]),
    ),
  });
  const projectTime = (time: TimeTrackingState): TimeTrackingState => ({
    project: Object.fromEntries(
      Object.entries(time.project).filter(([id]) => selected.has(id)),
    ),
    // Shared tag totals can include time from excluded projects.
    tag: {},
  });
  const archive = (data: ArchiveModel, tasks: StringEntityState<Task>): ArchiveModel => ({
    task: mapEntities(tasks, cleanTask),
    timeTracking: projectTime(data.timeTracking),
    lastTimeTrackingFlush: data.lastTimeTrackingFlush,
  });
  const sections = selectEntities(source.section, (section) =>
    section.contextType === WorkContextType.PROJECT
      ? selected.has(section.contextId)
      : tagIds.has(section.contextId),
  );

  return structuredClone({
    ...defaults,
    project: mapEntities(projects, (project) => ({
      ...project,
      ...(project.issueIntegrationCfgs ? { issueIntegrationCfgs: undefined } : {}),
      taskIds: filterLive(project.taskIds),
      backlogTaskIds: filterLive(project.backlogTaskIds),
      noteIds: project.noteIds.filter((id) => noteIds.has(id)),
    })),
    task: {
      ...defaults.task,
      ...mapEntities(liveTasks, cleanTask),
      isDataLoaded: source.task.isDataLoaded,
    },
    note: {
      ...defaults.note,
      ...notes,
      todayOrder: (source.note.todayOrder ?? []).filter((id) => noteIds.has(id)),
    },
    tag: mapEntities(tags, (tag) => ({ ...tag, taskIds: filterLive(tag.taskIds) })),
    taskRepeatCfg: mapEntities(repeats, (repeat) => ({
      ...repeat,
      ...(repeat.parentTaskId && !liveIds.has(repeat.parentTaskId)
        ? { parentTaskId: undefined }
        : {}),
    })),
    section: {
      ...mapEntities(sections, (section) => ({
        ...section,
        taskIds: filterLive(section.taskIds),
      })),
    },
    reminders: Array.isArray(source.reminders)
      ? source.reminders.filter((reminder) =>
          reminder.type === 'TASK'
            ? liveIds.has(reminder.relatedId)
            : noteIds.has(reminder.relatedId),
        )
      : [],
    planner: {
      ...defaults.planner,
      days: Object.fromEntries(
        Object.entries(source.planner.days)
          .map(([day, ids]) => [day, filterLive(ids)])
          .filter(([, ids]) => ids.length > 0),
      ),
    },
    timeTracking: projectTime(source.timeTracking),
    pluginUserData: Array.isArray(source.pluginUserData)
      ? source.pluginUserData.filter(
          (entry) =>
            entry &&
            typeof entry.id === 'string' &&
            matchesSelectedPlugin(entry.id, selectedPlugins),
        )
      : [],
    pluginMetadata: Array.isArray(source.pluginMetadata)
      ? source.pluginMetadata.filter(
          (entry) =>
            entry &&
            typeof entry.id === 'string' &&
            matchesSelectedPlugin(entry.id, selectedPlugins),
        )
      : [],
    archiveYoung: archive(source.archiveYoung, youngTasks),
    archiveOld: archive(source.archiveOld, oldTasks),
  });
};
