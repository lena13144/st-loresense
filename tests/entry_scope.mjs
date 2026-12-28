import assert from 'node:assert/strict';
import { bookScopes, selectedBooks, changeSelection } from '../engine/entry_scope.js';
import { nativeBooks, planNativeScan } from '../engine/native.js';
import { parseWorldbookJson } from '../engine/worldbook_adapter.js';
import { runSemanticWorldbookSearch } from '../engine/retrieval_engine.js';
import { generateWorldbookSkillMeta } from '../engine/skill_builder.js';

const local = (bookId, entries) => ({ ...parseWorldbookJson({ entries }, {bookId}), source: 'local' });
const targets = books => books.map(book => ({book, entries: book.entries}));
const selectedIds = books => selectedBooks(books).flatMap(book => book.entries.map(e => e.id));

export function registerScopeTests(test) {
    test('空白授权、同 UID 跨书隔离、取消与新增条目默认不选', () => {
        const same = {uid: 1, key:['塔'], content:'楼梯'};
        const books = bookScopes([local('a',[same]),local('b',[same])]);
        assert.deepEqual(selectedBooks(books), []);
        const selection = changeSelection({}, targets([books[1]]), 'select');
        assert.deepEqual(selectedIds(books), ['b:1']);
        const fresh = bookScopes([local('b',[same, {uid:2,content:'电梯'}]), local('c',[same])],
            JSON.parse(JSON.stringify(selection)));
        assert.deepEqual(selectedIds(fresh), ['b:1']);
        const hidden = changeSelection(selection, targets([fresh[1]]), 'select');
        assert.deepEqual(hidden, { b:['1'], c:['1'] });
        assert.deepEqual(changeSelection(hidden, targets(fresh), 'clear'), {});
    });
    test('批量反选覆盖分页外结果，保留筛选范围外的选择', () => {
        const [book] = bookScopes([local('b', Array.from({length:92}, (_, i) =>
            ({ uid:i, content:'说明'+i, disable:i===90 })))]);
        const range = [{book,entries:book.entries.slice(1)}];
        let saved = changeSelection({}, [{book,entries:book.entries.slice(0,2)}], 'select');
        saved = changeSelection(saved,range,'invert');
        assert.equal(saved.b.length,90);
        assert.ok(saved.b.includes('0') && saved.b.includes('91'));
        assert.ok(!saved.b.includes('1') && !saved.b.includes('90'));
        saved = changeSelection(saved,range,'clear');
        assert.deepEqual(saved.b,['0']);
    });
    test('接管只改已选普通绿灯，未选、常驻、特殊规则及未推荐的时效条目不动', () => {
        const rows = [{}, {}, {}, {constant:true}, {decorators:['@@activate']}, {key:['{{getvar::phase}}']},
            {matchScenario:true}, {delayUntilRecursion:true}, {disable:true}, {cooldown:2},
            {extensions:{lorecodex:true}}, {scanDepth:0}].map((v,uid) =>
            ({world:'甲', uid, key:['港口'], content:'资料'+uid, ...v}));
        const books = bookScopes([...nativeBooks(rows),local('copy',[{uid:0,content:'资料0'}])]);
        const saved = changeSelection({},targets(books),'select');
        assert.deepEqual(selectedIds(books), ['st:甲:0','st:甲:1','st:甲:2','st:甲:9']);
        changeSelection(saved,[{book:books[0],entries:[books[0].entries[2]]}],'clear');
        const entries = selectedBooks(books)[0].entries;
        const buckets = {globalLore:[...rows]};
        planNativeScan(entries,{selected:[entries[0]]},true)(buckets);
        assert.match(buckets.globalLore[0].content,/^@@activate/);
        assert.match(buckets.globalLore[1].content,/^@@dont_activate/);
        for (let i=2;i<rows.length;i++) assert.equal(buckets.globalLore[i],rows[i]);
        assert.equal(rows[0].content,'资料0');
    });
    test('未选择的常驻、关联与历史复用条目均不进入请求、注入或 Skill 生成', async () => {
        const [book] = bookScopes([local('b',[
            {uid:1,key:['塔'],content:'选中资料，参考旧港口'},
            {uid:2,key:['旧港口'],content:'绝密内容'},
            {uid:3,constant:true,content:'不应常驻'},
        ])]);
        let saved = changeSelection({},targets([book]),'select');
        const cfg = { mode:'decision',decisionBase:'https://example.invalid/v1/decisions',singleQuestion:'graded' };
        const queries=[];
        const search = runtimeState => runSemanticWorldbookSearch({
            entries:selectedBooks([book])[0].entries, config:cfg,
            chatMessages:[{is_user:true,mes:'塔'}], runtimeState,
            fetchImpl:async(_,init)=>{
                queries.push(init.body);
                return Response.json({answers:Object.fromEntries(Object.keys(JSON.parse(init.body).questions)
                    .map(k=>[k,{score:3}]))});
            },
        });
        const first = await search({});
        assert.equal(first.packed.injectedEntries.length,3);
        saved = changeSelection(saved,[{book,entries:book.entries.slice(1)}],'clear');
        const held = await search({...first.nextRuntimeState,holdReuse:true});
        assert.equal(held.trace.heldSkipped,1);
        assert.equal(queries.length,1);
        const fresh = await search({});
        assert.equal(queries.length,2);
        assert.match(queries[1],/选中资料/);
        assert.doesNotMatch(queries[1],/绝密内容|不应常驻/);
        for (const r of [held,fresh]) assert.deepEqual(r.packed.injectedEntries.map(h=>h.id),['b:1']);
        let body='';
        const built=await generateWorldbookSkillMeta({
            entries:selectedBooks([book])[0].entries,skillV2:true,
            llmCfg:{baseUrl:'https://example.invalid/v1',model:'test'},
            fetchImpl:async(_,init)=>{
                body=init.body;
                return Response.json({choices:[{message:{content:JSON.stringify({items:[{uid:'1',description:'楼梯'}]})}}]});
            },
        });
        assert.equal(built.totalGreen,1);
        assert.match(body,/选中资料/);
        assert.doesNotMatch(body,/绝密内容|不应常驻/);
    });
}
