import { deepEqual } from '@sp/sync-core';
import { createIs } from 'typia';
import { AppStateSnapshot } from '../core/types/backup.types';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import {
  createScopedProjectChangeBatch,
  omitCompletedPlannerEntries,
  ProjectSyncScope,
  ScopedConflictError,
  ScopedConflictItem,
  ScopedConflictResolution,
  scopedFieldNames,
} from './scoped-project-reconciliation';
import {
  buildScopedPluginChanges,
  planScopedPluginOperations,
} from './scoped-plugin-data';
import { validateScopedTaskSnapshot } from './scoped-task-structure';
import {
  ActionType,
  EntityType,
  Operation,
  OpType,
  VectorClock,
} from '../core/operation.types';
import { createLWWUpdateOp } from './lww-update-op.util';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';
import { Project } from '../../features/project/project.model';
import { Task } from '../../features/tasks/task.model';
import { Tag } from '../../features/tag/tag.model';
import { TODAY_TAG } from '../../features/tag/tag.const';
import { Note } from '../../features/note/note.model';
import { Section } from '../../features/section/section.model';
import { TaskRepeatCfg } from '../../features/task-repeat-cfg/task-repeat-cfg.model';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { ArchiveModel } from '../../features/time-tracking/time-tracking.model';
import { isValidEntityId } from '../validation/is-valid-entity-id';
import {
  LegacyTaskReminder,
  migrateLegacyTaskRemindersIntoTasks,
} from '../../features/reminder/migrate-legacy-task-reminders.util';

const isProject = createIs<Project>();
const isTask = createIs<Task>();
const isTag = createIs<Tag>();
const isNote = createIs<Note>();
const isSection = createIs<Section>();
const isRepeat = createIs<TaskRepeatCfg>();

const same = (a: unknown, b: unknown): boolean =>
  deepEqual(JSON.parse(JSON.stringify(a ?? null)), JSON.parse(JSON.stringify(b ?? null)));
const without = (entity: object, fields: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entity).filter(([key]) => !fields.includes(key)));
const assertSame = (a: unknown, b: unknown): void => {
  if (!same(a, b)) throw new Error('Initial sync conflicts with existing selected data');
};
const subset = (current: readonly string[], expected: readonly string[]): void => {
  if (current.some((id) => !expected.includes(id)))
    throw new Error('Initial sync would replace existing selected data');
};
const selectedList = (
  current: readonly string[],
  incoming: readonly string[],
  selected: Set<string>,
): string[] => [...current.filter((id) => !selected.has(id)), ...incoming];

const assertEntity = <T extends { id: string }>(
  entity: T | undefined,
  id: string,
  validate: (value: unknown) => boolean,
): T => {
  if (
    !entity ||
    entity.id !== id ||
    !isValidEntityId(id) ||
    Object.hasOwn(Object.prototype, id) ||
    !validate(entity)
  )
    throw new Error('Invalid entity in initial project snapshot');
  return entity;
};

/** Migrate legacy TASK reminders in the selected scope onto task.remindAt.
 * Modern Super Productivity stores task reminders directly on task fields and
 * has no incremental reducer action for the legacy reminders[] array. */
