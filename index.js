/**
 * LoreSense (st-loresense) - SillyTavern Extension Main Entry
 * Sibling project to LoreCodex: Zero-Vector Semantic Worldbook Trigger.
 */

import { parseWorldbookJson } from './engine/worldbook_adapter.js';
import {
    requestPersistentStorage,
    idbListBooks,
    idbSaveBook,
    idbDeleteBook,
    idbGetChatRuntimeState,
    idbSaveChatRuntimeState,
    idbGetSkillCache,
    idbSaveSkillCache,
    idbAppendRunLog,
    exportAllSnapshotJson,
    importSnapshotJson,
} from './engine/storage.js';
import { runSemanticWorldbookSearch, clearSwipeCache } from './engine/retrieval_engine.js';
import { packWorldbookEntries, formatPromptPayload } from './engine/injector.js';
import { mergeCachedSkillMeta, generateWorldbookSkillMeta } from './engine/skill_builder.js';
import { mountLoreSensePanel, mountStatusCapsule } from './ui/panel.js';

const MODULE_NAME = 'st_loresense';
const PROMPT_TAG = 'loresense_worldbook';

const DEFAULT_CONFIG = {
    enabled: true,
    mode: 'auto',
    maxTotalChars: 0,
    depth: 3,
    timeoutMs: 0,
    vibeFloor: 0.25,
    decisionV2: true,
    singleQuestion: 'graded',
    decisionThreshold: 0.55,
    crossfire: true,
    compactSkill: true,
    scanDepth: 2,
    decisionBase: '',
    decisionKey: '',
    decisionModel: 'gemini-decision-1',
    llmBase: '',
    llmKey: '',
    llmModel: '',
    maxTokens: '',
    temperature: '',
    reasoningEffort: '',
    retrievalLimits: {},
    booksInitialized: false,
    enabledBookIds: [],
};

const stRootUrl = new URL(
    import.meta.url.includes('/scripts/extensions/')
        ? import.meta.url.slice(0, import.meta.url.indexOf('/scripts/extensions/') + 1)
        : '../../../../',
    import.meta.url
);

async function safeImport(relPath) {
    try {
        return await import(new URL(relPath, stRootUrl).href);
    } catch {
        return null;
    }
}

const [scriptMod, extMod, worldInfoMod, slashCmdMod, slashParserMod] = await Promise.all([
    safeImport('script.js'),
    safeImport('scripts/extensions.js'),
    safeImport('scripts/world-info.js'),
    safeImport('scripts/slash-commands/SlashCommand.js'),
    safeImport('scripts/slash-commands/SlashCommandParser.js'),
]);

const extension_settings = extMod?.extension_settings || {};
const getContext = extMod?.getContext || (() => ({}));
const setExtensionPrompt = scriptMod?.setExtensionPrompt || (() => {});
const saveSettingsDebounced = scriptMod?.saveSettingsDebounced || (() => {});
const eventSource = scriptMod?.eventSource;
const event_types = scriptMod?.event_types || {};
const extension_prompt_types = scriptMod?.extension_prompt_types || { IN_CHAT: 1 };
const extension_prompt_roles = scriptMod?.extension_prompt_roles || { SYSTEM: 0 };

function getConfig() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = { ...DEFAULT_CONFIG };
    }
    const cfg = extension_settings[MODULE_NAME];
    for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
        if (cfg[k] === undefined) cfg[k] = Array.isArray(v) ? [...v] : v;
    }
    return cfg;
}

let panelView = null;
let capsuleView = null;
let lastSearchResult = null;
let cachedStBooks = [];
let cachedLocalBooks = [];

async function loadActiveStWorldbooks() {
    const out = [];
    if (!worldInfoMod || typeof worldInfoMod.loadWorldInfo !== 'function') return out;
    const names = new Set();
    if (Array.isArray(worldInfoMod.selected_world_info)) {
        worldInfoMod.selected_world_info.forEach((n) => n && names.add(String(n)));
    }
    const ctx = getContext();
    const charWorld = ctx?.characters?.[ctx?.characterId]?.data?.extensions?.world;
    if (charWorld) names.add(String(charWorld));

    for (const name of names) {
        try {
            const raw = await worldInfoMod.loadWorldInfo(name);
            if (!raw) continue;
            const parsed = parseWorldbookJson(raw, { bookId: `st:${name}`, bookName: name });
            const skillCache = await idbGetSkillCache(parsed.bookId).catch(() => ({}));
            out.push({ ...parsed, entries: mergeCachedSkillMeta(parsed.entries || [], skillCache, { skillV2: true }), source: 'st' });
        } catch (err) {
            console.warn(`[LoreSense] Failed loading ST World Info "${name}":`, err);
        }
    }
    return out;
}

