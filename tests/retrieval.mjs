import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateWorldbookSkillMeta, mergeCachedSkillMeta, computeEntrySkillHash } from '../engine/skill_builder.js';
import { parseWorldbookJson, exportWorldbookJson, matchEntryLexical, buildScanCardText } from '../engine/worldbook_adapter.js';
import { runSemanticWorldbookSearch, clearSwipeCache, requestDecisionApi, configuredServices } from '../engine/retrieval_engine.js';
import { canManage, nativeBooks, planNativeScan, withNativeOutcome } from '../engine/native.js';
import { idbGetChatRuntimeState, idbSaveChatRuntimeState } from '../engine/storage.js';

const parse = entries => parseWorldbookJson({ entries }, { bookId: 'book' }).entries;
// Score all eligible entries equally unless the test supplies its own provider.
const uniformDecision = async (_url, init) => Response.json({
    answers: Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map(key => [key, { score: 3 }])),
});
const query = (entries, mes, config = {}, params = {}) => runSemanticWorldbookSearch({
    entries, chatMessages: [].concat(mes).map(m => ({ is_user: true, mes: m })),
    config: { mode: 'auto', decisionKey: 'test', singleQuestion: 'graded', bypassCache: true, ...config },
    fetchImpl: uniformDecision, ...params,
});
const ids = res => res.selected.map(hit => hit.entry.uid);

