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
    idbGetBook,
    exportAllSnapshotJson,
    importSnapshotJson,
} from './engine/storage.js';
import { runSemanticWorldbookSearch, clearSwipeCache, configuredServices } from './engine/retrieval_engine.js';
import { nativeBooks, planNativeScan, withNativeOutcome } from './engine/native.js';
import { bookScopes, changeSelection, selectedBooks } from './engine/entry_scope.js';
import { formatPromptPayload } from './engine/injector.js';
import { mergeCachedSkillMeta, generateWorldbookSkillMeta } from './engine/skill_builder.js';
import { mountLoreSensePanel, mountStatusCapsule } from './ui/panel.js';

const MODULE_NAME = 'st_loresense';
const PROMPT_TAG = 'loresense_worldbook';

const DEFAULT_CONFIG = {
    enabled: true,
    theme: 'follow',
    mode: 'auto',
    precision: false,
    reduceNoise: true,
    competeSimilar: true,
    roleContext: true,
    aliases: [],
    maxHops: 2,
    maxTotalChars: 0,
    depth: 3,
    timeoutMs: 8000,
    vibeFloor: 0.25,
    decisionV2: true,
    singleQuestion: 'graded',
    decisionThreshold: 0.55,
    crossfire: false,
    crossfireDefaultRevision: 1,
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
    entrySelection: {},
};

const stRootUrl = new URL(
    import.meta.url.includes('/scripts/extensions/')
        ? import.meta.url.slice(0, import.meta.url.indexOf('/scripts/extensions/') + 1)
        : '../../../../',
    import.meta.url
);

async function safeImport(relPath) {
    if (!import.meta.url.includes('/scripts/extensions/') || globalThis.location?.pathname.endsWith('/ui/preview.html')) return null;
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
const previewOnly = !extMod && globalThis.location?.pathname.endsWith('/ui/preview.html');
const previewSelectionKey = 'loresense.preview.entrySelection';

function getConfig() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = { ...DEFAULT_CONFIG };
        if (previewOnly) {
            try {
                extension_settings[MODULE_NAME].entrySelection = JSON.parse(localStorage.getItem(previewSelectionKey)) || {};
            } catch { /* The standalone preview also works without storage. */ }
        }
    }
    const cfg = extension_settings[MODULE_NAME];
    // The old book list included automatic selections, not individual consent.
    if (cfg.enabledBookIds !== undefined || cfg.booksInitialized !== undefined) {
        delete cfg.enabledBookIds;
        delete cfg.booksInitialized;
        cfg.entrySelection = {};
        saveSettingsDebounced();
    }
    // Old offline users may have saved credentials for manual summary building.
    // Do not start sending their conversations until they enable retrieval.
    if (!cfg.mode || cfg.mode === 'local') {
        cfg.mode = 'auto';
        cfg.enabled = false;
        saveSettingsDebounced();
    }
    // The previous release enabled source-text confirmation by default. Migrate
    // that implicit setting once, while preserving any deliberate toggle made
    // after this revision.
    if (cfg.crossfireDefaultRevision === undefined) {
        if (cfg.crossfire === true) cfg.crossfire = false;
        cfg.crossfireDefaultRevision = 1;
        saveSettingsDebounced();
    }
    for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
        if (cfg[k] === undefined) cfg[k] = Array.isArray(v) ? [...v] : v;
    }
    return cfg;
}

let panelView = null;
let capsuleView = null;
let lastSearchResult = null;
let books = [];
let revision = 0;
let pending = null;
let observing = null;
let running;
let previewRequest;
let skillRequest;
let refreshVersion = 0;
let savingHold = null;

const chatId = () => String(getContext().chatId || 'default');
const canBridge = Boolean(worldInfoMod?.getSortedEntries && eventSource?.emit &&
    event_types.WORLDINFO_ENTRIES_LOADED && event_types.WORLDINFO_FORCE_ACTIVATE);