async function loadAllBooks() {
    const cfg = getConfig();
    cachedStBooks = await loadActiveStWorldbooks();
    const stored = await idbListBooks();
    cachedLocalBooks = await Promise.all(
        stored.map(async (b) => {
            const skillCache = await idbGetSkillCache(b.bookId).catch(() => ({}));
            return { ...b, entries: mergeCachedSkillMeta(b.entries || [], skillCache, { skillV2: true }), source: 'local' };
        })
    );

    const allBooks = [...cachedStBooks, ...cachedLocalBooks];
    // Auto-enable discovered books only on first initialization (preserve explicit uncheck-all)
    if (!cfg.booksInitialized && cfg.enabledBookIds.length === 0 && allBooks.length > 0) {
        cfg.enabledBookIds = allBooks.map((b) => b.bookId);
        cfg.booksInitialized = true;
        saveSettingsDebounced();
    }
    return allBooks;
}

async function refreshBooksList() {
    const cfg = getConfig();
    const allBooks = await loadAllBooks();

    panelView?.sync({
        config: cfg,
        books: allBooks.map((b) => ({
            bookId: b.bookId,
            bookName: b.bookName,
            source: b.source,
            count: Array.isArray(b.entries) ? b.entries.length : 0,
        })),
    });
    return allBooks;
}

function getManagedEntries(allBooks, cfg) {
    const enabledSet = new Set(cfg.enabledBookIds || []);
    const entries = [];
    for (const b of allBooks) {
        if (!enabledSet.has(b.bookId)) continue;
        if (Array.isArray(b.entries)) {
            for (const e of b.entries) {
                entries.push(e._bookSource === b.source ? e : { ...e, _bookSource: b.source });
            }
        }
    }
    return entries;
}

function injectPromptFromResult(result, cfg) {
    if (!result || result.skipped) {
        setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, Number(cfg.depth ?? 3), false, extension_prompt_roles.SYSTEM);
        return;
    }
    const packed = packWorldbookEntries({
        pinned: result.pinned,
        selected: result.selected,
        maxTotalChars: cfg.maxTotalChars,
        includeConstantInInjection: cfg.includeConstantInInjection ?? 'local',
    });
    const formatted = formatPromptPayload(packed.injectedEntries, {
        xmlTag: PROMPT_TAG,
        defaultDepth: Number(cfg.depth ?? 3),
    });
    setExtensionPrompt(
        PROMPT_TAG,
        formatted.text,
        extension_prompt_types.IN_CHAT,
        formatted.depth,
        false,
        extension_prompt_roles.SYSTEM
    );
}

/**
 * SillyTavern Generate Interceptor (registered via manifest.json `generate_interceptor`)
 */
globalThis.loreSenseGenerateInterceptor = async function loreSenseGenerateInterceptor(chat, _contextSize, _abort, type) {
    const cfg = getConfig();
    if (!cfg.enabled) {
        setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, Number(cfg.depth ?? 3), false, extension_prompt_roles.SYSTEM);
        capsuleView?.update({ state: 'paused' });
        return;
    }
    if (type === 'quiet') return;

    const ctx = getContext();
    const chatId = String(ctx?.chatId || 'default');
    const allBooks = await loadAllBooks();
    const entries = getManagedEntries(allBooks, cfg);

    if (entries.length === 0) {
        setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, Number(cfg.depth ?? 3), false, extension_prompt_roles.SYSTEM);
        capsuleView?.update({ state: 'done', selected: [], tookMs: 0, modeUsed: 'local', reason: '未勾选任何托管世界书' });
        return;
    }

    capsuleView?.update({ state: 'searching' });

    try {
        const runtimeState = await idbGetChatRuntimeState(chatId);
        const result = await runSemanticWorldbookSearch({
            entries,
            chatMessages: Array.isArray(chat) ? chat : (ctx?.chat || []),
            runtimeState,
            config: cfg,
            context: {
                chatId,
                charName: ctx?.name2 || '',
                userName: ctx?.name1 || '',
                sceneNote: ctx?.chatMetadata?.note_prompt || '',
            },
        });

        lastSearchResult = result;
        injectPromptFromResult(result, cfg);
        await idbSaveChatRuntimeState(chatId, result.nextRuntimeState);
        await idbAppendRunLog({
            chatId,
            modeUsed: result.modeUsed,
            tookMs: result.tookMs,
            hitCount: result.selected.length,
            reused: result.reused,
        });

        capsuleView?.update({
            state: 'done',
            selected: result.selected,
            dropped: result.dropped,
            tookMs: result.tookMs,
            modeUsed: result.modeUsed,
            reused: result.reused,
            mutedIds: result.nextRuntimeState.mutedIds,
            reason: result.reason,
            trace: result.trace,
        });
    } catch (err) {
        console.warn('[LoreSense] Interceptor error:', err);
        setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, Number(cfg.depth ?? 3), false, extension_prompt_roles.SYSTEM);
        capsuleView?.update({ state: 'error', error: err?.message || '未知错误' });
    }
};