export const normalizeBootstrapReminders = (
  scope: ProjectSyncScope,
  snapshot: AppStateSnapshot,
): AppDataComplete => {
  const clone = structuredClone(withDefaultModelSlices(snapshot));
  if (!Array.isArray(clone.reminders) || clone.reminders.length === 0) {
    clone.reminders = [];
    return clone;
  }
  const selected = new Set(scope.projectIds);
  const selectedTaskIds = new Set(
    Object.values(clone.task.entities)
      .filter((task) => !!task && selected.has(task.projectId))
      .map((task) => task!.id),
  );
  const selectedNoteIds = new Set(
    Object.values(clone.note.entities)
      .filter((note) => !!note && note.projectId !== null && selected.has(note.projectId))
      .map((note) => note!.id),
  );
  const taskReminders: LegacyTaskReminder[] = [];
  for (const reminder of clone.reminders as Array<Record<string, unknown>>) {
    if (!reminder || typeof reminder !== 'object') {
      throw new Error('Invalid reminder entry in initial project snapshot');
    }
    const type = reminder['type'];
    const relatedId = reminder['relatedId'];
    if (type === 'NOTE') {
      if (typeof relatedId === 'string' && selectedNoteIds.has(relatedId)) {
        const note = clone.note.entities[relatedId];
        const noteLabel = note?.id
          ? `note "${note.content.slice(0, 40).trim() || relatedId}" (${relatedId})`
          : `note ${relatedId}`;
        throw new Error(
          `Initial note reminder reconciliation is not supported for ${noteLabel}`,
        );
      }
      continue;
    }
    if (
      type === 'TASK' &&
      typeof reminder['id'] === 'string' &&
      typeof relatedId === 'string' &&
      typeof reminder['remindAt'] === 'number'
    ) {
      if (selectedTaskIds.has(relatedId)) {
        taskReminders.push({
          id: reminder['id'],
          type: 'TASK',
          relatedId,
          remindAt: reminder['remindAt'],
        });
      }
      continue;
    }
    throw new Error('Invalid reminder entry in initial project snapshot');
  }
  if (taskReminders.length) {
    migrateLegacyTaskRemindersIntoTasks(clone.task, taskReminders);
  }
  clone.reminders = [];
  return clone;
};

/** The snapshot sent by one endpoint is the only initial source. Reject an
 * accidental full-profile upload or an incomplete selection before planning. */
export const validateInitialProjection = (
  scope: ProjectSyncScope,
  snapshot: AppStateSnapshot,
): AppDataComplete => {
  const normalized = normalizeBootstrapReminders(scope, snapshot);
  const projected = projectSnapshotForScope(
    normalized,
    scope.projectIds,
    scope.pluginIds ?? [],
  );
  if (
    !scope.projectIds.length ||
    projected.project.ids.length !== scope.projectIds.length ||
    !same(projected, normalized)
  )
    throw new Error('Initial snapshot exceeds or does not contain the selected scope');
  validateScopedTaskSnapshot(projected, scope.projectIds);
  return projected;
};

const comparable = (data: AppDataComplete): AppDataComplete => {
  const copy = structuredClone(data);
  omitCompletedPlannerEntries(copy);
  for (const state of [
    copy.task,
    copy.project,
    copy.note,
    copy.tag,
    copy.section,
    copy.taskRepeatCfg,
    copy.archiveYoung.task,
    copy.archiveOld.task,
  ]) {
    state.ids.sort();
    for (const entity of Object.values(state.entities))
      if (entity) delete (entity as Record<string, unknown>)['modified'];
  }
  // Each installation creates its own virtual Today tag.
  const today = copy.tag.entities[TODAY_TAG.id];
  if (today) copy.tag.entities[TODAY_TAG.id] = { ...today, created: 0 };
  copy.archiveYoung.lastTimeTrackingFlush = 0;
  copy.archiveOld.lastTimeTrackingFlush = 0;
  copy.task.isDataLoaded = true;
  return copy;
};

export const initialProjectionMatches = (
  scope: ProjectSyncScope,
  snapshot: AppStateSnapshot,
  expected: AppStateSnapshot,
): boolean =>
  same(
    comparable(
      projectSnapshotForScope(
        normalizeBootstrapReminders(scope, snapshot),
        scope.projectIds,
        scope.pluginIds ?? [],
      ),
    ),
    comparable(
      projectSnapshotForScope(
        normalizeBootstrapReminders(scope, expected),
        scope.projectIds,
        scope.pluginIds ?? [],
      ),
    ),
  );

const mergeArchive = (
  current: ArchiveModel,
  incoming: ArchiveModel,
  selected: Set<string>,
): ArchiveModel => {
  const result = structuredClone(current);
  for (const id of current.task.ids) {
    const entity = current.task.entities[id];
    if (entity && selected.has(entity.projectId) && !incoming.task.entities[id])
      throw new Error('Initial sync would replace archived selected data');
  }
  for (const id of incoming.task.ids) {
    const entity = assertEntity(incoming.task.entities[id], id, isTask);
    const existing = current.task.entities[id];
    if (existing)
      assertSame(without(existing, ['modified']), without(entity, ['modified']));
    else {
      result.task.ids.push(id);
      result.task.entities[id] = entity;
    }
  }
  for (const id of selected) {
    const existing = current.timeTracking.project[id];
    const source = incoming.timeTracking.project[id];
    if (existing && Object.keys(existing).length) assertSame(existing, source);
    else if (source) result.timeTracking.project[id] = source;
  }
  return result;
};

