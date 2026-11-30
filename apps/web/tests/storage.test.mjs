import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Uses the IndexedDB implementation's real scheduling, cloning, rollback and
// upgrade behavior. This remains an in-memory test, not browser persistence QA.
const fake = await import(
  process.env.TEST_INDEXEDDB_PATH
    ? pathToFileURL(process.env.TEST_INDEXEDDB_PATH).href
    : 'fake-indexeddb'
);
const moduleURL = process.env.CADENCE_STORAGE_MODULE
  ? pathToFileURL(process.env.CADENCE_STORAGE_MODULE).href
  : new URL('../lib/reader/storage.ts', import.meta.url).href;
let serial = 0;
async function fresh() {
  globalThis.indexedDB = new fake.IDBFactory();
  return import(`${moduleURL}?storage-test=${serial++}`);
}
function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error('aborted'));
    transaction.onerror = () => {};
  });
}
async function rawRecord(store, id) {
  const db = await requestResult(indexedDB.open('cadence-reader'));
  try {
    const tx = db.transaction(store, 'readonly');
    const done = transactionDone(tx);
    const record = await requestResult(tx.objectStore(store).get(id));
    await done;
    return record;
  } finally {
    db.close();
  }
}
function fixture(id = 'book-one', time = 100) {
  return {
    document: {
      id,
      title: 'A real source fixture',
      author: 'Example',
      format: 'epub',
      importedAt: 10,
      warnings: [],
      cover: 'data:image/png;base64,' + 'ABCD'.repeat(100_000),
      sections: [
        {
          id: 'chapter',
          title: 'Chapter One',
          blocks: [
            {
              id: 'paragraph',
              kind: 'paragraph',
              text: 'Original punctuation,  whitespace, and source text.\nSecond line.',
            },
            {
              id: 'image',
              kind: 'image',
              text: '',
              src: 'data:image/png;base64,' + 'EFGH'.repeat(30_000),
            },
          ],
        },
      ],
    },
    position: 4,
    updatedAt: time,
    bookmarks: [{ word: 3, label: 'The saved bookmark' }],
  };
}

test('Position saves never read or rewrite the book payload and preserve its source/bookmarks byte-for-byte', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  const before = await rawRecord('books', book.document.id);
  const writes = [];
  const reads = [];
  const proto = fake.IDBObjectStore.prototype;
  const originalPut = proto.put;
  const originalGet = proto.get;
  const originalGetAll = proto.getAll;
  proto.put = function (value, ...args) {
    writes.push({ store: this.name, value: structuredClone(value) });
    return originalPut.call(this, value, ...args);
  };
  proto.get = function (...args) {
    reads.push({ store: this.name, method: 'get' });
    return originalGet.apply(this, args);
  };
  proto.getAll = function (...args) {
    reads.push({ store: this.name, method: 'getAll' });
    return originalGetAll.apply(this, args);
  };
  try {
    assert.equal(await storage.savePosition(book.document.id, 15, 200), true);
    assert.equal(await storage.savePosition(book.document.id, 22, 300), true);
  } finally {
    proto.put = originalPut;
    proto.get = originalGet;
    proto.getAll = originalGetAll;
  }
  assert.equal(writes.length, 2);
  for (const write of writes) {
    assert.equal(write.store, 'positions');
    assert.deepEqual(Object.keys(write.value).sort(), ['id', 'position', 'updatedAt']);
    assert.ok(JSON.stringify(write.value).length < 100);
  }
  assert.ok(!reads.some((read) => read.store === 'books'));
  const after = await rawRecord('books', book.document.id);
  assert.deepEqual(after, before);
  const [merged] = await storage.listRecords();
  assert.equal(merged.position, 22);
  assert.equal(merged.updatedAt, 300);
  assert.deepEqual(merged.document, book.document);
  assert.deepEqual(merged.bookmarks, book.bookmarks);
});

test('A v1 database upgrades without rewriting its books, bookmarks or legacy position', async () => {
  globalThis.indexedDB = new fake.IDBFactory();
  const book = fixture('legacy', 123);
  const open = indexedDB.open('cadence-reader', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('books', { keyPath: 'document.id' });
  const db = await requestResult(open);
  const tx = db.transaction('books', 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore('books').put(book);
  await done;
  db.close();
  const storage = await import(`${moduleURL}?storage-test=${serial++}`);
  const proto = fake.IDBObjectStore.prototype;
  const original = proto.put;
  const writes = [];
  proto.put = function (...args) {
    writes.push(this.name);
    return original.apply(this, args);
  };
  try {
    assert.deepEqual(await storage.listRecords(), [book]);
  } finally {
    proto.put = original;
  }
  assert.deepEqual(writes, []);
  assert.equal(await rawRecord('positions', book.document.id), undefined);
  await storage.savePosition(book.document.id, 77, 500);
  const [merged] = await storage.listRecords();
  assert.equal(merged.position, 77);
  assert.equal(merged.updatedAt, 500);
  assert.deepEqual(merged.bookmarks, book.bookmarks);
  assert.deepEqual(await rawRecord('books', book.document.id), book);
});

test('Late metadata saves cannot recreate a deleted book or an orphan position row', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  const deletion = storage.deleteRecord(book.document.id);
  const lateSave = storage.savePosition(book.document.id, 99, 900);
  await deletion;
  assert.equal(await lateSave, false);
  assert.deepEqual(await storage.listRecords(), []);
  assert.equal(await rawRecord('books', book.document.id), undefined);
  assert.equal(await rawRecord('positions', book.document.id), undefined);
  assert.equal(await storage.savePosition(book.document.id, 100, 1000), false);
});

test('A queued position save followed by deletion removes both committed records', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  const save = storage.savePosition(book.document.id, 40, 300);
  const deletion = storage.deleteRecord(book.document.id);
  assert.equal(await save, true);
  await deletion;
  assert.deepEqual(await storage.listRecords(), []);
  assert.equal(await rawRecord('positions', book.document.id), undefined);
});

