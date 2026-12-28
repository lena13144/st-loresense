// Participant names are context, never text to feed into the author's triggers.
// Work from the responding character supplied by the host, not every past speaker.
export function speakerNames(charName, aliases) {
    const name = charName.trim();
    if (!name) return [];
    const matches = aliases.filter(a => a.patterns.includes(name));
    // Ambiguous nicknames should not activate multiple people's profiles.
    return matches.length === 1 ? [...new Set([name, ...matches[0].patterns])] : [name];
}

// A name alone can occur on dozens of unrelated chapters. Require an authored
// title and profile metadata. Never use an inferred title from the first key.
function profileOwner(entry, names) {
    if (!names.length || entry.useRegex || entry.stPassthrough?.extensions?.loresense?.keywordOnly) return '';
    const raw = entry.stPassthrough;
    if (raw && ![raw.comment, raw.name, raw.title].some(t => typeof t === 'string' && t.trim())) return '';
    const title = entry.title?.trim() || '';
    for (const name of names) {
        if (!name || name.startsWith('/')) continue;
        if (!title.includes(name) || (title !== name && ![].concat(entry.keys ?? entry.key ?? []).includes(name))) continue;
        // Do not infer a participant from a mere substring of a longer name.
        const rest = title.replace(name, ' ');
        const suffix = title.slice(title.indexOf(name) + name.length);
        const prefix = title.slice(0, title.indexOf(name));
        if (/[\p{L}\p{N}]$/u.test(prefix) || /^[\p{L}\p{N}]/u.test(suffix)) continue;
        const profileLabel = /性格|语气|口吻|说话方式|人物档案|角色档案|人物设定|人设|称呼|personality|speech style|character profile/iu.test(rest);
        const profileFields = /^[ \t#>*_-]*(?:(?:人物)?姓名|角色档案|人物档案|性格|说话方式|personality|speech style|character profile)\s*[:：]/imu
            .test(String(entry.content || '').slice(0, 512));
        if (profileLabel || profileFields) return name;
    }
    return '';
}

export function sceneProfiles(entries, speakers, aliases, windowFor) {
    const active = new Map(), others = new Set();
    if (!speakers.length) return { active, others };
    const books = new Set();
    for (const entry of entries) {
        if (!windowFor(entry).semWindowSize) continue;
        const name = profileOwner(entry, speakers);
        if (name) {
            active.set(entry.id, name);
            books.add(entry.bookId);
        }
    }
    // Only damp incidental full-text overlap in a book where the responding
    // character was positively identified. Never veto a model recommendation.
    const participants = new Map();
    for (const entry of entries) {
        if (!books.has(entry.bookId) || active.has(entry.id)) continue;
        const query = windowFor(entry);
        if (!participants.has(query)) participants.set(query, new Set(
            query.recentSpeakers.flatMap(name => speakerNames(name, aliases))));
        const keys = [].concat(entry.keys ?? entry.key ?? []);
        if (keys.some(k => participants.get(query).has(k))) continue;
        if (profileOwner(entry, keys)) others.add(entry.id);
    }
    return { active, others };
}

// Change the order of tied siblings only. A chapter title cannot tell us if
// another passage contains a complementary memory or a different viewpoint.
export function orderSiblings(selected, termsFor) {
    const groups = new Map();
    selected.forEach((hit, index) => {
        const title = hit.title?.normalize('NFKC').trim().toLowerCase();
        if (!title || hit.isSticky || hit.entry.group || hit.entry.useRegex ||
            hit.entry.stPassthrough?.extensions?.loresense?.keywordOnly) return;
        const stem = title.replace(/(?:[\s·.\-_:]*第[零一二三四五六七八九十百\d]+[章节回幕卷篇]|[\s·.\-_:]+(?:part|ch(?:apter)?)\s*\d+|\((?:[上中下]|\d+)\))$/iu, '').trim();
        if (stem.length < 2) return;
        const key = JSON.stringify([hit.entry.bookId, stem, hit.entry.scanDepth, hit.score, hit.entry.order ?? 100]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(index);
    });
    for (const slots of groups.values()) {
        if (slots.length < 2) continue;
        const counts = new Map();
        const rows = slots.map(i => {
            const hit = selected[i];
            const terms = new Set([...termsFor(hit), ...(hit.matchedKeys || [])]);
            for (const t of terms) counts.set(t, (counts.get(t) || 0) + 1);
            return {hit, terms};
        });
        for (const row of rows) row.support = [...row.terms].filter(t => counts.get(t) === 1).length;
        rows.sort((a,b) => b.support - a.support);
        slots.forEach((slot,i) => { selected[slot] = rows[i].hit; });
    }
}