export interface ScopedBootstrapPlan {
  operations: Operation[];
  expected: AppDataComplete;
  archiveYoung: ArchiveModel;
  archiveOld: ArchiveModel;
}

/** Only resolve differences inside the authorized projection. IDs belonging to
 * another project still go through the strict identity checks below. */
const resolveOverlap = (
  source: AppDataComplete,
  local: AppDataComplete,
  choice?: ScopedConflictResolution,
): void => {
  const conflicts: ScopedConflictItem[] = [];
  const today = source.tag.entities[TODAY_TAG.id];
  const localToday = local.tag.entities[TODAY_TAG.id];
  if (today && localToday && !same(today.theme, localToday.theme)) {
    conflicts.push({
      entity: 'tag',
      id: TODAY_TAG.id,
      title: localToday.title,
      field: 'theme',
      base: null,
      local: 'Local theme',
      remote: 'Remote theme',
    });
    if (choice === 'USE_LOCAL') {
      source.tag.entities[TODAY_TAG.id] = { ...today, theme: localToday.theme };
    }
  }
  for (const entity of ['project', 'task', 'note'] as const) {
    for (const id of source[entity].ids) {
      if (typeof id !== 'string') throw new Error('Invalid initial entity identity');
      const incoming = source[entity].entities[id] as Record<string, unknown>;
      const existing = local[entity].entities[id] as Record<string, unknown> | undefined;
      if (!existing) continue;
      for (const field of scopedFieldNames(entity)) {
        if (same(existing[field], incoming[field])) continue;
        conflicts.push({
          entity,
          id,
          field,
          base: null,
          local: 'Local',
          remote: 'Remote',
          title: String(existing['title'] ?? existing['content'] ?? id).slice(0, 48),
          localModified: Number(existing['modified']) || undefined,
          remoteModified: Number(incoming['modified']) || undefined,
        });
        if (choice === 'USE_LOCAL') incoming[field] = existing[field];
      }
    }
  }
  // The sender's first snapshot is immutable. A task created independently on
  // the receiver is an addition, even if the sender has already staged its copy.
  const extra = new Set(local.task.ids.filter((id) => !source.task.entities[id]));
  if (extra.size) {
    // Preserve the receiver's insertion position when the shared order agrees.
    // Otherwise keep the incoming order and add only the independent tasks.
    const mergeOrder = (incoming: string[], existing: string[]): string[] =>
      same(
        incoming,
        existing.filter((id) => !extra.has(id)),
      )
        ? [...existing]
        : [...incoming, ...existing.filter((id) => extra.has(id))];
    for (const id of extra) {
      source.task.ids.push(id);
      source.task.entities[id] = local.task.entities[id];
    }
    for (const id of local.project.ids) {
      const existing = local.project.entities[id]!;
      const project = source.project.entities[id]!;
      source.project.entities[id] = {
        ...project,
        taskIds: mergeOrder(project.taskIds, existing.taskIds),
        backlogTaskIds: mergeOrder(project.backlogTaskIds, existing.backlogTaskIds),
      };
    }
    for (const id of local.task.ids) {
      const task = source.task.entities[id]!;
      if (!extra.has(id))
        source.task.entities[id] = {
          ...task,
          subTaskIds: mergeOrder(task.subTaskIds, local.task.entities[id]!.subTaskIds),
        };
    }
    for (const id of local.tag.ids as string[]) {
      const existing = local.tag.entities[id]!;
      if (!existing.taskIds.some((taskId) => extra.has(taskId))) continue;
      const tag = source.tag.entities[id];
      if (!tag) source.tag.ids = [...(source.tag.ids as string[]), id];
      source.tag.entities[id] = {
        ...(tag ?? existing),
        taskIds: mergeOrder(tag?.taskIds ?? [], existing.taskIds),
      };
    }
    for (const [day, ids] of Object.entries(local.planner.days)) {
      if (ids.some((id) => extra.has(id))) {
        source.planner.days[day] = mergeOrder(source.planner.days[day] ?? [], ids);
      }
    }
  }
  const mergePluginRecords = <T extends { id: string }>(
    records: T[],
    current: T[],
    field: string,
  ): void => {
    for (const record of current) {
      const index = records.findIndex((item) => item.id === record.id);
      if (same(records[index], record)) continue;
      conflicts.push({
        entity: 'project',
        id: record.id,
        title: record.id,
        field,
        base: null,
        local: 'Local',
        remote: index < 0 ? 'Missing' : 'Remote',
      });
      if (choice === 'USE_LOCAL') {
        if (index < 0) records.push(record);
        else records[index] = record;
      }
    }
  };
  mergePluginRecords(source.pluginUserData!, local.pluginUserData!, 'add-on data');
  mergePluginRecords(source.pluginMetadata!, local.pluginMetadata!, 'add-on settings');
  if (!choice && conflicts.length) throw new ScopedConflictError(conflicts);
};

