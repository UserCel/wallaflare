const DB_NAME = "wallaflare_offline_db";
const DB_VERSION = 1;
const STORE_ENTRIES = "entries";

export function openIndexedDB(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof window === "undefined" || !window.indexedDB) return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          db.createObjectStore(STORE_ENTRIES, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function deduplicateEntries(entries: any[]): any[] {
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const result: any[] = [];
  for (const item of entries) {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      result.push(item);
    }
  }
  return result;
}

function awaitTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction error"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

export async function clearIndexedDB(): Promise<void> {
  try {
    const db = await openIndexedDB();
    if (!db) return;
    const tx = db.transaction(STORE_ENTRIES, "readwrite");
    tx.objectStore(STORE_ENTRIES).clear();
    await awaitTx(tx);
  } catch {}
}

function stripEphemeralFields(obj: any): any {
  if (!obj || typeof obj !== "object") return obj;
  const clean: any = {};
  for (const key of Object.keys(obj)) {
    if (key.startsWith("_")) continue;
    const val = obj[key];
    if (typeof val === "function" || (val && typeof val.then === "function")) continue;
    clean[key] = val;
  }
  return clean;
}

function sanitizeEntryForIndexedDB(item: any): any {
  const clean = stripEphemeralFields(item);
  if (Array.isArray(clean.annotations)) {
    clean.annotations = clean.annotations.map((ann: any) => stripEphemeralFields(ann));
  }
  return clean;
}

export async function saveEntriesToIndexedDB(entries: any[]): Promise<void> {
  try {
    const db = await openIndexedDB();
    if (!db) return;
    const tx = db.transaction(STORE_ENTRIES, "readwrite");
    const store = tx.objectStore(STORE_ENTRIES);
    store.clear();
    if (Array.isArray(entries)) {
      for (const item of entries) {
        if (item && item.id) {
          store.put(sanitizeEntryForIndexedDB(item));
        }
      }
    }
    await awaitTx(tx);
  } catch (err) {
    console.warn("Failed saving to IndexedDB:", err);
  }
}

export async function getEntryFromIndexedDB(id: number | string): Promise<any | null> {
  try {
    const db = await openIndexedDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_ENTRIES, "readonly");
      const store = tx.objectStore(STORE_ENTRIES);
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function upsertEntriesToIndexedDB(entries: any[]): Promise<void> {
  if (!Array.isArray(entries) || entries.length === 0) return;
  try {
    const db = await openIndexedDB();
    if (!db) return;
    const tx = db.transaction(STORE_ENTRIES, "readwrite");
    const store = tx.objectStore(STORE_ENTRIES);
    for (const rawItem of entries) {
      if (!rawItem || !rawItem.id) continue;
      const item = sanitizeEntryForIndexedDB(rawItem);
      const getReq = store.get(item.id);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        const sanitized = sanitizeEntryForIndexedDB(item);
        store.put({
          ...(existing || {}),
          ...sanitized,
          content: sanitized.content || existing?.content,
          text: sanitized.text || existing?.text,
        });
      };
    }
    await awaitTx(tx);
  } catch (err) {
    console.warn("Failed upserting to IndexedDB:", err);
  }
}

export async function deleteEntryFromIndexedDB(id: number | string): Promise<void> {
  try {
    const db = await openIndexedDB();
    if (!db) return;
    const tx = db.transaction(STORE_ENTRIES, "readwrite");
    tx.objectStore(STORE_ENTRIES).delete(id);
    await awaitTx(tx);
  } catch {}
}

export async function loadEntriesFromIndexedDB(): Promise<any[]> {
  try {
    const db = await openIndexedDB();
    if (!db) return [];
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_ENTRIES, "readonly");
      const store = tx.objectStore(STORE_ENTRIES);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

// Attach to window for global access & HTML inline event handlers
if (typeof window !== "undefined") {
  const w = window as any;
  w.openIndexedDB = openIndexedDB;
  w.deduplicateEntries = deduplicateEntries;
  w.clearIndexedDB = clearIndexedDB;
  w.saveEntriesToIndexedDB = saveEntriesToIndexedDB;
  w.getEntryFromIndexedDB = getEntryFromIndexedDB;
  w.upsertEntriesToIndexedDB = upsertEntriesToIndexedDB;
  w.deleteEntryFromIndexedDB = deleteEntryFromIndexedDB;
  w.loadEntriesFromIndexedDB = loadEntriesFromIndexedDB;
}
