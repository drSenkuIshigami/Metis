import { gcm } from '@noble/ciphers/aes.js';
import {
  deserializeLocalRecord,
  serializeLocalRecord,
} from './local-record-serialization';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let databaseKey: Uint8Array | undefined;

export const ENCRYPTION_MARKER = 'metis-local-encryption';
export const RECENTLY_DELETED_DB = 'SUP_RECENTLY_DELETED';
export const RECENTLY_DELETED_STORE = 'entries';

// Key paths and index metadata remain readable so IndexedDB can query records.
// Task/note content, operation payloads and snapshots are authenticated and encrypted.
const protectedStores = new Set([
  'ops',
  'state_cache',
  'import_backup',
  'archive_young',
  'archive_old',
  'meta',
  RECENTLY_DELETED_STORE,
]);

interface EncryptedRecord {
  __metisEncrypted: 1;
  iv: Uint8Array;
  ciphertext: Uint8Array;
  id?: string;
  seq?: number;
  op?: { id?: string; o?: string; opType?: string };
  syncedAt?: number;
  source?: string;
  applicationStatus?: string;
}

export const isEncryptedLocalRecord = (value: unknown): value is EncryptedRecord =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<EncryptedRecord>).__metisEncrypted === 1;

export const setLocalDatabaseKey = (key: Uint8Array | undefined): void => {
  databaseKey?.fill(0);
  databaseKey = key?.slice();
};

export const isProtectedLocalStore = (store: string): boolean =>
  protectedStores.has(store);

export const encryptLocalRecord = (store: string, value: unknown): unknown => {
  if (!databaseKey || !isProtectedLocalStore(store) || isEncryptedLocalRecord(value))
    return value;
  const json = serializeLocalRecord(value);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = gcm(databaseKey, iv, encoder.encode(store)).encrypt(
    encoder.encode(json),
  );
  const record = value as Partial<EncryptedRecord> | undefined;
  const result: EncryptedRecord = { __metisEncrypted: 1, iv, ciphertext };
  if (store === 'ops') {
    result.seq = record?.seq;
    if (result.seq === undefined) delete result.seq;
    result.op = { id: record?.op?.id, o: record?.op?.o, opType: record?.op?.opType };
    result.syncedAt = record?.syncedAt;
    result.source = record?.source;
    result.applicationStatus = record?.applicationStatus;
  } else if (store !== 'meta' && record?.id !== undefined) {
    result.id = record.id;
  }
  return result;
};

export const decryptLocalRecord = <T>(store: string, value: unknown): T => {
  if (!isEncryptedLocalRecord(value)) return value as T;
  if (!databaseKey) throw new Error('Unlock Metis before reading encrypted local data');
  const decoded = deserializeLocalRecord(
    decoder.decode(
      gcm(databaseKey, value.iv, encoder.encode(store)).decrypt(value.ciphertext),
    ),
  );
  if (store === 'ops') {
    const row = decoded as Partial<EncryptedRecord>;
    // IndexedDB assigns an auto-incremented sequence to the outer envelope.
    // Validate all other index fields against the authenticated record.
    if (
      (row.seq !== undefined && row.seq !== value.seq) ||
      row.op?.id !== value.op?.id ||
      row.source !== value.source ||
      row.syncedAt !== value.syncedAt ||
      row.applicationStatus !== value.applicationStatus
    ) {
      throw new Error('Encrypted local operation metadata is invalid');
    }
    return { ...row, seq: value.seq } as T;
  }
  if (value.id !== undefined && (decoded as Partial<EncryptedRecord>)?.id !== value.id) {
    throw new Error('Encrypted local record identity is invalid');
  }
  return decoded as T;
};
