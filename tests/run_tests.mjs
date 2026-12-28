/**
 * LoreSense - Automated Test Suite (Zero External Dependencies, Node.js ESM)
 * Covers all 12 core scenarios across worldbook adapter, query builder,
 * retrieval engine (local/rerank/decision/hybrid/1-shot LLM), injector, and storage.
 */

import { registerRetrievalTests } from './retrieval.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    SELECTIVE_LOGIC,
    parseWorldbookJson,
    exportWorldbookJson,
    resolveReadOnlyMacros,
    safeCompileRegex,
    matchEntryLexical,
    buildLinkGraph,
    buildScanCardText,
} from '../engine/worldbook_adapter.js';
import { buildRpQuery } from '../engine/query_builder.js';
import { mergeCachedSkillMeta, generateWorldbookSkillMeta } from '../engine/skill_builder.js';
import {
    computeBm25Scores,
    requestDecisionApi,
    runSemanticWorldbookSearch,
    clearSwipeCache,
} from '../engine/retrieval_engine.js';
import { packWorldbookEntries, formatPromptPayload } from '../engine/injector.js';
import {
    idbListBooks,
    idbSaveBook,
    idbDeleteBook,
    idbGetChatRuntimeState,
    idbSaveChatRuntimeState,
    exportAllSnapshotJson,
    importSnapshotJson,
} from '../engine/storage.js';

const DEMO_RAW = JSON.parse(fs.readFileSync(new URL('../examples/demo-worldbook.json', import.meta.url), 'utf8'));

function createJsonResponse(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() { return payload; },
        async text() { return JSON.stringify(payload); },
    };
}

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

test('Test 1: 解析 demo-worldbook.json 并验证蓝灯常驻、绿灯条目与双向无损导出', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo', bookName: '雾港编年史' });
    assert.equal(parsed.entries.length, 12);
    assert.equal(parsed.stats.constant, 1);
    assert.equal(parsed.stats.active, 12);

    const sampleRaw = structuredClone(DEMO_RAW);
    sampleRaw.entries['0'].customStField = 'sentinel-42';
    sampleRaw.entries['0'].extensions = { keepMe: true };
    const parsedExt = parseWorldbookJson(sampleRaw, { bookId: 'ext_test' });
    const exported = exportWorldbookJson(parsedExt);
    assert.equal(Object.keys(exported.entries).length, 12);
    assert.equal(exported.entries['0'].customStField, 'sentinel-42');
    assert.equal(exported.entries['0'].extensions.keepMe, true);

    const card = buildScanCardText(parsed.entries[1], { charName: '沈清秋', userName: '林雾' });
    assert.ok(card.includes('沈清秋') && card.includes('霜鸣刃'));
});

test('Test 2: ST 宏只读替换（保留状态变量宏）与 ReDoS/非法正则安全降级', async () => {
    const tpl = '{{user}}看着{{char}}，HP={{getvar::hp}}，好感={{setvar::aff::10}}';
    const out = resolveReadOnlyMacros(tpl, { charName: '沈清秋', userName: '林雾' });
    assert.ok(out.includes('林雾') && out.includes('沈清秋'));
    assert.ok(out.includes('{{getvar::hp}}'));
    assert.ok(out.includes('{{setvar::aff::10}}'));

    const goodRe = safeCompileRegex('/雾港|钟楼/i');
    assert.ok(goodRe instanceof RegExp);
    assert.equal(goodRe.test('今夜雾港起风'), true);

    assert.equal(safeCompileRegex('/[unclosed(/i'), null);
    assert.equal(safeCompileRegex('/(a+)+$/'), null);
    assert.equal(safeCompileRegex('/([a-zA-Z]+)*b/'), null);
});

test('Test 3: matchEntryLexical 完整验证 AND_ANY、AND_ALL 与 NOT_ANY 硬排除护栏', async () => {
    const base = {
        uid: '101',
        keys: ['黑市', '旧港区'],
        secondaryKeys: ['暗号', '提灯'],
        selective: true,
        content: '午夜提灯报暗号进入黑市',
    };

    const andAny = { ...base, selectiveLogic: SELECTIVE_LOGIC.AND_ANY };
    assert.equal(matchEntryLexical(andAny, '我们在旧港区见到了提灯人').matched, true);
    assert.equal(matchEntryLexical(andAny, '我们在旧港区散步').matched, false);

    const andAll = { ...base, selectiveLogic: SELECTIVE_LOGIC.AND_ALL };
    assert.equal(matchEntryLexical(andAll, '黑市入口需要提灯并核对暗号').matched, true);
    assert.equal(matchEntryLexical(andAll, '黑市入口只需要提灯').matched, false);

    const notAny = {
        ...base,
        keys: ['圣堂'],
        secondaryKeys: ['观光', '游客'],
        selectiveLogic: SELECTIVE_LOGIC.NOT_ANY,
    };
    const okRes = matchEntryLexical(notAny, '潜入圣堂地下室调查');
    assert.equal(okRes.matched, true);
    assert.equal(okRes.excluded, false);

    const vetoRes = matchEntryLexical(notAny, '陪游客去圣堂观光拍照');
    assert.equal(vetoRes.matched, false);
    assert.equal(vetoRes.excluded, true);
});

