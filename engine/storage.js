/**
 * LoreSense - Pure-JS IndexedDB Storage with Automatic In-Memory Fallback
 * Supports browsers (IndexedDB) and Node.js / private browsing (in-memory Map).
 */

const DB_NAME = 'loresense_db_v1';
const DB_VERSION = 2;
const STORE_BOOKS = 'books';
const STORE_RUNTIME = 'runtime_state';
const STORE_LOGS = 'run_logs';
const STORE_SKILL_CACHE = 'skill_cache';

const memStore = {
    books: new Map(),
    runtime: new Map(),
    skillCache: new Map(),
    logs: [],
};

let dbPromise = null;

function hasIndexedDb() {
    try {
        return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
        return false;
    }
}

function deepClone(val) {
    if (val === null || typeof val !== 'object') return val;
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(val);
        } catch {
            // fallback
        }
    }
    return JSON.parse(JSON.stringify(val));
}

function openDb() {
    if (!hasIndexedDb()) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
        try {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_BOOKS)) {
                    db.createObjectStore(STORE_BOOKS, { keyPath: 'bookId' });
                }
                if (!db.objectStoreNames.contains(STORE_RUNTIME)) {
                    db.createObjectStore(STORE_RUNTIME, { keyPath: 'chatId' });
                }
                if (!db.objectStoreNames.contains(STORE_LOGS)) {
                    db.createObjectStore(STORE_LOGS, { keyPath: 'id', autoIncrement: true });
                }
                if (!db.objectStoreNames.contains(STORE_SKILL_CACHE)) {
                    db.createObjectStore(STORE_SKILL_CACHE, { keyPath: 'bookId' });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
    return dbPromise;
}

function reqToPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
    });
}

export async function requestPersistentStorage() {
    try {
        if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
            return await navigator.storage.persist();
        }
    } catch {
        // Ignore
    }
    return false;
}

export async function idbListBooks() {
    const db = await openDb();
    if (!db) {
        return Array.from(memStore.books.values()).map(deepClone);
    }
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const items = await reqToPromise(tx.objectStore(STORE_BOOKS).getAll());
    return Array.isArray(items) ? items : [];
}

export async function idbGetBook(bookId) {
    const id = String(bookId || '');
    if (!id) return null;
    const db = await openDb();
    if (!db) {
        return memStore.books.has(id) ? deepClone(memStore.books.get(id)) : null;
    }
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const item = await reqToPromise(tx.objectStore(STORE_BOOKS).get(id));
    return item || null;
}

export async function idbSaveBook(book) {
    if (!book || !book.bookId) {
        throw new Error('idbSaveBook requires book.bookId');
    }
    const record = deepClone({
        ...book,
        bookId: String(book.bookId),
        updatedAt: Date.now(),
    });
    const db = await openDb();
    if (!db) {
        memStore.books.set(record.bookId, record);
        return deepClone(record);
    }
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    await reqToPromise(tx.objectStore(STORE_BOOKS).put(record));
    return record;
}

export async function idbDeleteBook(bookId) {
    const id = String(bookId || '');
    if (!id) return false;
    const db = await openDb();
    if (!db) {
        return memStore.books.delete(id);
    }
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    await reqToPromise(tx.objectStore(STORE_BOOKS).delete(id));
    return true;
}

function defaultRuntimeState(chatId) {
    return {
        chatId: String(chatId || 'default'),
        turnCounter: 0,
        stickyMap: {},
        cooldownMap: {},
        mutedIds: [],
        updatedAt: Date.now(),
    };
}

export async function idbGetChatRuntimeState(chatId) {
    const id = String(chatId || 'default');
    const db = await openDb();
    const item = db
        ? await reqToPromise(db.transaction(STORE_RUNTIME, 'readonly').objectStore(STORE_RUNTIME).get(id))
        : memStore.runtime.has(id) ? deepClone(memStore.runtime.get(id)) : null;
    const state = { ...defaultRuntimeState(id), ...item };
    if (state.reuseAnchor?.mode === 'local') {
        state.reuseAnchor = null;
        state.holdReuse = false;
        state.stickyMap = {};
        state.cooldownMap = {};
        state.beforeTurn = null;
    }
    return state;
}

