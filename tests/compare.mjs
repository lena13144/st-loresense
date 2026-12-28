// Replay saved gemini-decision-2 scores for the original demo (no Skill).
// This checks the selection pipeline. It does not measure a live model.
import { readFileSync } from 'node:fs';
import { cases, paraphrases } from './cases.mjs';
import assert from 'node:assert/strict';
import { matchEntryLexical, parseWorldbookJson } from '../engine/worldbook_adapter.js';
import { runSemanticWorldbookSearch } from '../engine/retrieval_engine.js';

const { entries } = parseWorldbookJson(readFileSync(new URL('../examples/demo-worldbook.json', import.meta.url), 'utf8'));
const tally = () => ({ truePositive: 0, falsePositive: 0, missed: 0 });
const scores = JSON.parse(readFileSync(new URL('./decision2-demo-scores.json', import.meta.url), 'utf8'));
const baseline = tally(), replay = tally();
function measure(stats, actual, wanted) {
    for (const id of actual) stats[wanted.includes(id) ? 'truePositive' : 'falsePositive']++;
    for (const id of wanted) if (!actual.includes(id)) stats.missed++;
}
for (const [mes, wanted] of [...cases, ...paraphrases]) {
    const direct = entries.filter(e => !e.constant && matchEntryLexical(e, mes).matched).map(e => +e.uid);
    const result = await runSemanticWorldbookSearch({
        entries, chatMessages: [{ is_user: true, mes }],
        config: { mode: 'decision', decisionKey: 'replay', decisionModel: 'gemini-decision-2',
            singleQuestion: 'graded', bypassCache: true, decisionThreshold: 0.55 },
        fetchImpl: async (_, init) => {
            const { input, questions } = JSON.parse(init.body);
            const answers = {};
            for (const [, i, uid] of input.matchAll(/^\[E(\d+)\] \(id=.+?:(\d+)\)/gm)) {
                answers['v_' + i] = { score: scores[mes][uid] * 3 };
            }
            assert.deepEqual(Object.keys(answers), Object.keys(questions));
            return Response.json({ answers });
        },
    });
    const found = result.selected.map(c => +c.entry.uid);
    measure(baseline, direct, wanted);
    assert.equal(result.modeUsed, 'decision');
    measure(replay, found, wanted);
    console.log(mes, '标注', wanted, '关键词', direct, 'Decision 历史评分回放', found);
}
console.table({ baseline, replay });
assert.deepEqual(baseline, { truePositive: 6, falsePositive: 4, missed: 25 });
assert.deepEqual(replay, { truePositive: 31, falsePositive: 27, missed: 0 });