test('Test 4: buildRpQuery 短句与代词自适应扩窗并展开实体', async () => {
    const msgs = [
        { role: 'user', name: '林雾', mes: '我们在白鸦圣堂地下室发现了「灰烬档案馆」的印章。' },
        { role: 'assistant', name: '沈清秋', mes: '那是大执事留下的信物，千万别在钟楼提起它。' },
        { role: 'user', name: '林雾', mes: '他还在那里吗？' },
    ];
    const q = buildRpQuery(msgs, { charName: '沈清秋', userName: '林雾', scanDepth: 1 });
    assert.equal(q.isShortOrDeictic, true);
    assert.ok(q.qSem.includes('灰烬档案馆'));
    assert.ok(q.mentionedEntities.includes('灰烬档案馆'));
    assert.ok(q.cacheKey.startsWith('lsq_'));
});

test('Test 5: 纯本地模式 (local) 零 API 检索与 buildLinkGraph 2-hop 扩散', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    const graph = buildLinkGraph(parsed.entries);
    const hop1 = (graph.get('demo:6') || []).map((e) => e.targetId);
    assert.ok(hop1.includes('demo:7'), '赤铜怀表应链接至渡鸦邮局');
    const hop2 = (graph.get('demo:7') || []).map((e) => e.targetId);
    assert.ok(hop2.includes('demo:8'), '渡鸦邮局应链接至灰烬档案馆');

    const bm25 = computeBm25Scores(parsed.entries, '赤铜怀表');
    assert.ok((bm25.get('demo:6') || 0) > 0.5);

    let fetchCount = 0;
    clearSwipeCache();
    const res = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '我低头摩挲着掌心的赤铜怀表，表盖微微发烫。' }],
        config: { mode: 'local', enableLinkExpansion: true, maxHops: 2 },
        fetchImpl: async () => { fetchCount++; throw new Error('should not call fetch'); },
    });

    assert.equal(fetchCount, 0);
    const ids = res.selected.map((s) => s.id);
    assert.ok(ids.includes('demo:6'), '直接命中赤铜怀表');
    assert.ok(ids.includes('demo:7'), '1-hop 命中渡鸦邮局');
    assert.ok(ids.includes('demo:8'), '2-hop 命中灰烬档案馆');
});

test('Test 6: 全量 Decision 模式——无关键词隐喻精准命中且保守 need 不会卡死相关条目', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    const playerMsg = '她下意识攥紧发凉的左手腕，皮肤下仿佛有一圈无形铁丝越收越紧，痛得她几乎喘不过气。';

    const curseEntry = parsed.entries.find((e) => e.id === 'demo:2');
    assert.equal(matchEntryLexical(curseEntry, playerMsg).matched, false, '原生关键词必须为 0 命中');

    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const answers = {};
        const lines = String(body.input || body.state || '').split('\n');
        for (const line of lines) {
            const m = /^\[E(\d+)\]\s*(.*)$/.exec(line);
            if (!m) continue;
            const i = m[1];
            const txt = m[2];
            if (txt.includes('(id=demo:2)')) {
                // Relevant (tier 2) with conservative need=0.18 and neutral vibe=0.70 must NOT be choked!
                answers[`r_${i}`] = { score: 2.0 };
                answers[`v_${i}`] = { noul: 0.70 };
                answers[`n_${i}`] = { noul: 0.18 };
            } else {
                answers[`r_${i}`] = { score: 0.2 };
                answers[`v_${i}`] = { noul: 0.80 };
                answers[`n_${i}`] = { noul: 0.05 };
            }
        }
        return createJsonResponse({ answers });
    };

    clearSwipeCache();
    const res = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: playerMsg }],
        config: {
            mode: 'decision',
            decisionKey: 'AIzaTest',
            decisionModel: 'gemini-decision-1',
        },
        fetchImpl: mockFetch,
    });

    assert.equal(res.modeUsed, 'decision');
    assert.ok(res.selected.some((s) => s.id === 'demo:2'), '无关键词隐喻即使 need 保守也必须命中缚魂银契');
    assert.equal(res.selected.length, 1, '无关条目仍应被拦住');
});

test('Test 7: Decision 防出戏硬拦截 + 关键词显式命中保底放行 + 连续分数归一化', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const answers = {};
        const lines = String(body.input || body.state || '').split('\n');
        for (const line of lines) {
            const m = /^\[E(\d+)\]\s*(.*)$/.exec(line);
            if (!m) continue;
            const i = m[1];
            const txt = m[2];
            if (txt.includes('孤儿院纵火案')) {
                answers[`r_${i}`] = { score: 2.1 };
                answers[`v_${i}`] = { noul: 0.11 }; // Hard veto!
                answers[`n_${i}`] = { noul: 0.2 };
            } else if (txt.includes('白昼社交')) {
                answers[`r_${i}`] = { score: 2.8 };
                answers[`v_${i}`] = { noul: 0.94 };
                answers[`n_${i}`] = { noul: 0.90 };
            } else if (txt.includes('霜鸣刃')) {
                // Explicit keyword hit with conservative Decision score should still pass when vibe is fine
                answers[`r_${i}`] = { score: 1.0 };
                answers[`v_${i}`] = { noul: 0.80 };
                answers[`n_${i}`] = { noul: 0.10 };
            } else {
                answers[`r_${i}`] = { score: 0.1 };
                answers[`v_${i}`] = { noul: 0.5 };
                answers[`n_${i}`] = { noul: 0.05 };
            }
        }
        return createJsonResponse({ answers });
    };

    const rawDec = await requestDecisionApi('[E0] test', { r_0: { type: 'score' } }, {
        decisionKey: 'AIzaTest',
        decisionModel: 'gemini-decision-1',
    }, { fetchImpl: mockFetch });
    assert.ok(rawDec.answers);

    clearSwipeCache();
    const res = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '今天上午阳光真温暖，擦完霜鸣刃去街角买杯少冰咖啡配肉桂卷吧！' }],
        config: {
            mode: 'auto',
            decisionKey: 'AIzaTest',
            vibeFloor: 0.25,
        },
        fetchImpl: mockFetch,
    });

    const selectedIds = res.selected.map((s) => s.id);
    assert.ok(selectedIds.includes('demo:4'), '高 vibe 日常状态应注入');
    assert.ok(selectedIds.includes('demo:1'), '关键词明确命中且 vibe 正常时应保底放行');
    const sword = res.selected.find((s) => s.id === 'demo:1');
    assert.ok(sword && sword.scores.rel < 0.4, 'score=1.0 应连续归一化为 1/3 (~0.333)，不得跳变为 1.0');
    assert.ok(!selectedIds.includes('demo:9'), 'vibe=0.11 的沉重黑历史必须被防出戏硬拦截');
    assert.ok(res.dropped.some((d) => d.id === 'demo:9' && d.reason.includes('氛围')));
});