export const planScopedProjectBootstrap = (
  scope: ProjectSyncScope,
  snapshot: AppStateSnapshot,
  current: AppStateSnapshot,
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
  choice?: ScopedConflictResolution,
): ScopedBootstrapPlan => {
  const source = validateInitialProjection(scope, snapshot);
  const local = normalizeBootstrapReminders(scope, current);
  const localProjection = projectSnapshotForScope(
    local,
    scope.projectIds,
    scope.pluginIds ?? [],
  );
  omitCompletedPlannerEntries(localProjection);
  omitCompletedPlannerEntries(source);
  const hasLocalAdditions = localProjection.task.ids.some(
    (id) => !source.task.entities[id],
  );
  resolveOverlap(source, localProjection, choice);
  if (choice === 'USE_LOCAL' || hasLocalAdditions) {
    // Both journals start at the sender's snapshot. Check that the receiver's
    // choices can be delivered back before applying anything or acknowledging.
    validateInitialProjection(scope, source);
    createScopedProjectChangeBatch(scope, { ...scope, sequence: 0 }, snapshot, source);
  }
  const selected = new Set(scope.projectIds);
  const selectedTasks = new Set([...localProjection.task.ids, ...source.task.ids]);
  const selectedNotes = new Set([...localProjection.note.ids, ...source.note.ids]);
  subset(localProjection.task.ids, source.task.ids);
  subset(localProjection.note.ids, source.note.ids);
  subset(
    localProjection.taskRepeatCfg.ids as string[],
    source.taskRepeatCfg.ids as string[],
  );
  subset(localProjection.section.ids, source.section.ids);
  const operations: Operation[] = [];
  let clock = vectorClock;
  const add = (
    entityType: EntityType,
    actionType: ActionType,
    id: string,
    payload: unknown,
    opType = OpType.Create,
  ): void => {
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType,
      opType,
      entityType,
      entityId: id,
      payload,
      clientId,
      vectorClock: clock,
      timestamp,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  };
  const patch = (entityType: EntityType, id: string, payload: object): void => {
    clock = incrementVectorClock(clock, clientId);
    operations.push(
      createLWWUpdateOp(
        entityType,
        id,
        payload,
        clientId,
        clock,
        timestamp,
        'patch',
        entityType === 'TASK' ? [] : undefined,
        true,
      ),
    );
  };

  const ENTITY_TYPES = { project: 'PROJECT', task: 'TASK', note: 'NOTE' } as const;
  const resolveFields = (
    entity: 'project' | 'task' | 'note',
    original: object,
    incoming: object,
    id: string,
  ): object => {
    if (choice !== 'USE_REMOTE') return original;
    const changes: Record<string, unknown> = {};
    const previous = original as Record<string, unknown>;
    const next = incoming as Record<string, unknown>;
    for (const field of scopedFieldNames(entity)) {
      if (!same(previous[field], next[field])) changes[field] = next[field];
    }
    if (Object.keys(changes).length) patch(ENTITY_TYPES[entity], id, changes);
    return { ...original, ...changes };
  };
  for (const id of source.project.ids as string[]) {
    const project = assertEntity(source.project.entities[id], id, isProject);
    const existing = local.project.entities[id];
    if (existing) {
      assertSame(
        without(resolveFields('project', existing, project, id), [
          'taskIds',
          'backlogTaskIds',
          'noteIds',
          'modified',
          'issueIntegrationCfgs',
        ]),
        without(project, [
          'taskIds',
          'backlogTaskIds',
          'noteIds',
          'modified',
          'issueIntegrationCfgs',
        ]),
      );
      subset(
        [...existing.taskIds, ...existing.backlogTaskIds],
        [...project.taskIds, ...project.backlogTaskIds],
      );
      subset(existing.noteIds, project.noteIds);
    } else
      add('PROJECT', ActionType.PROJECT_ADD, id, {
        project: { ...project, taskIds: [], backlogTaskIds: [], noteIds: [] },
      });
  }
  for (const id of source.tag.ids as string[]) {
    const tag = assertEntity(source.tag.entities[id], id, isTag);
    const existing = local.tag.entities[id];
    if (existing) {
      const ignored =
        id === TODAY_TAG.id
          ? ['taskIds', 'modified', 'created', 'theme']
          : ['taskIds', 'modified'];
      assertSame(without(existing, ignored), without(tag, ignored));
      if (
        id === TODAY_TAG.id &&
        choice === 'USE_REMOTE' &&
        !same(existing.theme, tag.theme)
      ) {
        patch('TAG', id, { theme: tag.theme });
      }
    } else add('TAG', ActionType.TAG_ADD, id, { tag: { ...tag, taskIds: [] } });
  }
  for (const id of source.taskRepeatCfg.ids as string[]) {
    const repeat = assertEntity(source.taskRepeatCfg.entities[id], id, isRepeat);
    const existing = local.taskRepeatCfg.entities[id];
    if (existing) assertSame(existing, repeat);
    else
      add('TASK_REPEAT_CFG', ActionType.REPEAT_CFG_UPSERT, id, { taskRepeatCfg: repeat });
  }

  const roots = (source.project.ids as string[]).flatMap((id) => [
    ...source.project.entities[id]!.taskIds,
    ...source.project.entities[id]!.backlogTaskIds,
  ]);
  const stack = [...roots].reverse();
  while (stack.length) {
    const id = stack.pop()!;
    const task = assertEntity(source.task.entities[id], id, isTask);
    if (task.issueProviderId || task.issueId || task.issueType || task.reminderId) {
      const reasons = [
        task.issueProviderId || task.issueId || task.issueType
          ? 'external issue metadata'
          : '',
        task.reminderId ? 'legacy reminder' : '',
      ]
        .filter(Boolean)
        .join(' and ');
      const label = task.title?.trim() ? `"${task.title.trim()}" (${id})` : id;
      throw new Error(`Initial task ${label} has unsupported ${reasons}`);
    }
    if (local.archiveYoung.task.entities[id] || local.archiveOld.task.entities[id])
      throw new Error('Initial task identity collides with an archive');
    const existing = local.task.entities[id];
    if (existing) {
      assertSame(
        without(resolveFields('task', existing, task, id), ['subTaskIds', 'modified']),
        without(task, ['subTaskIds', 'modified']),
      );
      subset(existing.subTaskIds, task.subTaskIds);
    } else
      add('TASK', ActionType.TASK_SHARED_ADD, id, {
        task: { ...task, subTaskIds: [] },
        workContextId: task.projectId,
        workContextType: WorkContextType.PROJECT,
        isAddToBacklog:
          source.project.entities[task.projectId]!.backlogTaskIds.includes(id),
        isAddToBottom: true,
        isIgnoreShortSyntax: true,
      });
    stack.push(...[...task.subTaskIds].reverse());
  }
  for (const id of source.note.ids.slice().reverse()) {
    const note = assertEntity(source.note.entities[id], id, isNote);
    const existing = local.note.entities[id];
    if (existing)
      assertSame(
        without(resolveFields('note', existing, note, id), ['modified']),
        without(note, ['modified']),
      );
    else add('NOTE', ActionType.NOTE_ADD, id, { note, isPreventFocus: true });
  }
  for (const id of source.task.ids) {
    const task = source.task.entities[id]!;
    if (!same(local.task.entities[id]?.subTaskIds ?? [], task.subTaskIds))
      patch('TASK', id, { subTaskIds: task.subTaskIds });
  }
  for (const id of source.project.ids as string[]) {
    const project = source.project.entities[id]!;
    const old = local.project.entities[id];
    if (
      !old ||
      !same(
        [old.taskIds, old.backlogTaskIds, old.noteIds],
        [project.taskIds, project.backlogTaskIds, project.noteIds],
      )
    )
      patch('PROJECT', id, {
        taskIds: project.taskIds,
        backlogTaskIds: project.backlogTaskIds,
        noteIds: project.noteIds,
      });
  }
  for (const id of source.tag.ids as string[]) {
    const tag = source.tag.entities[id]!;
    const old = local.tag.entities[id];
    subset(
      (old?.taskIds ?? []).filter((taskId) => selectedTasks.has(taskId)),
      tag.taskIds,
    );
    const merged = selectedList(old?.taskIds ?? [], tag.taskIds, selectedTasks);
    if (!same(old?.taskIds ?? [], merged)) patch('TAG', id, { taskIds: merged });
  }
  for (const id of source.section.ids) {
    const section = assertEntity(source.section.entities[id], id, isSection);
    const existing = local.section.entities[id];
    if (existing) {
      assertSame(
        without(existing, ['taskIds', 'modified']),
        without(section, ['taskIds', 'modified']),
      );
      subset(
        existing.taskIds.filter((taskId) => selectedTasks.has(taskId)),
        section.taskIds,
      );
      const merged = selectedList(existing.taskIds, section.taskIds, selectedTasks);
      if (!same(existing.taskIds, merged)) patch('SECTION', id, { taskIds: merged });
    } else add('SECTION', ActionType.SECTION_ADD, id, { section });
  }
  for (const [day, ids] of Object.entries(source.planner.days)) {
    const currentIds = local.planner.days[day] ?? [];
    const activeIds = localProjection.planner.days[day] ?? [];
    const replaceable = new Set([...activeIds, ...ids]);
    const merged = selectedList(currentIds, ids, replaceable);
    if (!same(merged, local.planner.days[day]))
      add(
        'PLANNER',
        ActionType.PLANNER_UPSERT_DAY,
        day,
        { day, taskIds: merged },
        OpType.Update,
      );
  }
  for (const [day, ids] of Object.entries(localProjection.planner.days))
    subset(ids, source.planner.days[day] ?? []);
  if (source.note.todayOrder.length) {
    const order = selectedList(
      local.note.todayOrder,
      source.note.todayOrder,
      selectedNotes,
    );
    if (!same(local.note.todayOrder, order))
      add(
        'NOTE',
        ActionType.NOTE_UPDATE_ORDER,
        source.note.todayOrder[0],
        { ids: order, activeContextType: WorkContextType.TAG, activeContextId: 'TODAY' },
        OpType.Move,
      );
  }
  for (const [id, days] of Object.entries(source.timeTracking.project)) {
    for (const [date, data] of Object.entries(days)) {
      const old = local.timeTracking.project[id]?.[date];
      if (old) assertSame(old, data);
      else
        add(
          'TIME_TRACKING',
          ActionType.TIME_TRACKING_SYNC_SESSIONS,
          `PROJECT:${id}:${date}`,
          { contextType: 'PROJECT', contextId: id, date, data },
          OpType.Update,
        );
    }
  }
  for (const [id, days] of Object.entries(localProjection.timeTracking.project))
    subset(Object.keys(days), Object.keys(source.timeTracking.project[id] ?? {}));
  for (const id of source.archiveYoung.task.ids)
    if (
      local.task.entities[id] ||
      local.archiveOld.task.entities[id] ||
      source.archiveOld.task.entities[id]
    )
      throw new Error('Initial archive task identity collision');
  const pluginChanges = buildScopedPluginChanges(
    localProjection,
    source,
    scope.pluginIds ?? [],
  );
  if (pluginChanges) {
    operations.push(
      ...planScopedPluginOperations(
        pluginChanges,
        scope.pluginIds ?? [],
        clientId,
        clock,
        timestamp,
      ).operations,
    );
  }
  for (const id of source.archiveOld.task.ids)
    if (local.task.entities[id] || local.archiveYoung.task.entities[id])
      throw new Error('Initial archive task identity collision');
  return {
    operations,
    expected: source,
    archiveYoung: mergeArchive(local.archiveYoung, source.archiveYoung, selected),
    archiveOld: mergeArchive(local.archiveOld, source.archiveOld, selected),
  };
};
