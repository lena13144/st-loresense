import { canManage } from './native.js';
import { isExternalIndexedEntry } from './worldbook_adapter.js';

function unavailable(entry, nativeBodies) {
    if (entry.disabled || entry.disable) return '已禁用';
    if (!entry.constant && entry.scanDepth === 0) return '扫描深度为 0';
    if (isExternalIndexedEntry(entry)) return '外部索引';
    if (entry._native) {
        if (entry.constant) return '酒馆常驻';
        if (!canManage(entry)) return '酒馆特殊规则';
    } else if (nativeBodies.has(entry.content.trim())) return '原生书已有此正文';
    return '';
}

// Book IDs isolate identical UIDs. Save explicit UIDs even for "select all":
// a new entry in the same book must never inherit that action.
export function bookScopes(books, selection = {}) {
    const nativeBodies = new Set(books.filter(b => b.source === 'st')
        .flatMap(b => b.entries.filter(e => !e.disabled).map(e => e.content.trim())));
    return books.map(book => {
        const saved = selection?.[book.bookId];
        const selected = new Set(Array.isArray(saved) ? saved : []);
        const blocked = new Map();
        for (const entry of book.entries) {
            const reason = unavailable(entry, nativeBodies);
            if (reason) blocked.set(entry.uid, reason);
        }
        return { ...book, selected, blocked };
    });
}

export const isSelected = (book, entry) => !book.blocked.has(entry.uid) && book.selected.has(entry.uid);

export function selectedBooks(books) {
    return books.map(book => ({ ...book, entries: book.entries.filter(e => isSelected(book, e)) }))
        .filter(book => book.entries.length);
}

// Operate on the full filter result, independent of which rows are rendered.
export function changeSelection(selection, targets, action) {
    const next = new Map(Object.entries(selection || {}));
    for (const { book, entries } of targets) {
        const { bookId, selected, blocked } = book;
        for (const { uid } of entries) {
            if (blocked.has(uid)) continue;
            if (action === 'select' || (action === 'invert' && !selected.has(uid))) selected.add(uid);
            else selected.delete(uid);
        }
        if (selected.size) next.set(bookId, [...selected]);
        else next.delete(bookId);
    }
    return Object.fromEntries(next);
}