test('Test 9: 互斥组 group 竞争仲裁、sticky 续期与 cooldown 冷却状态更新', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    clearSwipeCache();

    // Turn 1: Trigger both mood group entries (白昼+午夜) + sticky(暴雨) + cooldown(血月)
    const t1 = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '白昼与午夜交替之际，暴雨封港，天边升起血月！' }],
        runtimeState: { chatId: 'c1', turnCounter: 0, stickyMap: {}, cooldownMap: {}, mutedIds: [] },
        config: { mode: 'local' },
    });

    const ids1 = t1.selected.map((s) => s.id);
    const moodWinners = ids1.filter((id) => id === 'demo:4' || id === 'demo:5');
    assert.equal(moodWinners.length, 1, '互斥组 char_mood_state 只能胜出 1 条');
    assert.ok(ids1.includes('demo:10'), 'Turn 1 命中暴雨戒严');
    assert.ok(ids1.includes('demo:11'), 'Turn 1 命中血月停摆');

    // Turn 2: No mention of 暴雨, still mentions 血月 -> 暴雨 stays via sticky, 血月 blocked via cooldown
    const t2 = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '头顶的血月依然悬在钟楼上方。' }],
        runtimeState: t1.nextRuntimeState,
        config: { mode: 'local' },
    });

    const ids2 = t2.selected.map((s) => s.id);
    assert.ok(ids2.includes('demo:10'), 'Turn 2 暴雨戒严应通过 sticky 续期保留');
    assert.ok(!ids2.includes('demo:11'), 'Turn 2 血月停摆应处于 cooldown 冷却被拦截');
});

test('Test 10: 绝不截断单条正文，且不设死板条数上限', async () => {
    const longBody = '甲'.repeat(600);
    const shortEntries = Array.from({ length: 12 }, (_, i) => ({
        id: `s_${i}`,
        title: `短设定 ${i}`,
        score: 0.9 - i * 0.01,
        entry: { id: `s_${i}`, title: `短设定 ${i}`, order: 100 - i, content: `完整短设定内容_${i}_绝不截断` },
    }));
    const oversized = {
        id: 'huge',
        title: '超长设定',
        score: 0.5,
        entry: { id: 'huge', title: '超长设定', order: 50, content: longBody },
    };

    const packed = packWorldbookEntries({
        selected: [...shortEntries, oversized],
        maxTotalChars: 500,
    });

    // All 12 short entries fit (~180 chars total), oversized (600 chars) goes to overflowedEntries intact
    assert.equal(packed.injectedEntries.length, 12, '12 条短世界书全部完整进场，不被 maxScenes 误杀');
    assert.equal(packed.overflowedEntries.length, 1);
    for (const item of packed.injectedEntries) {
        assert.equal(item.entry.content.endsWith('绝不截断'), true);
    }

    const formatted = formatPromptPayload(packed.injectedEntries, { defaultDepth: 3 });
    assert.equal(formatted.depth, 3);
    assert.ok(formatted.text.includes('<loresense_worldbook>'));
});

test('Test 11: 超时熔断优雅退化至本地 + Swipe 0ms 缓存命中', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    const slowFetch = (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted due to timeout')));
    });

    clearSwipeCache();
    const res1 = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '拔出霜鸣刃！' }],
        config: {
            mode: 'decision',
            decisionBase: 'https://slow.local/v1/systemone',
            decisionKey: 'k',
            decisionModel: 'subq-snap-1.3',
            timeoutMs: 220,
        },
        fetchImpl: slowFetch,
    });

    assert.equal(res1.modeUsed, 'local', '超时后必须优雅降级到本地模式');
    assert.ok(res1.selected.some((s) => s.id === 'demo:1'), '降级后仍应靠本地关键词命中霜鸣刃');

    // Successful call populates Swipe cache; degraded timeout must NOT poison cache
    const okFetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ answers: { r_0: { score: 3 }, v_0: { noul: 0.9 }, n_0: { noul: 0.9 } } }),
    });
    const resOk = await runSemanticWorldbookSearch({
        entries: parsed.entries.slice(0, 2),
        chatMessages: [{ is_user: true, name: '林雾', mes: '拔出霜鸣刃！' }],
        config: {
            mode: 'decision',
            decisionBase: 'https://ok.local/v1/systemone',
            decisionKey: 'k',
            decisionModel: 'subq-snap-1.3',
            timeoutMs: 0,
        },
        fetchImpl: okFetch,
    });
    assert.equal(resOk.modeUsed, 'decision');

    // Swipe cache hit on identical turn
    const res2 = await runSemanticWorldbookSearch({
        entries: parsed.entries.slice(0, 2),
        chatMessages: [{ is_user: true, name: '林雾', mes: '拔出霜鸣刃！' }],
        config: {
            mode: 'decision',
            decisionBase: 'https://ok.local/v1/systemone',
            decisionKey: 'k',
            decisionModel: 'subq-snap-1.3',
            timeoutMs: 0,
        },
        fetchImpl: async () => { throw new Error('Swipe cache hit should not call fetch'); },
    });

    assert.equal(res2.reused, true, '相同对话轮次 Swipe 应命中 0ms 缓存');
    assert.equal(res2.tookMs, 0);
});

