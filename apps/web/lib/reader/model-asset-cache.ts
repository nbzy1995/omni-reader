/** Model assets only. Books and prepared narration use separate databases. */
const DATABASE = 'cadence-model-assets-v1';
const ASSETS = 'assets';
const META = 'meta';
export interface ModelAssetCache {
  match(url: string): Promise<Response | undefined>;
  put(url: string, response: Response, signal?: AbortSignal): Promise<void>;
  delete(url: string): Promise<boolean>;
}
interface RecordValue {
  key: string;
  namespace: string;
  body: Blob;
  headers: [string, string][];
}
let factory: IDBFactory | undefined;
let connection: Promise<IDBDatabase> | undefined;
const isQuota = (error: unknown) => (error as { name?: string })?.name === 'QuotaExceededError';
const canceled = () =>
  new DOMException('Model installation was replaced or removed.', 'AbortError');
const key = (namespace: string, url: string) => JSON.stringify([namespace, url]);

async function database() {
  if (typeof indexedDB === 'undefined')
    throw new DOMException('Model storage is unavailable.', 'QuotaExceededError');
  if (factory !== indexedDB) {
    if (connection) void connection.then((db) => db.close()).catch(() => {});
    connection = undefined;
    factory = indexedDB;
  }
  if (!connection) {
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DATABASE, 1);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        request.result.createObjectStore(ASSETS, { keyPath: 'key' });
        request.result.createObjectStore(META);
      };
      let settled = false;
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        settled = true;
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (connection === opening) connection = undefined;
        };
        resolve(db);
      };
      request.onerror = () => {
        settled = true;
        reject(request.error);
      };
      request.onblocked = () => {
        settled = true;
        reject(new Error('Close another Omni Reader tab to update model storage.'));
      };
    });
    connection = opening;
    void opening.catch(() => {
      if (connection === opening) connection = undefined;
    });
  }
  return connection;
}
async function transaction<T>(
  stores: string[],
  mode: IDBTransactionMode,
  action: (tx: IDBTransaction, done: (value: T) => void, fail: (error: unknown) => void) => void,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const db = await database();
  signal?.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let value: T, reason: unknown;
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    const fail = (error: unknown) => {
      reason = error;
      abort();
    };
    const clean = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    tx.oncomplete = () => {
      clean();
      if (signal?.aborted) reject(signal.reason);
      else resolve(value);
    };
    tx.onabort = tx.onerror = () => {
      clean();
      const error = reason || tx.error;
      reject(
        signal?.aborted
          ? signal.reason
          : !reason && (!error || (error as DOMException)?.name === 'AbortError')
            ? new Error('Model storage transaction did not commit. Retry installation.')
            : error,
      );
    };
    try {
      action(
        tx,
        (result) => {
          value = result;
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
  });
}
async function read(namespace: string, url: string) {
  return transaction<RecordValue | undefined>([ASSETS], 'readonly', (tx, done) => {
    const request = tx.objectStore(ASSETS).get(key(namespace, url));
    request.onsuccess = () => done(request.result);
  });
}
async function write(namespace: string, url: string, response: Response, signal?: AbortSignal) {
  const body = await response.blob();
  signal?.throwIfAborted();
  await transaction<void>(
    [ASSETS, META],
    'readwrite',
    (tx, done, fail) => {
      const meta = tx.objectStore(META),
        active = meta.get('active');
      active.onsuccess = () => {
        try {
          if (active.result !== undefined && active.result !== namespace) {
            fail(canceled());
            return;
          }
          meta.put(namespace, 'active');
          tx.objectStore(ASSETS).put({
            key: key(namespace, url),
            namespace,
            body,
            headers: [...response.headers],
          } satisfies RecordValue);
          done();
        } catch (error) {
          fail(error);
        }
      };
    },
    signal,
  ).catch((error) => {
    if (process.env.NODE_ENV === 'development')
      console.warn(
        '[Cadence model storage] IndexedDB asset write failed ' +
          JSON.stringify({
            name: String((error as { name?: unknown })?.name || 'Error'),
            message: String((error as { message?: unknown })?.message || error),
            assetBytes: body.size,
          }),
      );
    throw error;
  });
}
async function removeAsset(namespace: string, url: string) {
  await transaction<void>([ASSETS], 'readwrite', (tx, done) => {
    tx.objectStore(ASSETS).delete(key(namespace, url));
    done();
  });
}
/** Explicit Install owns one model namespace, including all its verified parts.
 * The active marker prevents a delayed old fallback write from resurrecting it. */
export async function retainModelAssetFallback(namespace: string, signal?: AbortSignal) {
  await transaction<void>(
    [ASSETS, META],
    'readwrite',
    (tx, done) => {
      tx.objectStore(META).put(namespace, 'active');
      const request = tx.objectStore(ASSETS).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          done();
          return;
        }
        if (cursor.value.namespace !== namespace) cursor.delete();
        cursor.continue();
      };
    },
    signal,
  );
}
export async function removeModelAssetFallback(namespace: string) {
  await transaction<void>([ASSETS, META], 'readwrite', (tx, done) => {
    const meta = tx.objectStore(META),
      active = meta.get('active');
    active.onsuccess = () => {
      if (active.result === namespace) meta.put(null, 'active');
    };
    const request = tx.objectStore(ASSETS).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        done();
        return;
      }
      if (cursor.value.namespace === namespace) cursor.delete();
      cursor.continue();
    };
  });
}
/** CacheStorage remains the first writer. A failed quota write is persisted in
 * IndexedDB before success is returned. Previously cached shards stay in place. */
export async function openModelAssetCache(namespace: string): Promise<ModelAssetCache> {
  let cache: Cache | undefined,
    fallback = false;
  try {
    cache = await caches.open(namespace);
  } catch (error) {
    if (!isQuota(error)) throw error;
    fallback = true;
  }
  return {
    async match(url) {
      // The fallback is optional when CacheStorage already has the bytes.
      const cached = await cache?.match(url);
      if (cached) return cached;
      try {
        const record = await read(namespace, url);
        return record && new Response(record.body, { headers: record.headers });
      } catch {
        return undefined;
      }
    },
    async put(url, response, signal) {
      signal?.throwIfAborted();
      if (!fallback && cache) {
        try {
          await cache.put(url, response.clone());
          return;
        } catch (error) {
          if (!isQuota(error)) throw error;
          fallback = true;
        }
      }
      await write(namespace, url, response, signal);
    },
    async delete(url) {
      const removed = await cache?.delete(url);
      try {
        await removeAsset(namespace, url);
      } catch (error) {
        if (!isQuota(error)) throw error;
      }
      return !!removed;
    },
  };
}