async function loadAllBooks() {
    const native = canBridge ? nativeBooks(await worldInfoMod.getSortedEntries(), worldInfoMod) : [];
    const local = await idbListBooks();
    const list = await Promise.all([...native, ...local.map(book => ({ ...book, source: 'local' }))].map(async book => {
        const cache = await idbGetSkillCache(book.bookId).catch(() => ({}));
        const entries = mergeCachedSkillMeta(book.entries, cache, { skillV2: true });
        return { ...book, entries };
    }));
    return list;
}

async function refreshBooksList() {
    const version = ++refreshVersion;
    const [list, runtime] = await Promise.all([loadAllBooks(), idbGetChatRuntimeState(chatId())]);
    if (version !== refreshVersion) return;
    books = bookScopes(list, getConfig().entrySelection);
    panelView?.sync({ config: getConfig(), books, mutedIds: runtime.mutedIds, canBridge,
        holdReuse: runtime.holdReuse === true, hasAnchor: Boolean(runtime.reuseAnchor) });
}

function clearPrompt() {
    setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, Number(getConfig().depth), false, extension_prompt_roles.SYSTEM);
}

function invalidate() {
    revision++;
    running?.abort();
    previewRequest?.abort();
    running = null;
    pending = observing = lastSearchResult = null;
    clearSwipeCache();
    clearPrompt();
    capsuleView?.update({ state: getConfig().enabled ? 'idle' : 'paused' });
}

function changed() {
    invalidate();
    saveSettingsDebounced();
    return refreshBooksList();
}

function saveSelection(selection) {
    skillRequest?.abort();
    getConfig().entrySelection = selection;
    if (previewOnly) {
        try { localStorage.setItem(previewSelectionKey, JSON.stringify(selection)); }
        catch { /* Changes still apply for the lifetime of this page. */ }
    }
    invalidate();
    saveSettingsDebounced();
}

// Dropping a book or a UID must not transfer its selection to a later import.
function resetBookSelection(ids, retained = []) {
    const next = new Map(Object.entries(getConfig().entrySelection));
    for (const id of ids) {
        const keep = new Set(retained.map(e => e.uid));
        const saved = (next.get(id) || []).filter(uid => keep.has(uid));
        if (saved.length) next.set(id, saved);
        else next.delete(id);
    }
    saveSelection(Object.fromEntries(next));
    return refreshBooksList();
}

async function search(messages, preview, signal) {
    const ctx = getContext();
    const id = chatId();
    const cfg = { ...getConfig(), bypassCache: preview };
    const [all, saved] = await Promise.all([loadAllBooks(), idbGetChatRuntimeState(id)]);
    signal?.throwIfAborted();
    const entries = selectedBooks(bookScopes(all, cfg.entrySelection))
        .flatMap(b => b.entries.map(e => ({ ...e, _bookSource: b.source })));
    if (!entries.length) {
        if (preview) throw new Error('请先在「书架」勾选需要检索的条目');
        return { entries };
    }
    const floor = messages.filter(m => m.is_user || m.role === 'user').length;
    // Replaying one user turn starts with its pre-turn timers, even after reload.
    const previous = saved.floor === floor && saved.beforeTurn ? saved.beforeTurn
        : saved.floor > floor ? {} : saved;
    const beforeTurn = { stickyMap: previous.stickyMap || {}, cooldownMap: previous.cooldownMap || {},
        turnCounter: previous.turnCounter || 0 };
    const result = await runSemanticWorldbookSearch({
        entries, chatMessages: messages, config: cfg, signal,
        runtimeState: { ...beforeTurn, mutedIds: saved.mutedIds, chatId: id,
            holdReuse: !preview && saved.holdReuse === true,
            reuseAnchor: preview ? null : saved.reuseAnchor },
        context: { chatId: id, turnIndex: beforeTurn.turnCounter + 1, charName: ctx.name2 || '',
            userName: ctx.name1 || '', sceneNote: ctx.chatMetadata?.note_prompt || '' },
    });
    return { result, entries, cfg, state: { ...saved, ...result.nextRuntimeState, floor, beforeTurn } };
}