test('Older metadata and delayed bookmark saves cannot rewind newer playback progress', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  assert.equal(await storage.savePosition(book.document.id, 80, 500), true);
  assert.equal(await storage.savePosition(book.document.id, 12, 300), false);
  const bookmark = { word: 60, label: 'A new bookmark' };
  await storage.saveRecord({
    ...book,
    position: 60,
    updatedAt: 400,
    bookmarks: [...book.bookmarks, bookmark],
  });
  const [merged] = await storage.listRecords();
  assert.equal(merged.position, 80);
  assert.equal(merged.updatedAt, 500);
  assert.deepEqual(merged.bookmarks, [...book.bookmarks, bookmark]);
  const other = fixture('recent', 450);
  await storage.saveRecord(other);
  assert.deepEqual(
    (await storage.listRecords()).map((r) => r.document.id),
    ['book-one', 'recent'],
  );
});

test('Quota-like synchronous write errors reject and leave previous metadata intact', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  const original = fake.IDBObjectStore.prototype.put;
  fake.IDBObjectStore.prototype.put = function (...args) {
    if (this.name === 'positions')
      throw new DOMException('Injected storage quota failure', 'QuotaExceededError');
    return original.apply(this, args);
  };
  try {
    await assert.rejects(
      storage.savePosition(book.document.id, 60, 600),
      (error) => error.name === 'QuotaExceededError',
    );
  } finally {
    fake.IDBObjectStore.prototype.put = original;
  }
  const [record] = await storage.listRecords();
  assert.equal(record.position, book.position);
  assert.equal(record.updatedAt, book.updatedAt);
});

test('Request success followed by transaction abort rejects the save and rolls back metadata', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  const original = fake.IDBObjectStore.prototype.put;
  let requestSucceeded = false;
  fake.IDBObjectStore.prototype.put = function (...args) {
    const request = original.apply(this, args);
    if (this.name === 'positions')
      request.addEventListener('success', () => {
        requestSucceeded = true;
        this.transaction.abort();
      });
    return request;
  };
  try {
    await assert.rejects(storage.savePosition(book.document.id, 60, 600));
  } finally {
    fake.IDBObjectStore.prototype.put = original;
  }
  assert.equal(requestSucceeded, true);
  const [record] = await storage.listRecords();
  assert.equal(record.position, book.position);
  assert.equal(record.updatedAt, book.updatedAt);
});

test('A library read waits for transaction completion and rejects a late abort', async () => {
  const storage = await fresh();
  await storage.saveRecord(fixture());
  const original = fake.IDBObjectStore.prototype.getAll;
  fake.IDBObjectStore.prototype.getAll = function (...args) {
    const request = original.apply(this, args);
    if (this.name === 'positions')
      request.addEventListener('success', () => this.transaction.abort());
    return request;
  };
  try {
    await assert.rejects(storage.listRecords());
  } finally {
    fake.IDBObjectStore.prototype.getAll = original;
  }
});

test('A failed delete rolls back both book and metadata rather than leaving a partial library', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  await storage.savePosition(book.document.id, 60, 600);
  const original = fake.IDBObjectStore.prototype.delete;
  fake.IDBObjectStore.prototype.delete = function (...args) {
    const request = original.apply(this, args);
    if (this.name === 'positions')
      request.addEventListener('success', () => this.transaction.abort());
    return request;
  };
  try {
    await assert.rejects(storage.deleteRecord(book.document.id));
  } finally {
    fake.IDBObjectStore.prototype.delete = original;
  }
  const [record] = await storage.listRecords();
  assert.equal(record.position, 60);
  assert.equal(record.updatedAt, 600);
  assert.deepEqual(record.document, book.document);
  assert.deepEqual(record.bookmarks, book.bookmarks);
});

test('Invalid positions reject before any storage mutation', async () => {
  const storage = await fresh();
  const book = fixture();
  await storage.saveRecord(book);
  for (const [id, position, time] of [
    ['', 1, 100],
    ['book-one', -1, 100],
    ['book-one', 1.5, 100],
    ['book-one', NaN, 100],
    ['book-one', 1, Infinity],
  ]) {
    await assert.rejects(storage.savePosition(id, position, time), /invalid/);
  }
  assert.deepEqual(await storage.listRecords(), [book]);
});