test('Test 12: 存储模块内存降级 CRUD 与快照导出/导入往返一致性', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'snap_book', bookName: '快照测试书' });
    await idbSaveBook(parsed);
    const listed = await idbListBooks();
    assert.ok(listed.some((b) => b.bookId === 'snap_book'));

    await idbSaveChatRuntimeState('chat_snap', { turnCounter: 5, stickyMap: { 'snap_book:10': 7 }, cooldownMap: {}, mutedIds: ['snap_book:9'] });
    const st = await idbGetChatRuntimeState('chat_snap');
    assert.equal(st.turnCounter, 5);
    assert.deepEqual(st.mutedIds, ['snap_book:9']);

    const snapJson = await exportAllSnapshotJson();
    await idbDeleteBook('snap_book');
    assert.equal((await idbListBooks()).some((b) => b.bookId === 'snap_book'), false);

    const restored = await importSnapshotJson(snapJson);
    assert.ok(restored.importedBooks >= 1);
    assert.equal((await idbListBooks()).some((b) => b.bookId === 'snap_book'), true);
});

test('Test 13: 默认不硬编码 max_tokens/temperature/关思考，且 0=不限制原样透传', async () => {
    const capturedBodies = [];
    const captureFetch = async (_url, init) => {
        capturedBodies.push(JSON.parse(init.body));
        return createJsonResponse({
            choices: [{ message: { content: JSON.stringify({ items: [{ uid: '0', description: '霜鸣刃', triggerWhen: '拔剑时触发' }] }) } }],
        });
    };

    const longMsg = '长对话内容'.repeat(400); // 2000 chars (> old 1400/460 caps)
    const q = buildRpQuery([{ role: 'user', name: '林雾', mes: longMsg }], { scanDepth: 20 });
    assert.ok(q.qSem.includes(longMsg), '默认不应对对话做静默短截断');

    const sampleEntries = [{ uid: '0', title: '霜鸣刃', keys: ['霜鸣刃'], content: longMsg }];
    await generateWorldbookSkillMeta({
        entries: sampleEntries,
        existingCache: {},
        llmCfg: { baseUrl: 'https://mock.local/v1', apiKey: 'sk', model: 'modern-reasoner' },
        fetchImpl: captureFetch,
    });
    const defaultBody = capturedBodies[0];
    assert.equal('max_tokens' in defaultBody, false, '默认严禁发送硬编码 max_tokens');
    assert.equal('temperature' in defaultBody, false, '默认严禁发送硬编码 temperature');
    assert.equal('thinking' in defaultBody, false, '默认严禁关闭思考');
    assert.ok(defaultBody.messages[1].content.includes(longMsg), '默认不应对条目正文做静默截断');

    await generateWorldbookSkillMeta({
        entries: sampleEntries,
        existingCache: {},
        llmCfg: {
            baseUrl: 'https://mock.local/v1',
            apiKey: 'sk',
            model: 'modern-reasoner',
            maxTokens: 512,
            temperature: 0.3,
            reasoningEffort: 'medium',
        },
        fetchImpl: captureFetch,
    });
    const explicitBody = capturedBodies[1];
    assert.equal(explicitBody.max_tokens, 512);
    assert.equal(explicitBody.temperature, 0.3);
    assert.equal(explicitBody.reasoning_effort, 'medium');

    const manyKeysEntry = { title: '多键测试', keys: Array.from({ length: 15 }, (_, i) => `键${i}`), content: '甲'.repeat(2500) };
    const fullCard = buildScanCardText(manyKeysEntry, { maxChars: 0 });
    assert.ok(fullCard.includes('键14'), '不得静默截断第 9 个以后的关键词');
    assert.ok(fullCard.length > 2500, 'maxChars=0 时应完整输出不截断');
});

