import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  clearIndexedDB,
  saveEntriesToIndexedDB,
  getEntryFromIndexedDB,
  upsertEntriesToIndexedDB,
  loadEntriesFromIndexedDB,
  deleteEntryFromIndexedDB,
} from '../client/storage/db';

function installMockIndexedDB(target: any) {
  const stores = new Map<string, Map<any, any>>();

  const dbApi = {
    open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const backing = stores.get(name)!;
      const openReq: any = {
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          transaction(_storeName: string, _mode: string) {
            let pending = 0;
            let finished = false;
            const tx: any = { oncomplete: null, onerror: null, onabort: null };
            const maybeComplete = () => {
              if (!finished && pending === 0) {
                finished = true;
                queueMicrotask(() => tx.oncomplete?.());
              }
            };
            const track = (fn: () => any) => {
              pending++;
              const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                try {
                  req.result = fn();
                  req.onsuccess?.({ target: req });
                } catch (err) {
                  req.error = err;
                  req.onerror?.({ target: req });
                } finally {
                  pending--;
                  maybeComplete();
                }
              });
              return req;
            };
            tx.objectStore = () => ({
              put: (item: any) => track(() => { backing.set(item.id, structuredClone(item)); return item.id; }),
              get: (id: any) => track(() => { const v = backing.get(id); return v ? structuredClone(v) : undefined; }),
              getAll: () => track(() => Array.from(backing.values()).map((v) => structuredClone(v))),
              delete: (id: any) => track(() => backing.delete(id)),
              clear: () => track(() => backing.clear()),
            });
            queueMicrotask(maybeComplete);
            return tx;
          },
        },
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        openReq.onupgradeneeded?.({ target: openReq });
        openReq.onsuccess?.({ target: openReq });
      });
      return openReq;
    },
    _backing(name = 'wallaflare_offline_db') {
      return stores.get(name);
    },
  };

  target.indexedDB = dbApi;
  return dbApi;
}

describe('Offline IndexedDB Storage Engine', () => {
  const originalWindow = (globalThis as any).window;
  const originalIndexedDB = (globalThis as any).indexedDB;

  beforeEach(() => {
    (globalThis as any).window = {};
    const dbApi = installMockIndexedDB((globalThis as any).window);
    (globalThis as any).indexedDB = dbApi;
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).indexedDB = originalIndexedDB;
    vi.restoreAllMocks();
  });

  it('persists full article bodies across sessions and preserves content during metadata-only upserts', async () => {
    await upsertEntriesToIndexedDB([
      { id: 101, title: 'Offline Ready', content: '<p>Full HTML body</p>', text: 'Full HTML body', is_archived: 0 },
      { id: 102, title: 'Second Article', content: '<p>Second body</p>', text: 'Second body', is_archived: 0 },
    ]);

    // Metadata-only update (like localStorage lightEntries or partial update) must NOT erase cached content
    await upsertEntriesToIndexedDB([
      { id: 101, title: 'Offline Ready', is_archived: 1, reading_progress: 0.45 },
    ]);

    const item101 = await getEntryFromIndexedDB(101);
    expect(item101).toBeTruthy();
    expect(item101.content).toBe('<p>Full HTML body</p>');
    expect(item101.text).toBe('Full HTML body');
    expect(item101.is_archived).toBe(1);
    expect(item101.reading_progress).toBe(0.45);

    const all = await loadEntriesFromIndexedDB();
    expect(all.map((e) => e.id).sort()).toEqual([101, 102]);

    await deleteEntryFromIndexedDB(102);
    expect(await getEntryFromIndexedDB(102)).toBeNull();

    await clearIndexedDB();
    expect(await loadEntriesFromIndexedDB()).toEqual([]);
  });

  it('saveEntriesToIndexedDB replaces store contents cleanly', async () => {
    await saveEntriesToIndexedDB([{ id: 1, title: 'A', content: '<p>A</p>' }]);
    await saveEntriesToIndexedDB([{ id: 2, title: 'B', content: '<p>B</p>' }]);

    const all = await loadEntriesFromIndexedDB();
    expect(all.map((e) => e.id)).toEqual([2]);
    expect(all[0].content).toBe('<p>B</p>');
  });

  it('persists annotations immediately even when runtime _createPromise is attached', async () => {
    const entryWithPromise = {
      id: 303,
      title: 'Annotated Article',
      content: '<p>Hello world</p>',
      annotations: [
        {
          id: 901,
          entry_id: 303,
          quote: 'Hello',
          color: 'yellow',
          text: 'Saved note',
          _createPromise: Promise.resolve({ id: 901 }),
        },
      ],
    };

    await upsertEntriesToIndexedDB([entryWithPromise]);
    const stored = await getEntryFromIndexedDB(303);
    expect(stored).not.toBeNull();
    expect(stored.annotations).toHaveLength(1);
    expect(stored.annotations[0].text).toBe('Saved note');
    expect(stored.annotations[0]._createPromise).toBeUndefined();
  });
});
