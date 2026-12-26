import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { AppStateSnapshot } from '../core/types/backup.types';
import {
  ActionType,
  EntityType,
  Operation,
  OpType,
  VectorClock,
} from '../core/operation.types';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';
import { ArchiveModel } from '../../features/time-tracking/time-tracking.model';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { ProjectSyncScope } from './scoped-project-reconciliation';

export interface ScopeRevisionDiff {
  fromRevision: number;
  toRevision: number;
  addedProjectIds: string[];
  removedProjectIds: string[];
  retainedProjectIds: string[];
  addedPluginIds: string[];
  removedPluginIds: string[];
  retainedPluginIds: string[];
}

export interface TargetScopeRemovalPlan {
  operations: Operation[];
  archiveYoung: ArchiveModel;
  archiveOld: ArchiveModel;
  removedProjectIds: string[];
  removedPluginIds: string[];
  vectorClock: VectorClock;
}

const sortUnique = (ids: readonly string[] | undefined): string[] =>
  [...new Set(ids ?? [])].sort();

const matchesPluginId = (entryId: string, pluginId: string): boolean =>
  entryId === pluginId || entryId.startsWith(`${pluginId}:`);

/** Compute the exact deterministic diff between two revisions of the same target. */
export const computeScopeRevisionDiff = (
  previous: ProjectSyncScope,
  next: ProjectSyncScope,
): ScopeRevisionDiff => {
  if (previous.targetId !== next.targetId) {
    throw new Error('Scope revision diff requires the same targetId');
  }
  if (next.revision <= previous.revision) {
    throw new Error('Next scope revision must be greater than previous revision');
  }
  const prevProjects = new Set(previous.projectIds);
  const nextProjects = new Set(next.projectIds);
  const prevPlugins = new Set(previous.pluginIds ?? []);
  const nextPlugins = new Set(next.pluginIds ?? []);

  return {
    fromRevision: previous.revision,
    toRevision: next.revision,
    addedProjectIds: sortUnique(next.projectIds.filter((id) => !prevProjects.has(id))),
    removedProjectIds: sortUnique(previous.projectIds.filter((id) => !nextProjects.has(id))),
    retainedProjectIds: sortUnique(next.projectIds.filter((id) => prevProjects.has(id))),
    addedPluginIds: sortUnique((next.pluginIds ?? []).filter((id) => !prevPlugins.has(id))),
    removedPluginIds: sortUnique(
      (previous.pluginIds ?? []).filter((id) => !nextPlugins.has(id)),
    ),
    retainedPluginIds: sortUnique(
      (next.pluginIds ?? []).filter((id) => prevPlugins.has(id)),
    ),
  };
};

const stripProjectsFromArchive = (
  archive: ArchiveModel,
  removedProjects: ReadonlySet<string>,
): ArchiveModel => {
  const ids = archive.task.ids.filter((id) => {
    const task = archive.task.entities[id];
    return !!task && !removedProjects.has(task.projectId);
  });
  const entities = Object.fromEntries(ids.map((id) => [id, archive.task.entities[id]]));
  const project = Object.fromEntries(
    Object.entries(archive.timeTracking.project).filter(
      ([projectId]) => !removedProjects.has(projectId),
    ),
  );
  return {
    ...archive,
    task: { ids, entities },
    timeTracking: {
      ...archive.timeTracking,
      project,
    },
  };
};

/** Build target-side-only removal operations for projects and plugins removed from
 * a target scope. Never call this on the owning source profile — it is only for a
 * paired target applying a confirmed scope reduction before re-baselining. */
export const planTargetScopeRemoval = (
  current: AppStateSnapshot,
  previous: ProjectSyncScope,
  next: ProjectSyncScope,
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
): TargetScopeRemovalPlan => {
  const diff = computeScopeRevisionDiff(previous, next);
  const state: AppDataComplete = withDefaultModelSlices(current);
  const removedProjects = new Set(diff.removedProjectIds);
  const retainedProjects = new Set(diff.retainedProjectIds);

  for (const id of removedProjects) {
    if (retainedProjects.has(id)) {
      throw new Error('Project cannot be both removed and retained');
    }
  }

  const operations: Operation[] = [];
  let clock = vectorClock;
  const push = (
    entityType: EntityType,
    actionType: ActionType,
    opType: OpType,
    entityId: string,
    payload: unknown,
  ): void => {
    clock = incrementVectorClock(clock, clientId);
    operations.push({
      id: uuidv7(),
      actionType,
      opType,
      entityType,
      entityId,
      payload,
      clientId,
      vectorClock: clock,
      timestamp,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
  };

  for (const projectId of diff.removedProjectIds) {
    const project = state.project.entities[projectId];
    if (!project) continue;
    const allTaskIds = Object.values(state.task.entities)
      .filter((task) => !!task && task.projectId === projectId)
      .map((task) => task!.id);
    const noteIds = Object.values(state.note.entities)
      .filter((note) => !!note && note.projectId === projectId)
      .map((note) => note!.id);
    for (const section of Object.values(state.section.entities)) {
      if (
        section &&
        section.contextType === WorkContextType.PROJECT &&
        section.contextId === projectId
      ) {
        push('SECTION', ActionType.SECTION_DELETE, OpType.Delete, section.id, {
          id: section.id,
        });
      }
    }
    push(
      'PROJECT',
      ActionType.TASK_SHARED_DELETE_PROJECT,
      OpType.Delete,
      projectId,
      {
        projectId,
        noteIds,
        allTaskIds,
      },
    );
  }

  // Only remove plugin records that match a dropped plugin ID and do NOT match a retained one.
  const isDroppedPlugin = (entryId: string): boolean =>
    diff.removedPluginIds.some((pid) => matchesPluginId(entryId, pid)) &&
    !diff.retainedPluginIds.some((pid) => matchesPluginId(entryId, pid));

  for (const entry of state.pluginUserData ?? []) {
    if (entry && typeof entry.id === 'string' && isDroppedPlugin(entry.id)) {
      push(
        'PLUGIN_USER_DATA',
        ActionType.PLUGIN_DELETE_USER_DATA,
        OpType.Delete,
        entry.id,
        { pluginId: entry.id },
      );
    }
  }
  for (const entry of state.pluginMetadata ?? []) {
    if (entry && typeof entry.id === 'string' && isDroppedPlugin(entry.id)) {
      push(
        'PLUGIN_METADATA',
        ActionType.PLUGIN_DELETE_METADATA,
        OpType.Delete,
        entry.id,
        { pluginId: entry.id },
      );
    }
  }

  return {
    operations,
    archiveYoung: stripProjectsFromArchive(state.archiveYoung, removedProjects),
    archiveOld: stripProjectsFromArchive(state.archiveOld, removedProjects),
    removedProjectIds: diff.removedProjectIds,
    removedPluginIds: diff.removedPluginIds,
    vectorClock: clock,
  };
};