test('Test 14: OpenAI 兼容 /chat/completions 作为 Decision 后端可正常解析与防出戏拦截', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    let capturedDecisionBody = null;
    const mockOpenAiDecision = async (_url, init) => {
        capturedDecisionBody = JSON.parse(init.body);
        const userText = capturedDecisionBody.messages[1].content;
        const decisions = [];
        for (const line of userText.split('\n')) {
            const m = /^\[E(\d+)\]\s*\(id=([^)]+)\)\s*(.*)$/.exec(line);
            if (!m) continue;
            const idx = Number(m[1]);
            const id = m[2];
            const txt = m[3];
            if (txt.includes('孤儿院纵火案')) {
                decisions.push({ index: idx, id, relevance: 0.8, vibe: 0.1, need: 0.2, reason: '日常闲聊不宜弹沉重黑历史' });
            } else if (txt.includes('白昼社交')) {
                decisions.push({ index: idx, id, relevance: 0.92, vibe: 0.95, need: 0.9, reason: '符合日常氛围' });
            } else {
                decisions.push({ index: idx, id, relevance: 0.05, vibe: 0.5, need: 0.05, reason: '无关' });
            }
        }
        return createJsonResponse({ choices: [{ message: { content: JSON.stringify({ decisions }) } }] });
    };

    clearSwipeCache();
    const res = await runSemanticWorldbookSearch({
        entries: parsed.entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '阳光真好，一起去街角买杯咖啡吧。' }],
        config: {
            mode: 'decision',
            decisionBase: 'https://proxy.example.com/v1/chat/completions',
            decisionKey: 'sk-test',
            decisionModel: 'gpt-4o-mini',
            vibeFloor: 0.25,
        },
        fetchImpl: mockOpenAiDecision,
    });

    assert.equal('temperature' in capturedDecisionBody, false, 'OpenAI Decision 默认不硬编码 temperature');
    assert.equal('max_tokens' in capturedDecisionBody, false, 'OpenAI Decision 默认不硬编码 max_tokens');
    assert.ok(res.selected.some((s) => s.id === 'demo:4'), '应命中白昼社交');
    assert.ok(!res.selected.some((s) => s.id === 'demo:9'), '应拦截低 vibe 黑历史');
});

test('Test 15: includeConstantInInjection="local" 仅注入本地世界书蓝灯，避免与 ST 原生双重注入', async () => {
    const packed = packWorldbookEntries({
        pinned: [
            { id: 'st:0', title: 'ST蓝灯', entry: { id: 'st:0', order: 10, content: 'ST原生蓝灯内容', _bookSource: 'st' } },
            { id: 'local:0', title: '本地蓝灯', entry: { id: 'local:0', order: 20, content: '本地导入蓝灯内容', _bookSource: 'local' } },
        ],
        selected: [
            { id: 'st:1', title: '绿灯命中', score: 0.9, entry: { id: 'st:1', order: 30, content: '语义命中内容', _bookSource: 'st' } },
        ],
        includeConstantInInjection: 'local',
    });
    const ids = packed.injectedEntries.map((x) => x.id);
    assert.ok(!ids.includes('st:0'), 'ST 原生书蓝灯交由 ST 自身注入，避免重复');
    assert.ok(ids.includes('local:0'), '本地导入书蓝灯必须注入，不得丢失');
    assert.ok(ids.includes('st:1'), '绿灯语义命中正常注入');
});

test('Test 16: Decision 非法字符串分数不得产生 NaN 穿透拦截，且空消息保留本地蓝灯', async () => {
    const parsed = parseWorldbookJson(DEMO_RAW, { bookId: 'demo' });
    clearSwipeCache();
    const badDecisionFetch = async () => createJsonResponse({
        choices: [{
            message: {
                content: JSON.stringify({
                    decisions: [{ index: 0, relevance: 'very_high', vibe: 'bad', need: 'yes' }],
                }),
            },
        }],
    });

    const res = await runSemanticWorldbookSearch({
        entries: parsed.entries.slice(0, 3),
        chatMessages: [{ is_user: true, name: '林雾', mes: '随便聊聊今天天气' }],
        config: {
            mode: 'decision',
            decisionBase: 'https://proxy.example.com/v1/chat/completions',
            decisionKey: 'sk-test',
            decisionModel: 'gpt-4o-mini',
            vibeFloor: 0.25,
        },
        fetchImpl: badDecisionFetch,
    });
    assert.equal(res.selected.length, 0, '非数字字符串评分回落为 0，不得穿透阈值');
    for (const d of res.dropped) {
        assert.equal(Number.isNaN(d.score), false, 'dropped.score 不得为 NaN');
    }

    clearSwipeCache();
    const emptyRes = await runSemanticWorldbookSearch({
        entries: [{ id: 'local:0', title: '本地蓝灯', constant: true, content: '世界观基调', _bookSource: 'local' }],
        chatMessages: [],
        config: { mode: 'local' },
    });
    assert.equal(emptyRes.skipped, false, '存在蓝灯常驻条目时，空消息不应置 skipped=true 清空蓝灯');
    assert.equal(emptyRes.pinned.length, 1);
});

test('Test 17: Decision 多 Key 轮询均衡分发与 429 瞬时切换冷却', async () => {
    clearSwipeCache();
    const usedKeys = [];
    const rrFetch = async (_url, init) => {
        const k = init.headers['x-goog-api-key'] || init.headers.Authorization;
        usedKeys.push(k);
        return createJsonResponse({ answers: { r_0: { score: 2 }, v_0: { noul: 0.9 }, n_0: { noul: 0.9 } } });
    };

    const cfg = { decisionKey: 'AIzaKey1\nAIzaKey2, AIzaKey3', decisionModel: 'gemini-decision-1' };
    await requestDecisionApi('[E0] a', { r_0: { type: 'score' } }, cfg, { fetchImpl: rrFetch });
    await requestDecisionApi('[E0] b', { r_0: { type: 'score' } }, cfg, { fetchImpl: rrFetch });
    await requestDecisionApi('[E0] c', { r_0: { type: 'score' } }, cfg, { fetchImpl: rrFetch });
    assert.deepEqual(usedKeys, ['AIzaKey1', 'AIzaKey2', 'AIzaKey3'], '连续 3 次请求应按顺序轮询 3 把 Key');

    // 429 failover + cooldown test
    clearSwipeCache();
    const failoverKeys = [];
    const rlFetch = async (_url, init) => {
        const k = init.headers['x-goog-api-key'];
        failoverKeys.push(k);
        if (k === 'AIzaKey1') return createJsonResponse({ error: 'rate limited' }, 429);
        return createJsonResponse({ answers: { r_0: { score: 2 }, v_0: { noul: 0.9 }, n_0: { noul: 0.9 } } });
    };

    const res1 = await requestDecisionApi('[E0] x', { r_0: { type: 'score' } }, { decisionKey: 'AIzaKey1,AIzaKey2' }, { fetchImpl: rlFetch });
    assert.ok(res1.answers, 'Key1 触发 429 后应瞬时切换至 Key2 成功返回');
    assert.deepEqual(failoverKeys, ['AIzaKey1', 'AIzaKey2']);

    failoverKeys.length = 0;
    await requestDecisionApi('[E0] y', { r_0: { type: 'score' } }, { decisionKey: 'AIzaKey1,AIzaKey2' }, { fetchImpl: rlFetch });
    assert.deepEqual(failoverKeys, ['AIzaKey2'], '冷却期内的 Key1 应直接跳过，避免重复撞 429');
});