export function registerRetrievalTests(test) {
    const remote = { mode: 'decision', decisionBase: 'https://example.invalid/v1/systemone',
        decisionKeys: 'fake', decisionModel: 'test', singleQuestion: 'graded', decisionV2: true,
        crossfire: false, maxHops: 0, decisionThreshold: 0.55, bypassCache: false };
    function recorder(values) {
        const calls = [];
        return { calls, fetchImpl: async (_url, init) => {
            const { questions } = JSON.parse(init.body);
            calls.push(Object.keys(questions).length);
            return Response.json({ answers: Object.fromEntries(Object.keys(questions)
                .map((key,i) => [key, { score: 3 * values[i] }])) });
        }};
    }
    test('没有服务或传入已移除的模式时，拒绝检索且不发送数据', async () => {
        let calls = 0;
        const entries = parse([{ key: ['港口'], content: '信件' }, { constant: true, content: '常驻' }]);
        for (const config of [{}, { mode: 'auto' }, { mode: 'local', decisionKey: 'stored' },
            { mode: 'llm', decisionKey: 'stored' }, { mode: 'rerank', rerankBase: 'https://example.invalid' }]) {
            await assert.rejects(runSemanticWorldbookSearch({ entries, config, chatMessages: [{is_user:true,mes:'港口'}],
                fetchImpl: async () => { calls++; } }), /配置可用的服务/);
        }
        assert.equal(calls, 0);
    });
    test('只切换到已配置的服务，全部失败时不返回关键词命中', async () => {
        const entries = parse([{ key: ['港口'], content: '信件' }]);
        const cfg = { ...remote, mode: 'auto', rerankBase: 'https://rank.invalid', rerankKey: 'fake',
            rerankModel: 'r', llmBase: 'https://chat.invalid', llmKey: 'fake' };
        assert.deepEqual(configuredServices(cfg), ['decision','rerank','llm']);
        const calls = [];
        const fail = async url => { calls.push(new URL(url).hostname); return new Response('service unavailable', { status: 503 }); };
        await assert.rejects(query(entries, '港口', cfg, { fetchImpl: fail }), /Decision.*重排.*语言模型.*跳过/);
        // Each gateway error is retried once before switching services.
        assert.deepEqual(calls, ['example.invalid', 'example.invalid', 'rank.invalid', 'rank.invalid', 'chat.invalid', 'chat.invalid']);
        const ok = await query(entries, '港口', cfg, { fetchImpl: async url =>
            url.includes('rank.invalid') ? Response.json({results:[{index:0,relevance_score:0.9}]}) : fail(url) });
        assert.equal(ok.modeUsed, 'rerank');
        assert.match(ok.fallbackNote, /Decision.*重排/);
        assert.deepEqual(ids(ok), ['0']);
    });
    test('升级不复用旧本地结果，保留本局屏蔽', async () => {
        const entries = parse([{ key: ['湖'], content: '蓝色' }]);
        const legacy = { holdReuse:true, mutedIds:['other:1'], stickyMap:{'book:0':5}, cooldownMap:{'book:1':2},
            reuseAnchor:{ chatId:'old', mode:'local', hits:[{id:'book:0',score:1}] } };
        await idbSaveChatRuntimeState('old', legacy);
        const saved = await idbGetChatRuntimeState('old');
        assert.equal(saved.reuseAnchor, null);
        assert.equal(saved.holdReuse, false);
        assert.deepEqual(saved.stickyMap, {});
        assert.deepEqual(saved.cooldownMap, {});
        assert.deepEqual(saved.mutedIds,['other:1']);
        const model = recorder([0]);
        const result = await query(entries,'湖',remote,{ runtimeState:{ ...legacy, stickyMap:{} },
            context:{chatId:'old'},fetchImpl:model.fetchImpl });
        assert.equal(result.modeUsed,'decision');
        assert.deepEqual(ids(result),[]);
        assert.equal(model.calls.length,1);
    });
    test('本聊天持续复用跨回合、重抽和状态重载，试查与关闭重新打分', async () => {
        clearSwipeCache();
        const entries = parse([{ uid: 10, key: ['龙'], content: '红色' }, { uid: 11, key: ['湖'], content: '蓝色' }]);
        const model = recorder([0.96, 0.1]);
        const run = (mes, state, opts = {}, chatId = 'hold-a') => query(entries, mes, { ...remote, ...opts },
            { runtimeState: state, context: { chatId }, fetchImpl: model.fetchImpl });
        const first = await run('龙', {});
        assert.deepEqual(ids(first), ['10']);
        await idbSaveChatRuntimeState('hold-a', { ...first.nextRuntimeState, holdReuse: true });
        clearSwipeCache();
        let state = await idbGetChatRuntimeState('hold-a');
        assert(!JSON.stringify(state).includes('红色'));
        for (const text of ['继续', '继续', '换到湖边', '还有呢']) {
            const res = await run(text, state);
            assert.equal(res.trace.strategyUsed, 'hold');
            assert.deepEqual(ids(res), ['10']);
            assert.equal(res.packed.injectedEntries[0].entry.content, '红色');
            assert(res.nextRuntimeState.holdReuse);
            state = res.nextRuntimeState;
        }
        assert.equal(model.calls.length, 1);
        assert.deepEqual(ids(await run('湖边', { ...state, mutedIds: ['book:10'] })), []);
        assert.equal(model.calls.length, 1);
        await run('湖边', state, { bypassCache: true });
        await run('湖边', state, {}, 'hold-b');
        await run('湖边', { ...state, holdReuse: false });
        assert.equal(model.calls.length, 4);
        entries[0].content = '已修改';
        const edited = await run('湖边', state);
        assert.equal(model.calls.length, 4);
        assert.equal(edited.reused, true);
        assert.equal(edited.trace.heldSkipped, 1);
        assert.deepEqual(ids(edited), []);
    });
    test('无上次结果时先检索，空结果也可复用，常驻和冷却继续生效', async () => {
        const entries = parse([{ uid: 1, key: ['猫'], content: '睡醒了', cooldown: 2 },
            { uid: 2, constant: true, content: '常驻' }]);
        const model = recorder([0.1]);
        const run = (state, fetchImpl = model.fetchImpl) => query(entries, '猫', remote,
            { context: { chatId: 'empty-hold' }, runtimeState: state, fetchImpl });
        const first = await run({holdReuse:true});
        assert.equal(first.reused,false);
        const held = await run(first.nextRuntimeState);
        assert.deepEqual(ids(held), []);
        assert.equal(held.pinned.length, 1);
        assert.equal(model.calls.length, 1);
        const hit = await run({holdReuse:true}, recorder([0.9]).fetchImpl);
        assert.deepEqual(ids(hit), ['1']);
        assert.deepEqual(ids(await run(hit.nextRuntimeState)), []);
    });
    test('同名回忆可能互补，只为同分同顺序的章节调整优先级', async () => {
        const entries = parse([{ uid: 1, key: ['夜航'], comment: '夜航 第1章', content: '渡船失火，船长求救。' },
            { uid: 2, key: ['夜航'], comment: '夜航 第2章', content: '日出时救援抵达。' }]);
        const run = (scores, opts={}) => query(entries, '还记得夜航那次，救援抵达时你说了什么吗？',
            { ...remote, bypassCache:true, ...opts }, { fetchImpl:recorder(scores).fetchImpl });
        assert.deepEqual(ids(await run([0.96,0.66])), ['1','2']);
        assert.deepEqual(ids(await run([0.8,0.8])), ['2','1']);
        assert.deepEqual(ids(await run([0.8,0.8], {competeSimilar:false})), ['1','2']);
        entries[1].bookId = 'another';
        assert.deepEqual(ids(await run([0.8,0.8])), ['1','2']);
    });
    test('应答、动作和改口也可承载角色信息，允许无关资料全部低分', async () => {
        const entries = parse([{ uid: 1, key: ['星澜'], comment: '星澜 语气', content: '面对犹豫时会先停下来听。' },
            { uid: 2, key: ['星澜'], comment: '星澜 旧约', content: '两人约好交谈时不要催促。' }]);
        for (const mes of ['嗯，我听着呢。','我点了点头。','请改成第一人称。','……']) {
            const run = values => query(entries, mes, { ...remote, bypassCache:true },
                { context:{charName:'星澜'},fetchImpl:recorder(values).fetchImpl });
            assert.deepEqual(ids(await run([0.95,0.65])), ['1','2']);
            assert.deepEqual(ids(await run([0.2,0.1])), []);
        }
    });
    test('回复者档案作为线索，角色名不绕过作者条件或模型评分', async () => {
        clearSwipeCache();
        const entries = parse([
            { uid: 1, comment:'人物｜星澜', key:['星澜'], content:'姓名：星澜\n说话很轻。' },
            { uid: 2, comment:'星澜', key:['星澜'], content:'离开故乡后在驿站重逢。' },
            { uid: 3, comment:'余弦 口吻', key:['余弦'], content:'常以问句结尾。' },
            { uid: 4, comment:'星澜 口吻', key:['星澜'], content:'仅限特定场景', keysecondary:['婚礼'], selective:true },
            { uid: 5, comment:'星澜 人设', key:['星澜'], content:'作者仅关键词',extensions:{loresense:{keywordOnly:true}} },
            { uid: 6, key:['星澜'], content:'无标题故事。' },
        ]);
        const chatMessages = [{is_user:false,name:'星澜',mes:'茶快凉了。'},{is_user:true,mes:'嗯。'}];
        const run=(charName,opts={}) => query(entries,'',{bypassCache:false,...opts},
            {chatMessages,context:{charName,chatId:'panel'}});
        const speakerIds = res => ids({ selected: res.selected.filter(h => h.sources.includes('speaker')) });
        const a=await run('星澜');
        assert.deepEqual(speakerIds(a), ['1']);
        assert(a.selected.every(hit => !hit.isExplicit));
        assert(!ids(a).some(id => id === '4' || id === '5'));
        assert.deepEqual(speakerIds(await run('星澜',{mutedIds:['book:1']})),[]);
        assert.deepEqual(speakerIds(await run('星澜',{roleContext:false})),[]);
        assert.deepEqual(speakerIds(await run('余弦')),['3']);
        assert.deepEqual(speakerIds(await run('小星',{aliases:[['星澜','小星']]})),['1']);
        assert.deepEqual(speakerIds(await run('旁白')),[]);
        const veto = await query(entries,'',remote,{chatMessages,context:{charName:'星澜'},
            fetchImpl:recorder([0,0,0,0]).fetchImpl});
        assert.deepEqual(ids(veto),[]);
    });
    test('语义请求区分本轮回复者、前一位说话人和用户，首轮也能标明角色', async () => {
        const entries=parse([{key:['日记'],content:'一页纸'}]);
        const inputs=[];
        const run=(messages,opts={}) => query(entries,'',{...remote,bypassCache:true,...opts},{
            context:{charName:'星澜',userName:'秋'},chatMessages:messages,fetchImpl:async(url,init)=>{
                const b=JSON.parse(init.body);
                inputs.push(b.state ?? b.input);
                return recorder([0.3]).fetchImpl(url,init);
            }});
        const user={is_user:true,mes:'你先说。'};
        const r=await run([user]);
        assert(inputs[0].includes('[本轮回复角色] 星澜'));
        assert(!r.trace.query.qLex.includes('星澜'));
        await run([{name:'叶宁',mes:'晚安。'},user]);
        assert(inputs[1].includes('[角色] 叶宁: 晚安。'));
        assert(inputs[1].includes('[最近一条·用户] 秋: 你先说。'));
        await run([user],{roleContext:false});
        assert(!inputs[2].includes('星澜'));
    });
    test('旁人的性格资料仅因正文撞词时降噪，保留真实发言者、被提及者和在线推荐', async () => {
        const entries=parse([
            { comment:'明川 口吻', key:['明川'], content:'语速很慢。' },
            { comment:'云舟 口吻', key:['云舟'], content:'喜欢靠窗听雨，手里总捧着热茶。' },
        ]);
        const scene=(name,mes,opts={},extra={}) => query(entries,'',{maxHops:0,...opts},{
            context:{charName:'明川'},chatMessages:[{name,mes:'坐一会儿吧。'},{is_user:true,mes}],...extra});
        const text='喜欢靠窗听雨，手里总捧着热茶。';
        const evidence = res => res.selected.find(h => h.entry.uid === '1').bm25Score;
        assert.equal(evidence(await scene('明川',text)),0);
        assert(evidence(await scene('云舟',text)) > 0);
        assert(evidence(await scene('明川','云舟也'+text)) > 0);
        assert(evidence(await scene('明川',text,{reduceNoise:false})) > 0);
        assert.deepEqual(ids(await scene('明川',text,remote,{fetchImpl:recorder([0.1,0.95]).fetchImpl})),['1']);
    });
    test('JSON 字典 UID、书级扩展、空继承值和 V2 位置可往返', () => {
        const book = parseWorldbookJson({ version: 7, entries: { 42: { key: ['a'], content: 'A', caseSensitive: null } } });
        const out = exportWorldbookJson(book);
        assert.equal(out.entries[42].uid, 42);
        assert.equal(out.version, 7);
        assert.equal(out.entries[42].caseSensitive, null);
        out.entries[42].content = 'B';
        assert.equal(book.entries[0].content, 'A');
        const card = parseWorldbookJson({ data: { character_book: { entries: [
            { id: 6, keys: ['A'], position: 'before_char', extensions: { scan_depth: 1, useProbability: false } },
        ] } } });
        assert.equal(card.entries[0].position, 0);
        assert.equal(card.entries[0].scanDepth, 1);
        assert.equal(exportWorldbookJson(card).entries[6].useProbability, false);
        assert.throws(() => parse([{ uid: 2 }, { uid: 2 }]), /重复/);
    });

    test('别名与 ACU 隐含线索独立于关键词，忽略说话人名字', async () => {
        const entries = parse([
            { key: ['赤铜怀表'], content: '表壳内有暗号' },
            { key: ['雪崩'], content: '请离开山道',
                comment: '雪山危机<!-- ACU_SKILL_META_START {"description":"危险","implicitTriggers":["雪层断裂"]} ACU_SKILL_META_END -->' },
            { key: ['裴清'], content: '裴清' },
        ]);
        const res = await query(entries, '', { aliases: [['赤铜怀表', '旧铜钟']] },
            { chatMessages: [{ name: '裴清', mes: '旧铜钟响起，雪层断裂。' }] });
        assert.deepEqual(res.selected.filter(c=>c.sources.includes('clue')).map(c=>c.entry.uid), ['0','1']);
        assert.match(res.selected[0].provenance, /别名/);
        assert.match(res.selected[1].provenance, /线索/);
        assert.ok(res.selected.every(c => !c.isExplicit));
    });

    test('四种副关键词、正则、大小写和全词限制在发送扫描卡前生效', async () => {
        const entries = parse([...[0, 1, 2, 3].map(selectiveLogic => ({
            key: ['入口'], keysecondary: selectiveLogic === 0 ? ['未提及'] :
                selectiveLogic === 3 ? ['港湾', '通行证'] : ['港湾'], selective: true,
            selectiveLogic, content: '入口在港湾深处',
        })), { key: ['/Dock/'], content: '港湾深处' }, { key: ['Dock'], caseSensitive: true, content: '港湾深处' },
        { key: ['port'], matchWholeWords: true, content: '港湾深处' }]);
        let calls = 0;
        const res = await query(entries, '港湾深处的入口 dock airport', { mode: 'decision', decisionKey: 'mock' },
            { fetchImpl: async () => { calls++; throw Error('unexpected'); } });
        assert.equal(calls, 0);
        assert.equal(res.trace.excludedCount, 7);
        assert.equal(res.dropped.length, 7);
        assert.equal(matchEntryLexical(entries[4], 'Dock').matched, true);
    });

    test('条目深度分别约束本地匹配、远程上下文与缓存', async () => {
        const entries = parse([1, 3, 0].map(scanDepth => ({ key: ['城门'], content: '守卫' + scanDepth, scanDepth })));
        const matches = result => result.selected.filter(c => c.isExplicit).map(c => c.entry.uid);
        assert.deepEqual(matches(await query(entries, ['城门', '请进'])), ['1']);
        const inputs = [];
        await query(entries, ['前文秘密', '请进'], { mode: 'decision', singleQuestion: 'graded', decisionKey: 'mock' },
            { fetchImpl: async (_, init) => {
                const body = JSON.parse(init.body);
                inputs.push(body.state ?? body.input);
                return new Response(JSON.stringify({ answers: { v_0: { score: 0 } } }));
            } });
        assert.equal(inputs.length, 2);
        assert.ok(!inputs.find(t => t.includes('守卫1')).includes('前文秘密'));
        assert.ok(inputs.find(t => t.includes('守卫3')).includes('前文秘密'));
        clearSwipeCache();
        await query(entries, ['城门', '请进'], { bypassCache: false });
        const changed = await query(entries, ['别处', '请进'], { bypassCache: false });
        assert.equal(changed.reused, false);
        assert.deepEqual(matches(changed), []);
    });

    test('预算跳过整条、正文去重，未注入条目不启动冷却', async () => {
        const entries = parse(['超长条目正文', '短文', '短文'].map(content => ({ key: ['触发'], content, cooldown: 1 })));
        const first = await query(entries, '触发', { maxTotalChars: 5 });
        assert.deepEqual(ids(first), ['1']);
        assert.deepEqual(first.nextRuntimeState.cooldownMap, { 'book:1': 2 });
        assert.equal(first.packed.totalChars, 2);
        assert.deepEqual(first.dropped.map(x => x.reason), ['超出总字数上限', '正文重复']);
        const next = await query(entries, '触发', {}, { runtimeState: first.nextRuntimeState });
        assert.ok(!ids(next).includes('1'));
    });

    test('概率开关、关闭递归和无关双字不产生旁路命中', async () => {
        const entries = parse([
            { key: ['怀表'], content: '线索在渡鸦邮局', probability: 0, useProbability: false, preventRecursion: true },
            { key: ['渡鸦邮局'], content: '信件' },
            { key: ['怀表'], content: '坏表', probability: 0 },
            ...Array.from({ length: 100 }, (_, i) => ({ key: ['稀有名称' + i], content: '无' + i })),
        ]);
        const hit = await query(entries, '怀表');
        assert.ok(!ids(hit).includes('2'));
        assert.ok(hit.selected.find(c=>c.entry.uid==='0').isExplicit);
        assert.ok(!hit.selected.find(c=>c.entry.uid==='1').sources.includes('two_hop'));
        assert.ok((await query(entries, '线索呢？')).selected.every(c=>!c.isExplicit));
    });

    test('原生条目按书及 UID 隔离，时效、组和概率交还 ST，常驻不重复', async () => {
        const rows = [
            { world: '甲', uid: 1, key: ['港口'], content: '出口', position: 7, outletName: 'gate' },
            { world: '乙', uid: 1, key: ['港口'], content: '深度', position: 4, role: 1, depth: 9, sticky: 3, hash: 17 },
            { world: '乙', uid: 2, key: [], constant: true, content: '常驻' },
        ].map(e => ({ group: 'one', probability: 0, useProbability: true, ...e }));
        const entries = nativeBooks(rows).flatMap(b => b.entries);
        const result = await query(entries, '港口', { maxTotalChars: 1 });
        assert.equal(result.selected.length, 2);
        assert.equal(result.packed.injectedEntries.length, 0);
        assert.deepEqual(result.nextRuntimeState.stickyMap, {});
        const buckets = { chatLore: [rows[0]], personaLore: rows.slice(1) };
        const force = planNativeScan(entries, result, false)(buckets);
        assert.deepEqual(force, [rows[1]]);
        assert.equal(buckets.chatLore[0].content, '@@activate\n出口');
        assert.equal(rows[0].content, '出口');
        assert.equal(buckets.personaLore[1].content, '常驻');
        const final = withNativeOutcome(result, rows.slice(1));
        assert.deepEqual(final.selected.map(h => h.id), ['st:乙:1']);
        assert.equal(final.dropped[0].id, 'st:甲:1');
    });

    test('接管只过滤本轮的普通绿灯，不覆写作者装饰器、动态宏、递归限制与时效', async () => {
        const rows = [{}, { decorators: ['@@activate'] }, { key: ['{{getvar::x}}'] },
            { delayUntilRecursion: true }, { cooldown: 2 }, { matchScenario: true }, { constant: true }]
            .map((v, uid) => ({ world: 'x', uid, key: ['港口'], content: '文本', ...v }));
        const entries = nativeBooks(rows)[0].entries;
        assert.deepEqual(entries.map(canManage), [true, false, false, false, true, false, true]);
        for (const precision of [false, true]) {
            const buckets = { globalLore: [...rows] };
            planNativeScan(entries, { selected: [] }, precision)(buckets);
            assert.equal(buckets.globalLore[0].content, precision ? '@@dont_activate\n文本' : '文本');
            assert.deepEqual(buckets.globalLore.slice(1), rows.slice(1));
        }
    });

    test('共用关键词不扩大关联提示，模型仍可主动选中同名章节', async () => {
        const entries = parse(Array.from({ length: 48 }, (_, i) => ({
            comment: i === 0 ? '领航员' : '航行记录' + i,
            key: ['领航员', '港区' + i + '号'],
            content: i === 21 ? '领航员与「秘密航线」' : '领航员与水手记录' + i,
        })).concat({ comment:'秘密航线', key:['秘密航线'], content:'海图' }));
        const linked = r => r.selected.find(c=>c.entry.uid==='48').sources.includes('two_hop');
        assert.equal(linked(await query(entries, '领航员在哪里？')), false);
        assert.equal(linked(await query(entries, '领航员到了港区21号')), true);
        assert.equal(linked(await query(entries, '领航员在哪里？', { reduceNoise:false })), true);
        const scores = entries.map((_,i)=>i===21 ? 0.95 : 0.1);
        const res = await query(entries, '领航员在哪里？', {decisionBatchSize:64}, {fetchImpl:recorder(scores).fetchImpl});
        assert.deepEqual(ids(res),['21']);
    });

    test('关键词专用条目拒绝正文召回，其他条目按服务评分消耗预算', async () => {
        const entries = parse([
            { key: ['守卫'], content: '绕过南门哨卡', extensions: { loresense: { keywordOnly: true } } },
            { key: ['旧港'], content: '上一幕', order: 999 },
            { key: ['灯塔'], content: '新场景', order: 1 },
        ]);
        assert.ok(!ids(await query(entries, '绕过南门哨卡')).includes('0'));
        let requests = 0;
        const explicit = await query([entries[0]], '守卫', { mode: 'decision', decisionKey: 'mock' },
            { fetchImpl: () => { requests++; throw new Error('unexpected'); } });
        assert.equal(requests, 0);
        assert.deepEqual(ids(explicit), ['0']);
        assert.deepEqual(ids(await query(entries, ['旧港', '灯塔'], { maxTotalChars: 3 }, { fetchImpl:recorder([0.7,0.95]).fetchImpl })), ['2']);
    });

    test('Gemini 2 每分钟输入额度耗尽时整批换 Key，真正的单次上限仍可拆批', async () => {
        clearSwipeCache();
        const seen = [];
        const entries = parse([{ key: ['甲'], content: '东' }, { key: ['乙'], content: '西' }]);
        const config = { mode: 'decision', decisionKeys: 'AIzaFirst AIzaSecond', decisionModel: 'gemini-decision-2',
            decisionV2: true, singleQuestion: 'graded', crossfire: false };
        const fetchImpl = async (_url, init) => {
            const body = JSON.parse(init.body);
            const key = init.headers['x-goog-api-key'];
            seen.push([key, Object.keys(body.questions).length]);
            if (key === 'AIzaFirst') return new Response('Rate limit exceeded for model gemini-decision-2 (limit: 50000 input tokens per minute on Free Tier). Please retry in 24s', { status: 429 });
            return Response.json({ answers: { v_0: { score: 3 }, v_1: { score: 0 } } });
        };
        const res = await query(entries, '甲', config, { fetchImpl });
        assert.equal(res.modeUsed, 'decision');
        assert.deepEqual(ids(res), ['0']);
        assert.deepEqual(seen, [['AIzaFirst', 2], ['AIzaSecond', 2]]);
        await assert.rejects(requestDecisionApi('input', { a: {}, b: {} }, { apiKey: 'AIzaThird' },
            { fetchImpl: async () => new Response('too many questions', { status: 429 }) }),
            err => err.isTokenLimit === true);
        clearSwipeCache();
    });

    test('DeepRelay V2 示例导入、完整扫描、导出与增量重建均保留作者正文', async () => {
        const demo = name => parseWorldbookJson(readFileSync(new URL('../examples/' + name, import.meta.url), 'utf8'));
        const original = demo('demo-worldbook.json');
        const book = demo('demo-worldbook-skill.json');
        const roundTrip = parseWorldbookJson(exportWorldbookJson(book));
        assert.equal(book.entries.filter(e => e.skillMeta?.version === 2).length, 11);
        for (const [i, entry] of book.entries.entries()) {
            const source = original.entries[i];
            assert.equal(entry.content, source.content);
            assert.equal(entry.title, source.title);
            assert.deepEqual(entry.keys, source.keys);
            assert.deepEqual(roundTrip.entries[i].skillMeta, entry.skillMeta);
            if (entry.constant) continue;
            assert.equal(entry.skillMeta.loreSenseHash, computeEntrySkillHash(entry));
            const full = buildScanCardText(entry, { compactSkill: false });
            for (const label of ['摘要:', '触发时机:', '类型:', '隐含线索:', '反例:']) assert.ok(full.includes(label));
            const compact = buildScanCardText(entry, { compactSkill: true });
            assert.ok(compact.includes('摘要:') && !compact.includes('反例:'));
        }
        const skipped = await generateWorldbookSkillMeta({ entries: book.entries, skillV2: true });
        assert.equal(skipped.nativeCount, 11);
        assert.equal(skipped.built, 0);
        const edited = { ...book.entries[1], content: '正文已改' };
        assert.equal(mergeCachedSkillMeta([edited], {}, { skillV2: true })[0].skillMeta, null);
        const res = await query(book.entries, '拔出霜鸣刃。');
        const sword = res.packed.injectedEntries.find(c => c.entry.uid === '1');
        assert.equal(sword.entry.content, original.entries[1].content);
        assert.equal(res.trace.skillMetaCount, 11);
    });

    test('两阶段决策先用 Skill 宽召回，再只对候选读取原文确认', async () => {
        const entries = parse([
            { uid: 1, key: ['猫'], comment: '黑猫 Skill<!-- ACU_SKILL_META_START {"version":2,"description":"摘要：黑猫与旧塔有关"} ACU_SKILL_META_END -->', content: '原文：黑猫在雨夜穿过旧塔，尾巴沾着灰。' },
            { uid: 2, key: ['钟'], comment: '钟 Skill<!-- ACU_SKILL_META_START {"version":2,"description":"摘要：钟声设定"} ACU_SKILL_META_END -->', content: '原文：钟声来自南门。' },
            { uid: 3, key: ['河'], comment: '河 Skill<!-- ACU_SKILL_META_START {"version":2,"description":"摘要：河流设定"} ACU_SKILL_META_END -->', content: '原文：河水在冬天结冰。' },
        ]);
        const cards = [];
        let call = 0;
        const fetchImpl = async (_url, init) => {
            const body = JSON.parse(init.body);
            cards.push(body.state ?? body.input ?? '');
            const scores = call++ === 0 ? [0.60, 0.39, 0.80] : [0.10, 0.90];
            return Response.json({ answers: Object.fromEntries(Object.keys(body.questions)
                .map((key, i) => [key, { score: 3 * scores[i] }])) });
        };
        const result = await query(entries, '黑猫和河的旧事', {
            ...remote,
            bypassCache: true,
            decisionBatchSize: 8,
            crossfire: true,
            crossfireFloor: 0.40,
            fetchImpl,
        }, { fetchImpl });
        assert.equal(cards.length, 2);
        assert.match(cards[0], /摘要：黑猫与旧塔有关/);
        assert.doesNotMatch(cards[0], /原文：黑猫在雨夜/);
        assert.match(cards[1], /原文：黑猫在雨夜/);
        assert.match(cards[1], /原文：河水在冬天结冰/);
        assert.doesNotMatch(cards[1], /钟声来自南门/);
        assert.equal(result.trace.crossfireStage1CandidateCount, 2);
        assert.equal(result.trace.crossfireUsedOriginal, true);
        assert.deepEqual(ids(result), ['1']);
    });

    test('默认只做 Skill 初筛，没有 Skill 的条目直接使用正文', async () => {
        const entries = parse([
            { uid: 1, key: ['北国'], comment: '北国 Skill<!-- ACU_SKILL_META_START {"version":2,"description":"摘要：北国冬季漫长"} ACU_SKILL_META_END -->', content: '原文：北国冬季漫长，城门旁有雪橇站。' },
            { uid: 2, key: ['雪橇'], content: '无 Skill 原文：雪橇站在城门旁。' },
        ]);
        const calls = [];
        const cfg = { ...remote };
        delete cfg.crossfire;
        const result = await query(entries, '北国的雪橇站', cfg, {
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(init.body);
                calls.push(body.state ?? body.input ?? '');
                return Response.json({ answers: Object.fromEntries(Object.keys(body.questions)
                    .map(key => [key, { score: 3 }])) });
            },
        });
        assert.equal(calls.length, 1);
        assert.match(calls[0], /摘要：北国冬季漫长/);
        assert.doesNotMatch(calls[0], /原文：北国冬季漫长/);
        assert.match(calls[0], /无 Skill 原文：雪橇站在城门旁/);
        assert.equal(result.trace.crossfireRan, false);
    });
}