export async function idbSaveChatRuntimeState(chatId, state) {
    const id = String(chatId || 'default');
    const record = deepClone({
        ...defaultRuntimeState(id),
        ...(state || {}),
        chatId: id,
        updatedAt: Date.now(),
    });
    const db = await openDb();
    if (!db) {
        memStore.runtime.set(id, record);
        return deepClone(record);
    }
    const tx = db.transaction(STORE_RUNTIME, 'readwrite');
    await reqToPromise(tx.objectStore(STORE_RUNTIME).put(record));
    return record;
}

export async function idbGetSkillCache(bookId) {
    const id = String(bookId || '');
    if (!id) return {};
    const db = await openDb();
    if (!db) {
        return memStore.skillCache.has(id) ? deepClone(memStore.skillCache.get(id)) : {};
    }
    const tx = db.transaction(STORE_SKILL_CACHE, 'readonly');
    const item = await reqToPromise(tx.objectStore(STORE_SKILL_CACHE).get(id));
    return item && item.entries && typeof item.entries === 'object' ? item.entries : {};
}

export async function idbSaveSkillCache(bookId, cacheMap) {
    const id = String(bookId || '');
    if (!id) return {};
    const entries = cacheMap && typeof cacheMap === 'object' ? deepClone(cacheMap) : {};
    const record = { bookId: id, entries, updatedAt: Date.now() };
    const db = await openDb();
    if (!db) {
        memStore.skillCache.set(id, entries);
        return deepClone(entries);
    }
    const tx = db.transaction(STORE_SKILL_CACHE, 'readwrite');
    await reqToPromise(tx.objectStore(STORE_SKILL_CACHE).put(record));
    return entries;
}

export async function idbAppendRunLog(entry) {
    const record = deepClone({
        ...(entry || {}),
        ts: Date.now(),
    });
    const db = await openDb();
    if (!db) {
        memStore.logs.push({ id: memStore.logs.length + 1, ...record });
        if (memStore.logs.length > 100) memStore.logs.splice(0, memStore.logs.length - 100);
        return record;
    }
    const tx = db.transaction(STORE_LOGS, 'readwrite');
    await reqToPromise(tx.objectStore(STORE_LOGS).add(record));
    return record;
}

export async function idbListRunLogs(limit = 20) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 20));
    const db = await openDb();
    if (!db) {
        return memStore.logs.slice(-cap).reverse().map(deepClone);
    }
    const tx = db.transaction(STORE_LOGS, 'readonly');
    const all = await reqToPromise(tx.objectStore(STORE_LOGS).getAll());
    return (Array.isArray(all) ? all : []).slice(-cap).reverse();
}

export async function exportAllSnapshotJson() {
    const books = await idbListBooks();
    const db = await openDb();
    let runtimeStates = [];
    if (!db) {
        runtimeStates = Array.from(memStore.runtime.values()).map(deepClone);
    } else {
        const tx = db.transaction(STORE_RUNTIME, 'readonly');
        const all = await reqToPromise(tx.objectStore(STORE_RUNTIME).getAll());
        runtimeStates = Array.isArray(all) ? all : [];
    }
    return JSON.stringify(
        {
            format: 'loresense-snapshot-v1',
            exportedAt: new Date().toISOString(),
            books,
            runtimeStates,
        },
        null,
        2
    );
}

export async function importSnapshotJson(jsonStr) {
    const parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.books)) {
        throw new Error('无效的 LoreSense 快照格式');
    }
    let importedBooks = 0;
    for (const book of parsed.books) {
        if (book && book.bookId) {
            await idbSaveBook(book);
            importedBooks++;
        }
    }
    let importedStates = 0;
    if (Array.isArray(parsed.runtimeStates)) {
        for (const st of parsed.runtimeStates) {
            if (st && st.chatId) {
                await idbSaveChatRuntimeState(st.chatId, st);
                importedStates++;
            }
        }
    }
    return { importedBooks, importedStates };
}
