import { IDBPDatabase, openDB } from 'idb';
import { DB_NAME, DB_VERSION, STORE_NAMES } from '../../op-log/persistence/db-keys.const';
import { runDbUpgrade } from '../../op-log/persistence/db-upgrade';
import {
  decryptLocalRecord,
  encryptLocalRecord,
  ENCRYPTION_MARKER,
  isEncryptedLocalRecord,
  isProtectedLocalStore,
  RECENTLY_DELETED_DB,
  RECENTLY_DELETED_STORE,
} from './local-record-encryption';

// Run before Angular boot, with no persistence services or sync writers active.
// Each database transaction is atomic. The pending mode is stored separately
// until both have completed, so an interrupted migration can safely resume.
const migrate = async (
  db: IDBPDatabase,
  encrypt: boolean,
  primary: boolean,
): Promise<void> => {
  const stores = Array.from(db.objectStoreNames).filter(isProtectedLocalStore);
  if (!stores.length) return;
  const tx = db.transaction(stores, 'readwrite');
  try {
    for (const name of stores) {
      const store = tx.objectStore(name);
      let cursor = await store.openCursor();
      while (cursor) {
        if (
          !(name === STORE_NAMES.META && cursor.primaryKey === ENCRYPTION_MARKER) &&
          isEncryptedLocalRecord(cursor.value) !== encrypt
        ) {
          const replacement = encrypt
            ? encryptLocalRecord(name, cursor.value)
            : decryptLocalRecord(name, cursor.value);
          await cursor.update(replacement);
        }
        cursor = await cursor.continue();
      }
    }
    if (primary) {
      const meta = tx.objectStore(STORE_NAMES.META);
      if (encrypt) await meta.put(true, ENCRYPTION_MARKER);
      else await meta.delete(ENCRYPTION_MARKER);
    }
    await tx.done;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* already aborted */
    }
    await tx.done.catch(() => undefined);
    throw error;
  }
};

export const migrateLocalDatabase = async (encrypt: boolean): Promise<void> => {
  const primary = await openDB(DB_NAME, DB_VERSION, {
    upgrade: (db, oldVersion, _newVersion, tx) => runDbUpgrade(db, oldVersion, tx),
  });
  try {
    await migrate(primary, encrypt, true);
  } finally {
    primary.close();
  }
  const trash = await openDB(RECENTLY_DELETED_DB, 1, {
    upgrade: (db) => db.createObjectStore(RECENTLY_DELETED_STORE, { keyPath: 'id' }),
  });
  try {
    await migrate(trash, encrypt, false);
  } finally {
    trash.close();
  }
};

export const hasEncryptedLocalDatabase = async (): Promise<boolean> => {
  // Do not create a primary database merely to inspect an unconfigured install.
  if (typeof indexedDB.databases !== 'function') return false;
  const databases = await indexedDB.databases();
  if (!databases.some((database) => database.name === DB_NAME)) return false;
  const db = await openDB(DB_NAME);
  try {
    return (
      db.objectStoreNames.contains(STORE_NAMES.META) &&
      (await db.get(STORE_NAMES.META, ENCRYPTION_MARKER)) === true
    );
  } finally {
    db.close();
  }
};