globalThis.loreSenseGenerateInterceptor = async function (chat, _size, _abort, type) {
    const version = ++revision;
    running?.abort();
    running = null;
    pending = observing = lastSearchResult = null;
    clearPrompt();
    if (!getConfig().enabled || type === 'quiet' || !Object.keys(getConfig().entrySelection).length) {
        capsuleView?.update({ state: getConfig().enabled ? 'idle' : 'paused' });
        return;
    }
    if (!configuredServices(getConfig()).length) {
        capsuleView?.update({ state: 'error', error: '请先在设置中配置检索服务' });
        return;
    }
    running = new AbortController();
    const id = chatId();
    const current = () => version === revision && id === chatId();
    capsuleView?.update({ state: 'searching' });
    try {
        if (savingHold) await savingHold;
        if (!current()) return;
        const { result, entries, cfg, state } = await search(Array.isArray(chat) ? chat : getContext().chat || [], false, running.signal);
        if (!current()) return;
        if (!entries.length) {
            capsuleView?.update({ state: 'idle' });
            return;
        }
        const payload = formatPromptPayload(result.packed.injectedEntries, { defaultDepth: cfg.depth });
        if (payload.text) setExtensionPrompt(PROMPT_TAG, payload.text, extension_prompt_types.IN_CHAT,
            payload.depth, false, extension_prompt_roles.SYSTEM);
        if (canBridge && entries.some(e => e._native)) {
            pending = { current, entries, apply: planNativeScan(entries, result, cfg.precision && !result.fallbackNote) };
        }
        lastSearchResult = result;
        await idbSaveChatRuntimeState(id, state);
        if (current()) {
            capsuleView?.update({ state: 'done', result, holdReuse: state.holdReuse });
            panelView?.syncHold(state.holdReuse, Boolean(state.reuseAnchor));
        }
    } catch (error) {
        if (!current()) return;
        pending = null;
        clearPrompt();
        capsuleView?.update({ state: 'error', error: error.message });
    } finally {
        if (version === revision) running = null;
    }
};

function bindHostEvents() {
    const on = (name, fn) => {
        if (event_types[name]) eventSource?.on(event_types[name], fn);
    };
    on('WORLDINFO_ENTRIES_LOADED', async buckets => {
        const plan = pending;
        pending = null;
        if (!plan?.current()) return;
        observing = plan;
        const force = plan.apply(buckets);
        if (force.length) await eventSource.emit(event_types.WORLDINFO_FORCE_ACTIVATE, force);
    });
    on('WORLDINFO_SCAN_DONE', args => {
        if (!observing?.current() || args.state.next || !lastSearchResult) return;
        lastSearchResult = withNativeOutcome(lastSearchResult, args.activated.entries.values(), observing.entries);
        observing = null;
        capsuleView?.update({ state: 'done', result: lastSearchResult });
    });
    for (const event of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
        on(event, () => {
            if (event === 'GENERATION_STOPPED') invalidate();
            pending = observing = null;
        });
    }
    for (const event of ['CHAT_CHANGED', 'WORLDINFO_UPDATED', 'WORLDINFO_SETTINGS_UPDATED']) {
        on(event, () => {
            invalidate();
            refreshBooksList().catch(console.warn);
        });
    }
}

