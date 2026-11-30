import type { LibraryRecord } from './types';

const DB = 'cadence-reader';
const VERSION = 2;
const BOOKS = 'books';
const POSITIONS = 'positions';
interface PositionRecord {
  id: string;
  position: number;
  updatedAt: number;
}
let connection: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined')
    return Promise.reject(new Error('This browser does not support local book storage.'));
  if (connection) return connection;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, VERSION);
    let finished = false;
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BOOKS))
        db.createObjectStore(BOOKS, { keyPath: 'document.id' });
      // Existing v1 book rows, including their position and bookmarks, stay
      // untouched. A position row is created lazily on the next progress save.
      if (!db.objectStoreNames.contains(POSITIONS))
        db.createObjectStore(POSITIONS, { keyPath: 'id' });
    };
    request.onsuccess = () => {
      const db = request.result;
      // A blocked open may finish after its caller already received an error.
      // Close that late connection instead of leaking a database upgrade lock.
      if (finished) {
        db.close();
        return;
      }
      finished = true;
      const clear = () => {
        if (connection === pending) connection = null;
      };
      db.onversionchange = () => {
        db.close();
        clear();
      };
      db.onclose = clear;
      resolve(db);
    };
    request.onerror = () => {
      finished = true;
      reject(request.error || new Error('Local storage could not be opened.'));
    };
    request.onblocked = () => {
      finished = true;
      reject(new Error('Close other Omni Reader tabs to update local storage.'));
    };
  });
  connection = pending;
  void pending.catch(() => {
    if (connection === pending) connection = null;
  });
  return pending;
}

/** Resolve only after commit. Request success alone is not a durable result:
 * quota failures, explicit aborts or another request can still roll it back. */
async function transact<T>(
  mode: IDBTransactionMode,
  message: string,
  operation: (
    transaction: IDBTransaction,
    result: (value: T) => void,
    guard: (action: () => void) => void,
  ) => void,
): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction([BOOKS, POSITIONS], mode);
    let value: T;
    let failure: unknown;
    transaction.oncomplete = () => {
      if (failure) reject(failure);
      else resolve(value);
    };
    transaction.onerror = (event) => {
      failure ||=
        (event.target as IDBRequest | null)?.error || transaction.error || new Error(message);
    };
    transaction.onabort = () => reject(failure || transaction.error || new Error(message));
    const guard = (action: () => void) => {
      try {
        action();
      } catch (error) {
        failure = error;
        try {
          transaction.abort();
        } catch {
          reject(error);
        }
      }
    };
    guard(() =>
      operation(
        transaction,
        (next) => {
          value = next;
        },
        guard,
      ),
    );
  });
}

function isPosition(value: unknown): value is PositionRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as PositionRecord;
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    Number.isSafeInteger(record.position) &&
    record.position >= 0 &&
    Number.isFinite(record.updatedAt) &&
    record.updatedAt >= 0
  );
}

export async function listRecords(): Promise<LibraryRecord[]> {
  return transact(
    'readonly',
    'The local library could not be read.',
    (transaction, result, guard) => {
      const books = transaction.objectStore(BOOKS).getAll();
      const positions = transaction.objectStore(POSITIONS).getAll();
      let loaded = 0;
      const merge = () =>
        guard(() => {
          if (++loaded !== 2) return;
          const metadata = new Map<string, PositionRecord>();
          for (const record of positions.result as unknown[])
            if (isPosition(record)) metadata.set(record.id, record);
          result(
            (books.result as LibraryRecord[])
              .map((record) => {
                const position = metadata.get(record.document.id);
                // Legacy data remains readable without a migration copy. Metadata
                // older than the authoritative book save cannot rewind its progress.
                return position && position.updatedAt >= record.updatedAt
                  ? { ...record, position: position.position, updatedAt: position.updatedAt }
                  : record;
              })
              .sort((a, b) => b.updatedAt - a.updatedAt),
          );
        });
      books.onsuccess = merge;
      positions.onsuccess = merge;
    },
  );
}

/** Save an imported/edited book, including its bookmarks. Frequent playback
 * updates must call savePosition, which never clones or writes the source. */
export async function saveRecord(record: LibraryRecord): Promise<void> {
  const position: PositionRecord = {
    id: record.document.id,
    position: record.position,
    updatedAt: record.updatedAt,
  };
  if (!isPosition(position)) throw new Error('The book has an invalid reading position.');
  return transact(
    'readwrite',
    'The book could not be saved locally. Your browser may be out of storage.',
    (transaction, result, guard) => {
      const positions = transaction.objectStore(POSITIONS);
      const current = positions.get(position.id);
      current.onsuccess = () =>
        guard(() => {
          transaction.objectStore(BOOKS).put(record);
          // A delayed bookmark/source save must not overwrite more recent playback
          // progress. Both writes and this comparison belong to one transaction.
          if (!isPosition(current.result) || position.updatedAt >= current.result.updatedAt)
            positions.put(position);
          result(undefined);
        });
    },
  );
}

/** Commit only {id, position, updatedAt}. Returns false for a deleted book or
 * an older update. getKey checks existence without deserializing the book. */
export async function savePosition(
  id: string,
  position: number,
  updatedAt = Date.now(),
): Promise<boolean> {
  const next: PositionRecord = { id, position, updatedAt };
  if (!isPosition(next)) throw new Error('The reading position is invalid.');
  return transact(
    'readwrite',
    'The reading position could not be saved locally.',
    (transaction, result, guard) => {
      result(false);
      const exists = transaction.objectStore(BOOKS).getKey(id);
      exists.onsuccess = () =>
        guard(() => {
          if (exists.result === undefined) return;
          const positions = transaction.objectStore(POSITIONS);
          const current = positions.get(id);
          current.onsuccess = () =>
            guard(() => {
              if (isPosition(current.result) && current.result.updatedAt > updatedAt) return;
              positions.put(next);
              result(true);
            });
        });
    },
  );
}

export async function deleteRecord(id: string): Promise<void> {
  return transact(
    'readwrite',
    'The book could not be removed from local storage.',
    (transaction, result) => {
      // Sharing both stores with savePosition makes deletion and a pending
      // progress save serializable; metadata can never recreate a deleted book.
      transaction.objectStore(BOOKS).delete(id);
      transaction.objectStore(POSITIONS).delete(id);
      result(undefined);
    },
  );
}