function createUiController() {
    return {
        onUpdateConfig(patch) {
            const cfg = getConfig();
            for (const [k, v] of Object.entries(patch || {})) {
                if (v === undefined && k in DEFAULT_CONFIG) {
                    const def = DEFAULT_CONFIG[k];
                    cfg[k] = Array.isArray(def) ? [...def] : (def && typeof def === 'object' ? { ...def } : def);
                } else {
                    cfg[k] = v;
                }
            }
            saveSettingsDebounced();
            clearSwipeCache();
            refreshBooksList();
        },
        onToggleBook(bookId, checked) {
            const cfg = getConfig();
            const set = new Set(cfg.enabledBookIds || []);
            if (checked) set.add(bookId);
            else set.delete(bookId);
            cfg.enabledBookIds = Array.from(set);
            cfg.booksInitialized = true;
            saveSettingsDebounced();
            clearSwipeCache();
            refreshBooksList();
        },
        async onImportBookJson(rawText, nameHint) {
            const parsed = parseWorldbookJson(rawText, { bookName: nameHint });
            await idbSaveBook(parsed);
            const cfg = getConfig();
            if (!cfg.enabledBookIds.includes(parsed.bookId)) {
                cfg.enabledBookIds.push(parsed.bookId);
                saveSettingsDebounced();
            }
            clearSwipeCache();
            await refreshBooksList();
        },
        async onDeleteBook(bookId) {
            await idbDeleteBook(bookId);
            const cfg = getConfig();
            cfg.enabledBookIds = (cfg.enabledBookIds || []).filter((id) => id !== bookId);
            saveSettingsDebounced();
            clearSwipeCache();
            await refreshBooksList();
        },
        async onLoadDemoBook() {
            const demoUrl = new URL('./examples/demo-worldbook.json', import.meta.url).href;
            const res = await fetch(demoUrl);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const text = await res.text();
            await this.onImportBookJson(text, '雾港编年史（演示世界书）');
        },
        async onRunSandboxTest(queryText) {
            const cfg = getConfig();
            const allBooks = await loadAllBooks();
            const entries = getManagedEntries(allBooks, cfg);
            return await runSemanticWorldbookSearch({
                entries,
                chatMessages: [{ is_user: true, name: getContext()?.name1 || '玩家', mes: queryText }],
                config: { ...cfg, bypassCache: true },
                context: { charName: getContext()?.name2 || '角色', userName: getContext()?.name1 || '玩家' },
            });
        },
        async onToggleMute(entryId, shouldMute) {
            const cfg = getConfig();
            const chatId = String(getContext()?.chatId || 'default');
            const st = await idbGetChatRuntimeState(chatId);
            const set = new Set(st.mutedIds || []);
            if (shouldMute) set.add(entryId);
            else set.delete(entryId);
            st.mutedIds = Array.from(set);
            await idbSaveChatRuntimeState(chatId, st);
            clearSwipeCache();
            if (lastSearchResult) {
                const filtered = {
                    ...lastSearchResult,
                    selected: lastSearchResult.selected.filter((s) => !set.has(s.id)),
                };
                injectPromptFromResult(filtered, cfg);
                capsuleView?.update({
                    state: 'done',
                    selected: lastSearchResult.selected,
                    dropped: lastSearchResult.dropped,
                    tookMs: lastSearchResult.tookMs,
                    modeUsed: lastSearchResult.modeUsed,
                    mutedIds: st.mutedIds,
                });
            }
        },
        async onBuildSkillMeta({ signal = null, onProgress = null } = {}) {
            const cfg = getConfig();
            if (!cfg.llmBase || !cfg.llmModel) {
                throw new Error('请先在高级配置中填写旁路 LLM 的 Base URL 与 Model');
            }
            const allBooks = await loadAllBooks();
            const enabledSet = new Set(cfg.enabledBookIds || []);
            const targets = allBooks.filter((b) => enabledSet.has(b.bookId));
            if (!targets.length) throw new Error('未勾选任何托管世界书');

            let totalGreen = 0;
            let totalNative = 0;
            let totalCached = 0;
            let totalBuilt = 0;
            let totalFailed = 0;
            let aborted = false;

            for (const book of targets) {
                if (signal?.aborted) {
                    aborted = true;
                    break;
                }
                const existingCache = await idbGetSkillCache(book.bookId).catch(() => ({}));
                const res = await generateWorldbookSkillMeta({
                    entries: book.entries || [],
                    existingCache,
                    skillV2: true,
                    llmCfg: {
                        baseUrl: cfg.llmBase,
                        apiKey: cfg.llmKey,
                        model: cfg.llmModel,
                        maxTokens: cfg.maxTokens,
                        temperature: cfg.temperature,
                        reasoningEffort: cfg.reasoningEffort,
                    },
                    signal,
                    onBatchSaved: async (nextCache) => {
                        await idbSaveSkillCache(book.bookId, nextCache).catch(() => {});
                    },
                    onProgress: (p) => onProgress?.({ ...p, bookName: book.bookName }),
                });
                totalGreen += res.totalGreen;
                totalNative += res.nativeCount;
                totalCached += res.cachedCount;
                totalBuilt += res.built;
                totalFailed += res.failed;
                if (res.built > 0) {
                    await idbSaveSkillCache(book.bookId, res.cache).catch(() => {});
                }
                if (res.aborted) {
                    aborted = true;
                    break;
                }
            }
            clearSwipeCache();
            await refreshBooksList();
            return { totalGreen, totalNative, totalCached, totalBuilt, totalFailed, aborted };
        },
        async onExportSnapshot() {
            const json = await exportAllSnapshotJson();
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `loresense-snapshot-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        },
        async onImportSnapshot(jsonStr) {
            const res = await importSnapshotJson(jsonStr);
            clearSwipeCache();
            await refreshBooksList();
            return res;
        },
    };
}

function registerSlashCommands() {
    const SlashCommand = slashCmdMod?.SlashCommand;
    const SlashCommandParser = slashParserMod?.SlashCommandParser;
    if (!SlashCommand || !SlashCommandParser) return;
    try {
        SlashCommandParser.addCommandObject(
            SlashCommand.fromProps({
                name: 'loresense',
                helpString: 'LoreSense 语义世界书：/loresense status | clear | test <文本>',
                callback: async (_args, value) => {
                    const input = String(value || '').trim();
                    if (input === 'clear') {
                        clearSwipeCache();
                        const chatId = String(getContext()?.chatId || 'default');
                        await idbSaveChatRuntimeState(chatId, { stickyMap: {}, cooldownMap: {}, mutedIds: [] });
                        return 'LoreSense 缓存与本局粘性/冷却状态已清空。';
                    }
                    if (input.startsWith('test ')) {
                        const q = input.slice(5).trim();
                        const res = await createUiController().onRunSandboxTest(q);
                        return `LoreSense 试跑命中 ${res.selected.length} 条 (${res.tookMs}ms · ${res.modeUsed})：${res.selected.map((s) => s.title).join('、') || '无'}`;
                    }
                    const cfg = getConfig();
                    return `LoreSense ${cfg.enabled ? '已启用' : '已暂停'} · 模式=${cfg.mode} · 深度=@D${cfg.depth} · 最近命中=${lastSearchResult?.selected?.length ?? 0} 条`;
                },
            })
        );
    } catch (err) {
        console.warn('[LoreSense] Slash command registration skipped:', err);
    }
}

async function initExtension() {
    await requestPersistentStorage();
    const controller = createUiController();

    // Mount settings panel inside SillyTavern Extensions drawer
    const settingsContainer = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (settingsContainer) {
        const wrapper = document.createElement('div');
        wrapper.id = 'loresense_extension_container';
        wrapper.style.marginBottom = '10px';
        settingsContainer.appendChild(wrapper);
        panelView = mountLoreSensePanel(wrapper, controller);
    }

    // Mount live status capsule above chat input area
    const formHost = document.getElementById('send_form') || document.getElementById('form_sheld');
    if (formHost && formHost.parentNode) {
        const capHost = document.createElement('div');
        capHost.id = 'loresense_capsule_host';
        formHost.parentNode.insertBefore(capHost, formHost);
        capsuleView = mountStatusCapsule(capHost, controller);
    }

    await refreshBooksList();
    registerSlashCommands();

    if (eventSource && event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            clearSwipeCache();
            lastSearchResult = null;
            refreshBooksList();
            capsuleView?.update({ state: getConfig().enabled ? 'idle' : 'paused' });
        });
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initExtension);
    } else {
        initExtension();
    }
}
