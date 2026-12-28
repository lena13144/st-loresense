// Explicit opt-in only. Run "node tests/decision-live.mjs" with GEMINI_API_KEYS set.
import fs from 'node:fs';
import { cases, paraphrases } from './cases.mjs';
import { parseWorldbookJson, matchEntryLexical } from '../engine/worldbook_adapter.js';
import { parseDecisionKeys, runSemanticWorldbookSearch } from '../engine/retrieval_engine.js';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const keys = parseDecisionKeys(process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY);
if (!keys.length) throw Error('Set GEMINI_API_KEYS to run this live test.');
const skill = process.argv[6] ?? 'none';
if (!['none', 'compact', 'full'].includes(skill)) throw Error('Choose none, compact or full for Skill.');
const bookPath = skill === 'none' ? '../examples/demo-worldbook.json' : '../examples/demo-worldbook-skill.json';
const { entries: catalog } = parseWorldbookJson(fs.readFileSync(new URL(bookPath, import.meta.url), 'utf8'));
if (skill !== 'none' && !catalog.every(e => e.constant || e.skillMeta?.version === 2)) throw Error('Incomplete Skill V2 book.');
const pure = process.argv[5] === 'pure';
const probe = process.argv[4] === 'probe';
if (probe && (!pure || skill !== 'full')) throw Error('Use probe pure full with a separate output file.');
const config = {
    enableLinkExpansion: !pure, skipLocalRanking: pure,
    ...(pure ? { maxHops: 0 } : {}),
    mode: 'decision', decisionBase: endpoint, decisionModel: 'gemini-decision-2', decisionKeys: keys,
    singleQuestion: 'graded', decisionV2: true, crossfire: true, compactSkill: skill !== 'full',
    decisionThreshold: 0.55, bypassCache: true, timeoutMs: 30000,
};
const path = process.argv[2] || 'decision-live.jsonl';
const log = obj => fs.appendFileSync(path, JSON.stringify(obj) + '\n');
if (!fs.existsSync(path)) log({ model: config.decisionModel, threshold: config.decisionThreshold, created: new Date(), pure, skill, keyCount: keys.length,
    skipLocalRanking: config.skipLocalRanking, enableLinkExpansion: config.enableLinkExpansion, maxHops: config.maxHops, crossfire: config.crossfire, probe });
const previous = fs.readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
if ((previous[0].skill ?? 'none') !== skill || !!previous[0].pure !== pure || previous[0].model !== config.decisionModel || previous[0].threshold !== config.decisionThreshold) throw Error('Use a fresh output file.');
if (!!previous[0].probe !== probe) throw Error('Keep probe and benchmark results separate.');
const done = new Set(previous.filter(row => row.complete).map(row => JSON.stringify([row.mes, row.omit])));
const all = [...cases, ...paraphrases];
// Remove a possible source of contextual evidence or the unrelated orphanage card (UID 9).
const suite = probe ? [[13,8,7], [22,2], [12,7], [15,11], [3,5], [1,1], [7,2]]
    .flatMap(([n, ...ids]) => [...ids, 9].map(uid => [...all[n - 1], uid]))
    : process.argv[4] === 'all' ? all : process.argv[4] === 'extra' ? paraphrases : cases;
const limit = Number(process.argv[3] || suite.length);
let n = 0;
for (const [mes, wanted, omit] of suite) {
    if (done.has(JSON.stringify([mes, omit])) || n >= limit) continue;
    const entries = probe ? catalog.filter(e => +e.uid !== omit) : catalog;
    n++;
    const params = { entries, chatMessages: [{ is_user: true, mes }] };
    const lexical = entries.filter(e => !e.constant && matchEntryLexical(e, mes).matched).map(e => +e.uid);
    const local = pure ? undefined : (await runSemanticWorldbookSearch({ ...params, config: { mode: 'local', bypassCache: true } })).selected.map(c => +c.entry.uid);
    const calls = [];
    const fetchImpl = async (url, init) => {
        if (url !== endpoint) throw Error('Unexpected endpoint');
        const body = JSON.parse(init.body);
        if (body.model !== config.decisionModel) throw Error('Unexpected model');
        if (pure && body.input.includes('引出 (')) throw Error('Unexpected local link provenance');
        const call = { slot: 1 + keys.indexOf(init.headers['x-goog-api-key']), questions: Object.keys(body.questions).length };
        if (skill !== 'none') {
            const cards = body.input.split('\n').filter(line => /^\[E\d+\]/.test(line));
            if (cards.length !== call.questions || cards.some(card => !card.includes('摘要:') ||
                (skill === 'full') !== card.includes('触发时机:') || (skill === 'full') !== card.includes('反例:'))) {
                throw Error('Skill fields mismatch');
            }
            call.skillCards = cards.length;
        }
        calls.push(call);
        const start = Date.now();
        try {
            const res = await fetch(url, { ...init, redirect: 'error' });
            call.status = res.status;
            const obj = await res.clone().json().catch(() => ({}));
            if (res.ok) {
                call.answers = Object.keys(obj.answers || {}).length;
                call.fields = Object.keys(obj);
                call.usage = Object.fromEntries(Object.entries(obj.usageMetadata || obj.usage || {}).filter(([,v]) => typeof v === 'number'));
            } else {
                call.error = String(obj.error?.status || 'request failed').slice(0, 48);
                call.retrySeconds = Number(String(obj.error?.message || '').match(/retry in\s+([\d.]+)s/i)?.[1]) || undefined;
            }
            return res;
        } catch (e) {
            call.error = e.cause?.code || e.name;
            throw e;
        } finally { call.ms = Date.now() - start; }
    };
    const warn = console.warn;
    let result;
    try {
        console.warn = () => {};
        result = await runSemanticWorldbookSearch({ ...params, config, fetchImpl });
    } finally { console.warn = warn; }
    const graded = [...result.selected, ...result.dropped].filter(c => Number.isFinite(c.scores?.activation));
    if (pure && graded.some(c => c.bm25Score > 0 || c.sources.includes('two_hop') || c.provenance)) throw Error('Unexpected local evidence');
    const expected = entries.filter(e => !e.disabled && !e.constant && !matchEntryLexical(e, mes).secondaryFailed);
    const ok = calls.filter(c => c.status === 200);
    const complete = result.modeUsed === 'decision' && !result.fallbackNote && !result.reused &&
        ok.length > 0 && ok.every(c => c.questions === c.answers) &&
        graded.length === expected.length && expected.every(e => graded.some(c => c.id === e.id));
    const predicted = complete ? result.selected.map(c => +c.entry.uid) : null;
    const scores = Object.fromEntries(graded.map(c => [c.entry.uid, c.score]));
    const row = { mes, omit, wanted: probe ? undefined : wanted, lexical, local, predicted, scores, complete, calls, ms: result.tookMs,
        strategy: result.trace.strategyUsed, crossfireRan: result.trace.crossfireRan, crossfirePoolSize: result.trace.crossfirePoolSize };
    log(row);
    console.log(JSON.stringify(!complete || n === 1 ? row : { mes, predicted, wanted, ms: result.tookMs }));
    if (!complete) { process.exitCode = 1; break; }
}
