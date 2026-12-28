import assert from 'node:assert/strict';
import { generateWorldbookSkillMeta, computeEntrySkillHash, mergeCachedSkillMeta, SKILL_GENERATOR_REVISION } from '../engine/skill_builder.js';
import { buildScanCardText } from '../engine/worldbook_adapter.js';

const entry = { uid: '9', title: '馆员', keys: ['馆员'], content: '馆员不爱打断读者，闭馆前会先把钟拨响两次。' };
const original = structuredClone(entry);
const meta = { uid: '9', description: '闭馆前会先把钟拨响两次' };
let calls = 0;
const opts = {
    entries: [entry], skillV2: true, llmCfg: { baseUrl: 'https://example.invalid/v1', model: 'test' },
    fetchImpl: async (_url, init) => {
        const { messages } = JSON.parse(init.body);
        calls++;
        assert(messages[0].content.includes('自然语言背景摘要'));
        assert(messages[0].content.includes('只生成 description'));
        assert(messages[0].content.includes('不要生成 triggerWhen'));
        assert(messages[1].content.endsWith(entry.content));
        return Response.json({ choices: [{ message: { content: JSON.stringify({ items: [meta] }) } }] });
    },
};
assert.equal(SKILL_GENERATOR_REVISION, 6);
const old = { 9: { ...meta, hash: computeEntrySkillHash(entry), version: 2, generatorRevision: 4, triggerWhen: '旧触发' } };
const { cache, built } = await generateWorldbookSkillMeta({ ...opts, existingCache: old });
assert.equal(built, 1);
assert.equal(cache[9].generatorRevision, 6);
assert.equal(cache[9].descriptionOnly, true);
assert.equal(cache[9].triggerWhen, '');
assert.deepEqual(entry, original);
const merged = mergeCachedSkillMeta([entry], cache, { skillV2: true });
assert.equal(merged[0].skillMeta.descriptionOnly, true);
assert.equal((await generateWorldbookSkillMeta({ ...opts, entries: merged, existingCache: cache })).cachedCount, 1);
assert.equal((await generateWorldbookSkillMeta({ ...opts, entries: [{ ...entry, skillMeta: merged[0].skillMeta }] })).nativeCount, 1);
assert.equal(calls, 1);
for (const compactSkill of [true, false]) {
    const card = buildScanCardText(merged[0], { compactSkill });
    assert(card.includes(meta.description));
    assert(!card.includes('触发时机:'));
    assert(!card.includes('实体:'));
    assert(!card.includes('隐含线索:'));
    assert(!card.includes('反例:'));
}
console.log('Skill R6 production-description generation, caching, embedding and card output passed.');