function createUiController() {
    return {
        onRefresh: refreshBooksList,
        async onHoldReuse(enabled) {
            if (running || savingHold) throw new Error('正在处理本轮，请稍后切换持续复用。');
            const id = chatId();
            savingHold = (async () => {
                const saved = await idbGetChatRuntimeState(id);
                if (id !== chatId()) return;
                await idbSaveChatRuntimeState(id, { ...saved, holdReuse: enabled });
                if (id !== chatId()) return;
                clearSwipeCache();
                panelView?.syncHold(enabled, Boolean(saved.reuseAnchor));
                if (lastSearchResult) capsuleView?.update({ state: 'done', result: lastSearchResult, holdReuse: enabled });
            })();
            try { await savingHold; } finally { savingHold = null; }
        },
        onUpdateConfig(patch) {
            Object.assign(getConfig(), patch);
            return changed();
        },
        onSelectEntries(targets, action) {
            saveSelection(changeSelection(getConfig().entrySelection, targets, action));
        },
        async onImportBookJson(text, name) {
            let parsed = parseWorldbookJson(text, { bookName: name });
            if (!parsed.entries.length) throw new Error('文件中没有世界书条目');
            if (await idbGetBook(parsed.bookId)) {
                parsed = parseWorldbookJson(text, { bookName: name, bookId: parsed.bookId + '_' + Date.now() });
            }
            await idbSaveBook(parsed);
            await resetBookSelection([parsed.bookId]);
        },
        async onSaveLocalBook(name, raw, bookId) {
            if (bookId && !books.some(b => b.source === 'local' && b.bookId === bookId)) {
                throw new Error('只能编辑本地世界书');
            }
            const book = parseWorldbookJson(raw, { bookName: name, bookId: bookId || 'local:' + (crypto.randomUUID?.() ?? Date.now()) });
            await idbSaveBook(book);
            await resetBookSelection([book.bookId], bookId ? book.entries : []);
            return book.bookId;
        },
        async onDeleteBook(id) {
            await idbDeleteBook(id);
            await resetBookSelection([id]);
        },
        async onLoadDemoBook() {
            const res = await fetch(new URL('./examples/demo-worldbook-skill.json', import.meta.url));
            if (!res.ok) throw new Error('HTTP ' + res.status);
            await this.onImportBookJson(await res.text(), '雾港编年史');
        },
        async onRunSandboxTest(text) {
            const messages = [...(getContext().chat || [])];
            if (text.trim()) messages.push({ is_user: true, mes: text });
            if (!messages.length) throw new Error('请先输入试查文本');
            previewRequest?.abort();
            previewRequest = new AbortController();
            return (await search(messages, true, previewRequest.signal)).result;
        },
        async onToggleMute(entryId, muted) {
            const id = chatId();
            const state = await idbGetChatRuntimeState(id);
            const ids = new Set(state.mutedIds);
            if (muted) ids.add(entryId);
            else ids.delete(entryId);
            await idbSaveChatRuntimeState(id, { ...state, mutedIds: [...ids] });
            return changed();
        },
        async onBuildSkillMeta({ request, onProgress = null }) {
            skillRequest = request;
            const { signal } = request;
            const cfg = getConfig();
            if (!cfg.llmBase || !cfg.llmModel) {
                throw new Error('请先在「设置 → 检索服务 → 语言模型」中填写接口地址与模型名');
            }
            const allBooks = await loadAllBooks();
            const targets = selectedBooks(bookScopes(allBooks, cfg.entrySelection));
            if (!targets.some(b => b.entries.some(e => !e.constant))) throw new Error('请先在「书架」勾选需要生成摘要的非常驻条目');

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
            const snapshot = JSON.parse(jsonStr);
            const res = await importSnapshotJson(snapshot);
            await resetBookSelection(snapshot.books.map(b => b?.bookId));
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
                        invalidate();
                        const chatId = String(getContext()?.chatId || 'default');
                        await idbSaveChatRuntimeState(chatId, { ...await idbGetChatRuntimeState(chatId), beforeTurn: null, stickyMap: {}, cooldownMap: {}, mutedIds: [], holdReuse: false, reuseAnchor: null });
                        await refreshBooksList();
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

    bindHostEvents();
    registerSlashCommands();
    if (previewOnly && !(await idbListBooks()).length) {
        await controller.onLoadDemoBook();
    } else await refreshBooksList();
    capsuleView?.update({ state: getConfig().enabled ? 'idle' : 'paused' });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initExtension);
    } else {
        initExtension();
    }
}
