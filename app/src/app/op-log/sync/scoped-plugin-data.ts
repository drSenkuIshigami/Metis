import { deepEqual } from '@sp/sync-core';
import {
  MAX_PLUGIN_DATA_SIZE,
  PluginMetadata,
  PluginUserData,
} from '../../plugins/plugin-persistence.model';
import { AppDataComplete } from '../model/model-config';
import { ActionType, Operation, OpType, VectorClock } from '../core/operation.types';
import { incrementVectorClock } from '../../core/util/vector-clock';
import { CURRENT_SCHEMA_VERSION } from '../persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';

export interface ScopedPluginChangeBatch {
  userDataUpserts: PluginUserData[];
  userDataDeletes: string[];
  metadataUpserts: PluginMetadata[];
  metadataDeletes: string[];
}

export const isAuthorizedPluginKey = (
  id: string,
  pluginIds: readonly string[],
): boolean => {
  if (!id || typeof id !== 'string') return false;
  const selected = new Set(pluginIds);
  if (selected.has(id)) return true;
  const separator = id.indexOf(':');
  return separator > 0 && selected.has(id.slice(0, separator));
};

const validateUserData = (entry: PluginUserData): void => {
  if (
    !entry ||
    typeof entry.id !== 'string' ||
    !entry.id.length ||
    typeof entry.data !== 'string'
  ) {
    throw new Error('Invalid scoped plugin user data entry');
  }
  if (new TextEncoder().encode(entry.data).byteLength > MAX_PLUGIN_DATA_SIZE) {
    throw new Error('Scoped plugin user data exceeds maximum allowed size');
  }
};

const validateMetadata = (entry: PluginMetadata): void => {
  if (
    !entry ||
    typeof entry.id !== 'string' ||
    !entry.id.length ||
    typeof entry.isEnabled !== 'boolean'
  ) {
    throw new Error('Invalid scoped plugin metadata entry');
  }
};

const toMap = <T extends { id: string }>(
  items: readonly T[] | undefined,
  pluginIds: readonly string[],
): Map<string, T> => {
  const map = new Map<string, T>();
  for (const item of items ?? []) {
    if (item && isAuthorizedPluginKey(item.id, pluginIds)) {
      map.set(item.id, item);
    }
  }
  return map;
};

/** Compute strictly authorized plugin user-data and metadata changes. */
export const buildScopedPluginChanges = (
  before: AppDataComplete,
  after: AppDataComplete,
  pluginIds: readonly string[],
): ScopedPluginChangeBatch | undefined => {
  if (!pluginIds.length) return undefined;
  const beforeData = toMap(before.pluginUserData, pluginIds);
  const afterData = toMap(after.pluginUserData, pluginIds);
  const beforeMeta = toMap(before.pluginMetadata, pluginIds);
  const afterMeta = toMap(after.pluginMetadata, pluginIds);

  const userDataUpserts: PluginUserData[] = [];
  const userDataDeletes: string[] = [];
  const metadataUpserts: PluginMetadata[] = [];
  const metadataDeletes: string[] = [];

  for (const [id, entry] of afterData) {
    validateUserData(entry);
    if (!deepEqual(beforeData.get(id), entry)) {
      userDataUpserts.push(structuredClone(entry));
    }
  }
  for (const id of beforeData.keys()) {
    if (!afterData.has(id)) userDataDeletes.push(id);
  }
  for (const [id, entry] of afterMeta) {
    validateMetadata(entry);
    if (!deepEqual(beforeMeta.get(id), entry)) {
      metadataUpserts.push(structuredClone(entry));
    }
  }
  for (const id of beforeMeta.keys()) {
    if (!afterMeta.has(id)) metadataDeletes.push(id);
  }

  if (
    !userDataUpserts.length &&
    !userDataDeletes.length &&
    !metadataUpserts.length &&
    !metadataDeletes.length
  ) {
    return undefined;
  }
  userDataUpserts.sort((a, b) => a.id.localeCompare(b.id));
  userDataDeletes.sort();
  metadataUpserts.sort((a, b) => a.id.localeCompare(b.id));
  metadataDeletes.sort();
  return { userDataUpserts, userDataDeletes, metadataUpserts, metadataDeletes };
};

/** Generate native operation-log entries for validated scoped plugin changes. */
export const planScopedPluginOperations = (
  batch: ScopedPluginChangeBatch,
  pluginIds: readonly string[],
  clientId: string,
  vectorClock: VectorClock,
  timestamp: number,
): { operations: Operation[]; vectorClock: VectorClock } => {
  const operations: Operation[] = [];
  let clock = vectorClock;
  const push = (
    entityType: 'PLUGIN_USER_DATA' | 'PLUGIN_METADATA',
    actionType: ActionType,
    opType: OpType,
    entityId: string,
    payload: unknown,
  ): void => {
    if (!isAuthorizedPluginKey(entityId, pluginIds)) {
      throw new Error('Plugin record is outside the authorized scope');
    }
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

  for (const entry of batch.userDataUpserts) {
    validateUserData(entry);
    push(
      'PLUGIN_USER_DATA',
      ActionType.PLUGIN_UPSERT_USER_DATA,
      OpType.Update,
      entry.id,
      { pluginUserData: structuredClone(entry) },
    );
  }
  for (const id of batch.userDataDeletes) {
    push(
      'PLUGIN_USER_DATA',
      ActionType.PLUGIN_DELETE_USER_DATA,
      OpType.Delete,
      id,
      { pluginId: id },
    );
  }
  for (const entry of batch.metadataUpserts) {
    validateMetadata(entry);
    push(
      'PLUGIN_METADATA',
      ActionType.PLUGIN_UPSERT_METADATA,
      OpType.Update,
      entry.id,
      { pluginMetadata: structuredClone(entry) },
    );
  }
  for (const id of batch.metadataDeletes) {
    push(
      'PLUGIN_METADATA',
      ActionType.PLUGIN_DELETE_METADATA,
      OpType.Delete,
      id,
      { pluginId: id },
    );
  }
  return { operations, vectorClock: clock };
};
