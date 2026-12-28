// Fixed, hand-labelled checks on the bundled book. No API calls or private chat data.
import { readFileSync } from 'node:fs';
import { cases } from './cases.mjs';
import assert from 'node:assert/strict';
import { matchEntryLexical, parseWorldbookJson } from '../engine/worldbook_adapter.js';
import { runSemanticWorldbookSearch } from '../engine/retrieval_engine.js';

const { entries } = parseWorldbookJson(readFileSync(new URL('../examples/demo-worldbook.json', import.meta.url), 'utf8'));
const tally = () => ({ truePositive: 0, falsePositive: 0, missed: 0 });
const baseline = tally(), enhanced = tally();
function measure(stats, actual, wanted) {
    for (const id of actual) stats[wanted.includes(id) ? 'truePositive' : 'falsePositive']++;
    for (const id of wanted) if (!actual.includes(id)) stats.missed++;
}
for (const [mes, wanted] of cases) {
    const direct = entries.filter(e => !e.constant && matchEntryLexical(e, mes).matched).map(e => +e.uid);
    const result = await runSemanticWorldbookSearch({
        entries, chatMessages: [{ is_user: true, mes }], config: { mode: 'local', bypassCache: true },
    });
    const found = result.selected.map(c => +c.entry.uid);
    measure(baseline, direct, wanted);
    measure(enhanced, found, wanted);
    console.log(mes, '标注', wanted, '关键词', direct, '本地', found);
}
console.table({ baseline, enhanced });
assert.ok(enhanced.truePositive > baseline.truePositive);
assert.ok(enhanced.falsePositive <= baseline.falsePositive);
