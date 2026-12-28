import { parseWorldbookJson, isExternalIndexedEntry } from './worldbook_adapter.js';

// Read ST's resolved list so global, character, extra, chat and persona books
// have exactly the same scope as this generation. Keep the original hash for ST.
export function nativeBooks(rows, defaults = {}) {
    const byBook = new Map();
    for (const row of rows) {
        if (!row.world || row.uid == null) continue;
        if (!byBook.has(row.world)) byBook.set(row.world, new Map());
        byBook.get(row.world).set(String(row.uid), row);
    }
    return Array.from(byBook, ([name, items]) => {
        const raw = [...items.values()];
        const book = parseWorldbookJson(raw, { bookId: 'st:' + name, bookName: name });
        book.entries.forEach((entry, i) => {
            const row = raw[i];
            entry._native = row;
            entry.caseSensitive = row.caseSensitive ?? defaults.world_info_case_sensitive ?? false;
            entry.matchWholeWords = row.matchWholeWords ?? defaults.world_info_match_whole_words ?? false;
        });
        return { ...book, source: 'st' };
    });
}

export function canManage(entry) {
    const row = entry._native;
    // Leave author-controlled activations, delayed recursion and dynamic key macros to ST.
    return !row || (!row.decorators?.length && !row.delayUntilRecursion &&
        !row.matchPersonaDescription && !row.matchCharacterDescription && !row.matchCharacterPersonality &&
        !row.matchCharacterDepthPrompt && !row.matchScenario && !row.matchCreatorNotes &&
        ![...entry.keys, ...entry.secondaryKeys].some(k => /\{\{(?!char\}\}|user\}\})/i.test(k)));
}

export const nativeId = row => 'st:' + row.world + ':' + row.uid;

// Called only on the next real scan after an interceptor has prepared a plan.
// ST applies character filters, timers, groups, probability, placement and tokens.
export function planNativeScan(entries, result, precision) {
    const managed = new Map(entries.filter(e => e._native && !e.constant && !e.disabled &&
        canManage(e) && !isExternalIndexedEntry(e)).map(e => [e.id, e]));
    const selected = new Set(result.selected.map(hit => hit.id));
    return buckets => {
        const force = new Map();
        for (const rows of Object.values(buckets)) {
            if (!Array.isArray(rows)) continue;
            rows.forEach((row, i) => {
                const id = nativeId(row);
                const entry = managed.get(id);
                if (!entry || row.disable || row.constant || row.content !== entry.content) return;
                const include = selected.has(id);
                if (row.sticky || row.cooldown || row.delay) {
                    // A decorator would change the entry hash and invalidate ST's timers.
                    if (include) force.set(id, { ...entry._native });
                } else if (include || precision) {
                    // Decorate a disposable scan copy so ST keeps its own sort order.
                    const directive = include ? '@@activate' : '@@dont_activate';
                    rows[i] = { ...row, content: directive + '\n' + row.content };
                }
            });
        }
        return [...force.values()];
    };
}

export function withNativeOutcome(result, activated, managed = []) {
    const ids = new Set(Array.from(activated, nativeId));
    const adopted = hit => !hit.entry._native || ids.has(hit.id);
    const suggested = [...result.pinned, ...result.selected];
    const proposed = new Set(suggested.map(hit => hit.id));
    const nativeExtra = managed.filter(e => e._native && ids.has(e.id) && !proposed.has(e.id));
    return {
        ...result,
        confirmed: true,
        nativeExtra,
        pinned: result.pinned.filter(adopted),
        selected: result.selected.filter(adopted),
        dropped: [...result.dropped.filter(h => !ids.has(h.id)), ...suggested.filter(h => !adopted(h))
            .map(h => ({ ...h, reason: '酒馆未采用 · 检查分组、概率、时效或预算' }))],
    };
}