test('Test 18: ACU_SKILL_META 清洗、增量建 Skill、外部编号跳过与 auto 优先 Decision', async () => {
    clearSwipeCache();
    const rawSkillComment = '可露凯装备\n\n<!-- ACU_SKILL_META_START\n{"version":1,"description":"记录可露凯随身战术装具。","triggerWhen":"当剧情涉及可露凯拔枪或战斗时触发。"}\nACU_SKILL_META_END -->';
    const book = parseWorldbookJson({
        entries: {
            '0': { uid: 0, comment: rawSkillComment, key: ['可露凯'], content: '长正文'.repeat(300), constant: false, disable: false },
            '1': { uid: 1, comment: '艾莫号', key: ['艾莫号'], content: '移动基地车', constant: false, disable: false },
            '2': { uid: 2, comment: 'TavernDB-ACU-CustomExport-纪要-1', key: ['AM0001'], content: '外部纪要', constant: false, disable: false },
        },
    }, { bookId: 'skill_wb', bookName: 'SkillWB' });
    assert.equal(book.entries[0].title, '可露凯装备');
    assert.ok(buildScanCardText(book.entries[0]).includes('触发时机:当剧情涉及可露凯拔枪或战斗时触发。'));
    assert.equal(exportWorldbookJson(book).entries['0'].comment, rawSkillComment);

    let llmCalls = 0;
    const built = await generateWorldbookSkillMeta({
        entries: book.entries,
        existingCache: {},
        llmCfg: { baseUrl: 'https://mock.llm/v1', apiKey: 'sk-test', model: 'mock-m' },
        fetchImpl: async () => {
            llmCalls++;
            return createJsonResponse({
                choices: [{ message: { content: JSON.stringify({ items: [{ uid: '1', description: '移动基地车。', triggerWhen: '返回基地整备时触发。' }] }) } }],
            });
        },
    });
    assert.equal(llmCalls, 1, '应跳过原生 ACU_SKILL_META 与外部 TavernDB 纪要，仅构建缺失项');
    assert.equal(built.built, 1);

    const merged = mergeCachedSkillMeta(book.entries, built.cache);
    const res = await runSemanticWorldbookSearch({
        entries: merged,
        chatMessages: [{ is_user: true, name: '玩家', mes: '以下是用户的本轮输入：<本轮用户输入>可露凯准备战斗</本轮用户输入>\n<recall># 记忆召回\nAM0001</recall>' }],
        config: {
            mode: 'auto',
            decisionBase: 'https://api.subq.ai/v1/systemone',
            decisionKey: 'sk-d',
            decisionModel: 'subq-snap-1.2',
            bypassCache: true,
        },
        fetchImpl: async (url) => {
            assert.ok(String(url).includes('systemone'), 'auto 模式下配置了 Decision 应直接走纯 Decision 而不先调 Rerank');
            return createJsonResponse({
                answers: {
                    r_0: { score: 3 }, v_0: { noul: 0.95 }, n_0: { noul: 0.95 },
                    r_1: { score: 0 }, v_1: { noul: 0.8 }, n_1: { noul: 0.05 },
                },
            });
        },
    });
    assert.equal(res.modeUsed, 'decision');
    assert.equal(res.trace.activeGreenEntries, 2);
    assert.equal(res.trace.skippedExternalCount, 1);
    assert.equal(res.trace.skillMetaCount, 2);
    assert.equal(res.trace.query.latestUserText, '可露凯准备战斗');
    assert.equal(res.selected.length, 1);
    assert.equal(res.selected[0].title, '可露凯装备');
});

test('Test 19: 任意自定义 Decision 端点遇 400 自动协商 state/input 协议并缓存（零厂商/路径硬编码）', async () => {
    const entries = [
        { uid: 1, key: ['可露凯'], comment: '可露凯设定', content: '精英人形，代号416。', selective: true, constant: false },
    ];
    const seenSchemas = [];
    let capturedHeaders = null;
    const mockRelay = async (url, init = {}) => {
        assert.equal(String(url), 'https://arbitrary-relay.example.com/custom-decisions');
        capturedHeaders = init.headers;
        const body = JSON.parse(String(init.body || '{}'));
        if (body.input !== undefined) {
            seenSchemas.push('input');
            return { ok: false, status: 400, text: async () => '{"error":"state is required"}' };
        }
        seenSchemas.push('state');
        assert.equal(typeof body.state, 'string');
        return createJsonResponse({
            answers: { r_0: { score: 3 }, v_0: { noul: 0.9 }, n_0: { noul: 0.9 } },
        });
    };
    const cfg = {
        mode: 'decision',
        decisionBase: 'https://arbitrary-relay.example.com/custom-decisions',
        decisionKey: 'sk-custom-relay',
        decisionModel: 'my-decision-model',
        bypassCache: true,
    };
    const res1 = await runSemanticWorldbookSearch({
        entries,
        chatMessages: [{ role: 'user', name: '指挥官', content: '可露凯在吗' }],
        config: cfg,
        fetchImpl: mockRelay,
    });
    const res2 = await runSemanticWorldbookSearch({
        entries,
        chatMessages: [{ role: 'user', name: '指挥官', content: '可露凯准备战斗' }],
        config: cfg,
        fetchImpl: mockRelay,
    });
    assert.equal(capturedHeaders?.Authorization, 'Bearer sk-custom-relay');
    assert.deepEqual(seenSchemas, ['input', 'state', 'state']);
    assert.equal(res1.selected.length, 1);
    assert.equal(res2.selected.length, 1);
});

test('Test 20: SillyTavern 浏览器环境直连 CORS 失败自动回退 /proxy/ 并缓存，未开启代理时给出明确提示', async () => {
    const entries = [
        { uid: 1, key: ['可露凯'], comment: '可露凯设定', content: '精英人形，代号416。', selective: true, constant: false },
    ];
    const origWindow = globalThis.window;
    const origLocation = globalThis.location;
    const origST = globalThis.SillyTavern;
    globalThis.window = globalThis;
    globalThis.location = { protocol: 'http:', origin: 'http://127.0.0.1:8000' };
    globalThis.SillyTavern = {
        getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-abc' }) }),
    };
    try {
        const calls = [];
        const mockProxyFetch = async (url, init = {}) => {
            calls.push({ url: String(url), headers: init.headers || {} });
            if (String(url).startsWith('https://cors-drex.example.com')) {
                throw new TypeError('Failed to fetch');
            }
            assert.equal(String(url), `/proxy/${encodeURIComponent('https://cors-drex.example.com/v1/decisions')}`);
            assert.equal(init.headers?.['X-CSRF-Token'], 'csrf-abc');
            assert.equal(init.headers?.Authorization, 'Bearer sk-drex');
            return createJsonResponse({
                answers: { r_0: { score: 3 }, v_0: { noul: 0.9 }, n_0: { noul: 0.9 } },
            });
        };
        const cfg = {
            mode: 'decision',
            decisionBase: 'https://cors-drex.example.com/v1/decisions',
            decisionKey: 'sk-drex',
            decisionModel: 'drex-max-v1.2',
            bypassCache: true,
        };
        const res1 = await runSemanticWorldbookSearch({
            entries,
            chatMessages: [{ role: 'user', name: '指挥官', content: '可露凯出击' }],
            config: cfg,
            fetchImpl: mockProxyFetch,
        });
        const res2 = await runSemanticWorldbookSearch({
            entries,
            chatMessages: [{ role: 'user', name: '指挥官', content: '可露凯掩护' }],
            config: cfg,
            fetchImpl: mockProxyFetch,
        });
        assert.equal(res1.modeUsed, 'decision');
        assert.equal(res2.modeUsed, 'decision');
        // 首次直连失败 + 代理成功 (2 calls)，第二次命中域名缓存直走 /proxy/ (1 call)
        assert.equal(calls.length, 3);
        assert.ok(calls[2].url.startsWith('/proxy/'));

        // 未开启 enableCorsProxy (/proxy/ 返回 404) 时优雅降级并明确提示
        const resDisabled = await runSemanticWorldbookSearch({
            entries,
            chatMessages: [{ role: 'user', name: '指挥官', content: '可露凯整备' }],
            config: { ...cfg, decisionBase: 'https://cors-disabled.example.com/v1/decisions' },
            fetchImpl: async (url) => {
                if (String(url).startsWith('https://')) throw new TypeError('Failed to fetch');
                return { ok: false, status: 404, clone() { return this; }, text: async () => 'Not Found' };
            },
        });
        assert.equal(resDisabled.modeUsed, 'local');
        assert.ok(String(resDisabled.trace.fallbackNote || '').includes('enableCorsProxy'));
    } finally {
        if (origWindow === undefined) delete globalThis.window; else globalThis.window = origWindow;
        if (origLocation === undefined) delete globalThis.location; else globalThis.location = origLocation;
        if (origST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = origST;
    }
});

test('Test 21: 收紧关键词检测——不扫 speaker 名字、关键词字面误撞服从 Decision 阈值、BM25 偶发双字重合不虚抬', async () => {
    clearSwipeCache();
    // 1) Speaker name must not trigger lexical match when body does not mention it
    const q = buildRpQuery(
        [{ is_user: false, name: '沈清秋', mes: '今天天气不错，去喝茶吧。' }],
        { charName: '沈清秋', userName: '林雾', scanDepth: 2 }
    );
    assert.equal(q.qLex.includes('沈清秋'), false, 'qLex 不应拼接 speaker 前缀');
    assert.equal(q.qSem.includes('沈清秋'), true, 'qSem 仍保留 speaker 供语义模型分辨角色');

    // 2) Decision mode: accidental lexical hit judged irrelevant (rel=0, need=0) must be blocked
    const entries = [
        { id: 't:1', uid: '1', title: '霜鸣刃', keys: ['霜鸣刃'], content: '一把古剑' },
    ];
    const resDec = await runSemanticWorldbookSearch({
        entries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '菜单上有道菜叫霜鸣刃豆腐。' }],
        config: {
            mode: 'decision',
            decisionKey: 'AIzaTest',
            decisionModel: 'gemini-decision-1',
            bypassCache: true,
        },
        fetchImpl: async () => createJsonResponse({
            answers: { r_0: { score: 0 }, v_0: { noul: 0.9 }, n_0: { noul: 0.0 } },
        }),
    });
    assert.equal(resDec.selected.length, 0, '关键词字面误撞但 Decision 判无关时应被拦截');

    // 3) Local mode: single accidental bigram overlap must not scale BM25 to 1.0 and falsely trigger
    const noiseEntries = [
        { id: 'n:1', uid: '1', title: '古堡秘史', keys: ['吸血鬼'], content: '我们曾经在这里建立防线。' },
        { id: 'n:2', uid: '2', title: '星际航图', keys: ['跃迁引擎'], content: '银河系边缘的废弃空间站。' },
    ];
    const resLocal = await runSemanticWorldbookSearch({
        entries: noiseEntries,
        chatMessages: [{ is_user: true, name: '林雾', mes: '我们去吃饭吧。' }],
        config: { mode: 'local', bypassCache: true },
    });
    assert.equal(resLocal.selected.length, 0, '仅偶发单个双字词重合不应在本地模式误触发');
});

test('Test 22: 默认不限字数/不限时、第一阶段摘要宽召回与二阶段原文确认', async () => {
    const hugeEntry = { id: 'huge', uid: 'huge', title: '长设定', content: '设'.repeat(25000), order: 100 };
    const defaultPacked = packWorldbookEntries({ selected: [{ id: 'huge', title: '长设定', entry: hugeEntry, score: 0.9 }] });
    assert.equal(defaultPacked.injectedEntries.length, 1);
    assert.equal(defaultPacked.totalChars, 25000);

    const v2Entry = {
        id: 'v2_char',
        uid: 'v2_char',
        title: '夏安',
        keys: ['夏安'],
        content: '长正文',
        skillMeta: {
            version: 2,
            knowledgeType: 'character',
            description: '喜欢摄影并随身带相机的温和少女。',
            triggerWhen: '当提及夏安时触发。',
            entities: ['夏安', 'M200'],
            implicitTriggers: ['喜欢拍照的姑娘'],
            excludeWhen: ['纯战斗指令'],
        },
    };
    const compact = buildScanCardText(v2Entry, { compactSkill: true });
    assert.ok(compact.includes('摘要:喜欢摄影') && compact.includes('实体:夏安、M200'));
    assert.ok(!compact.includes('触发时机:') && !compact.includes('隐含线索:') && !compact.includes('反例:'));

    const multiEntries = Array.from({ length: 20 }, (_, i) => ({
        id: `e${i}`,
        uid: `e${i}`,
        title: i === 1 ? '真目标' : i === 18 ? '孤批伪正例' : `路人${i}`,
        keys: [`设定词${i}`],
        content: `设定正文 ${i}`,
        skillMeta: { version: 2, description: `概述 ${i}`, entities: [`实体${i}`], triggerWhen: '旧触发', excludeWhen: ['旧反例'] },
    }));
    let calls = 0;
    const cfRes = await runSemanticWorldbookSearch({
        entries: multiEntries,
        chatMessages: [{ is_user: true, name: '玩家', mes: '找真目标' }],
        config: {
            mode: 'decision',
            decisionBase: 'https://example.invalid/v1/systemone',
            decisionKey: 'k',
            decisionModel: 'subq-test',
            decisionV2: true,
            singleQuestion: 'graded',
            decisionThreshold: 0.55,
            crossfire: true,
            compactSkill: true,
            timeoutMs: 0,
            bypassCache: true,
        },
        fetchImpl: async (_url, init) => {
            calls++;
            const body = JSON.parse(init.body);
            const state = String(body.state || '');
            assert.ok(!state.includes('触发时机:') && !state.includes('反例:'));
            const qs = Object.keys(body.questions || {});
            const isStage2 = qs.length === 2;
            const answers = {};
            for (const qk of qs) {
                const idx = Number(qk.slice(2));
                const line = state.split('\n').find((l) => l.startsWith(`[E${idx}]`)) || '';
                if (line.includes('id=e1)')) answers[qk] = { score: isStage2 ? 2.7 : 2.55 };
                else if (line.includes('id=e18)')) answers[qk] = { score: isStage2 ? 0.9 : 1.86 };
                else answers[qk] = { score: 0.3 };
            }
            return { ok: true, status: 200, json: async () => ({ answers }) };
        },
    });
    assert.equal(calls, 3, '20 条应执行 2 批初筛 + 1 批二阶段原文确认');
    assert.equal(cfRes.trace.crossfireRan, true);
    assert.equal(cfRes.trace.crossfirePoolSize, 2);
    assert.deepEqual(cfRes.selected.map((c) => c.id), ['e1']);
});

registerRetrievalTests(test);

let passed = 0;
let failed = 0;
for (const t of tests) {
    try {
        await t.fn();
        console.log(`✅ PASS | ${t.name}`);
        passed++;
    } catch (err) {
        console.error(`❌ FAIL | ${t.name}`);
        console.error(`   ${err?.stack || err}`);
        failed++;
    }
}

console.log(`\n=== LoreSense Test Summary: ${passed}/${tests.length} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
