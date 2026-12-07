/**
 * LoreSense - Pure Native DOM UI Controller
 * Works identically inside SillyTavern and standalone ui/preview.html.
 */

const DRIVE_MODES = [
    { value: 'auto', label: '自动' },
    { value: 'hybrid', label: 'Hybrid' },
    { value: 'rerank', label: 'Rerank' },
    { value: 'decision', label: 'Decision' },
    { value: 'local', label: '纯本地' },
];

const CHAR_CAP_TIERS = [
    { value: 16000, label: '宽松 16k' },
    { value: 32000, label: '超大 32k' },
    { value: 0, label: '不限' },
];

const ENGINE_LABELS = {
    paused: '已暂停',
    local: '纯本地',
    rerank: 'Rerank',
    decision: 'Decision',
    hybrid: 'Hybrid',
};

const SOURCE_BADGE_MAP = {
    semantic: { label: '语义', kind: 'semantic' },
    rerank: { label: '语义', kind: 'semantic' },
    decision: { label: '语义', kind: 'semantic' },
    keyword: { label: '关键词', kind: 'keyword' },
    bm25: { label: '关键词', kind: 'keyword' },
    two_hop: { label: '2-Hop', kind: 'twohop' },
    twohop: { label: '2-Hop', kind: 'twohop' },
    sticky: { label: '粘性', kind: 'sticky' },
    constant: { label: '蓝灯', kind: 'sticky' },
};

function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
        if (val === undefined || val === null || val === false) continue;
        if (key === 'className') node.className = String(val);
        else if (key === 'text') node.textContent = String(val);
        else if (key === 'dataset' && typeof val === 'object') {
            for (const [dk, dv] of Object.entries(val)) {
                if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
            }
        } else if (key.startsWith('on') && typeof val === 'function') {
            node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key in node && key !== 'list' && key !== 'type') {
            node[key] = val;
        } else {
            node.setAttribute(key, val === true ? '' : String(val));
        }
    }
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(
            typeof child === 'string' || typeof child === 'number'
                ? document.createTextNode(String(child))
                : child
        );
    }
    return node;
}

function fmtScore(v) {
    if (typeof v !== 'number' || Number.isNaN(v)) return '--';
    return v.toFixed(2);
}

function fmtSec(ms) {
    if (typeof ms !== 'number' || Number.isNaN(ms) || ms < 0) return '0.00s';
    return `${(ms / 1000).toFixed(2)}s`;
}

function detectEngineKey(cfg) {
    if (!cfg?.enabled) return 'paused';
    const mode = String(cfg.mode || 'auto').toLowerCase();
    const hasRerank = Boolean((cfg.rerankBase || cfg.rerankApiUrl) && (cfg.rerankModel || cfg.rerankKey));
    const hasDecision = Boolean(cfg.decisionKeys || cfg.decisionKey || cfg.decisionBase);
    if (mode === 'local') return 'local';
    if (mode === 'rerank') return hasRerank ? 'rerank' : 'local';
    if (mode === 'decision') return hasDecision ? 'decision' : 'local';
    if (mode === 'hybrid') {
        if (hasRerank && hasDecision) return 'hybrid';
        if (hasDecision) return 'decision';
        if (hasRerank) return 'rerank';
        return 'local';
    }
    if (hasDecision) return 'decision';
    if (hasRerank) return 'rerank';
    return 'local';
}

function renderHitCard(hit, { mutedIds = new Set(), onToggleMute }) {
    const id = String(hit.id ?? hit.entry?.id ?? '');
    const isMuted = mutedIds.has(id);
    const sources = Array.isArray(hit.sources) && hit.sources.length ? hit.sources : ['semantic'];
    const uniqueBadges = [];
    const seenKinds = new Set();
    for (const s of sources) {
        const info = SOURCE_BADGE_MAP[String(s).toLowerCase()] || { label: String(s), kind: 'semantic' };
        const dedupeKey = `${info.kind}:${info.label}`;
        if (!seenKinds.has(dedupeKey)) {
            seenKinds.add(dedupeKey);
            uniqueBadges.push(info);
        }
    }

    const scorePills = [];
    if (hit.scores) {
        if (typeof hit.scores.rel === 'number') {
            scorePills.push(el('span', { className: 'loresense-score-pill' }, ['相关 ', el('strong', { text: fmtScore(hit.scores.rel) })]));
        }
        if (typeof hit.scores.vibe === 'number') {
            scorePills.push(el('span', { className: 'loresense-score-pill' }, ['氛围 ', el('strong', { text: fmtScore(hit.scores.vibe) })]));
        }
        if (typeof hit.scores.need === 'number') {
            scorePills.push(el('span', { className: 'loresense-score-pill' }, ['必要 ', el('strong', { text: fmtScore(hit.scores.need) })]));
        }
    } else if (typeof hit.score === 'number') {
        scorePills.push(el('span', { className: 'loresense-score-pill' }, ['分值 ', el('strong', { text: fmtScore(hit.score) })]));
    }
    const chars = hit.entry?.chars ?? hit.entry?.content?.length ?? 0;
    if (chars > 0) {
        scorePills.push(el('span', { className: 'loresense-score-pill' }, [`${chars} 字`]));
    }

    return el('div', { className: 'loresense-hit-item', dataset: { blocked: isMuted ? 'true' : 'false' } }, [
        el('div', { className: 'loresense-hit-top' }, [
            el('div', { className: 'loresense-hit-title-wrap' }, [
                el('div', { className: 'loresense-hit-title', text: hit.title || hit.entry?.title || id }),
                el('div', { className: 'loresense-badges' }, [
                    ...uniqueBadges.map((b) => el('span', { className: 'loresense-badge', dataset: { kind: b.kind }, text: b.label })),
                    isMuted ? el('span', { className: 'loresense-badge', dataset: { kind: 'blocked' }, text: '已屏蔽' }) : null,
                ]),
            ]),
            typeof onToggleMute === 'function'
                ? el('button', {
                    type: 'button',
                    className: `loresense-btn loresense-btn-xs ${isMuted ? '' : 'loresense-btn-danger'}`,
                    text: isMuted ? '取消屏蔽' : '本轮屏蔽',
                    onClick: (e) => {
                        e.stopPropagation();
                        onToggleMute(id, !isMuted);
                    },
                })
                : null,
        ]),
        scorePills.length ? el('div', { className: 'loresense-scores' }, scorePills) : null,
        hit.reason ? el('div', { className: 'loresense-hit-reason', text: hit.reason }) : null,
    ]);
}

/**
 * Mount the single-line Live Status Capsule + expandable Hit Review Drawer.
 */
export function mountStatusCapsule(hostEl, controller) {
    const root = el('div', { className: 'loresense-capsule-root' });
    const wrap = el('div', { className: 'loresense-capsule-wrap' });
    const dot = el('span', { className: 'loresense-dot', dataset: { state: 'idle' } });
    const label = el('span', { className: 'loresense-capsule-text', text: 'LoreSense · 就绪，发送对话后显示命中状态' });
    const caret = el('span', { className: 'loresense-capsule-caret', text: '▾' });
    const drawer = el('div', { className: 'loresense-drawer', hidden: true });

    let expanded = false;
    let searchingTimer = null;
    let searchingStart = 0;

    const bar = el('button', {
        type: 'button',
        className: 'loresense-capsule-bar',
        'aria-expanded': 'false',
        onClick: () => {
            expanded = !expanded;
            bar.setAttribute('aria-expanded', String(expanded));
            drawer.hidden = !expanded;
        },
    }, [
        el('span', { className: 'loresense-capsule-left' }, [dot, label]),
        caret,
    ]);

    wrap.appendChild(bar);
    wrap.appendChild(drawer);
    root.appendChild(wrap);
    hostEl.appendChild(root);

    function stopTimer() {
        if (searchingTimer) {
            clearInterval(searchingTimer);
            searchingTimer = null;
        }
    }

    function update(snapshot = {}) {
        stopTimer();
        const state = snapshot.state || 'idle';
        dot.dataset.state = state;

        if (state === 'paused') {
            label.textContent = 'LoreSense · 已暂停';
            drawer.replaceChildren(el('div', { className: 'loresense-drawer-empty', text: '插件已暂停，开启后自动感知语义。' }));
            return;
        }

        if (state === 'searching') {
            searchingStart = Date.now();
            const tick = () => {
                const sec = ((Date.now() - searchingStart) / 1000).toFixed(1);
                label.textContent = `LoreSense 语义感知中… ${sec}s`;
            };
            tick();
            searchingTimer = setInterval(tick, 100);
            return;
        }

        if (state === 'error') {
            label.textContent = `LoreSense · ${snapshot.error || '检索异常，已降级'}`;
            return;
        }

        const hits = Array.isArray(snapshot.selected) ? snapshot.selected : [];
        const dropped = Array.isArray(snapshot.dropped) ? snapshot.dropped : [];
        const mutedIds = new Set(Array.isArray(snapshot.mutedIds) ? snapshot.mutedIds.map(String) : []);
        const engineName = ENGINE_LABELS[snapshot.modeUsed] || snapshot.modeUsed || 'Local';
        const reusedTag = snapshot.reused ? ' · Swipe缓存' : '';
        const intentTag = snapshot.intentRewrite?.used ? ' · 意图拆解' : '';

        label.textContent = hits.length > 0
            ? `LoreSense · 命中 ${hits.length} 条 (${fmtSec(snapshot.tookMs)} · ${engineName}${intentTag}${reusedTag})`
            : `LoreSense · 本轮未触发新条目 (${fmtSec(snapshot.tookMs)} · ${engineName})`;

        const nodes = [];
        const trace = snapshot.trace || null;
        if (trace) {
            const bits = [];
            if (Number.isFinite(trace.activeGreenEntries)) bits.push(`扫描 ${trace.activeGreenEntries} 条`);
            if (trace.skillMetaCount > 0) bits.push(`Skill ${trace.skillMetaCount}/${trace.activeGreenEntries}`);
            if (trace.skippedExternalCount > 0) bits.push(`跳过外部索引 ${trace.skippedExternalCount} 条`);
            if (bits.length) nodes.push(el('div', { className: 'loresense-hint', text: bits.join(' · ') }));
            if (trace.fallbackNote) nodes.push(el('div', { className: 'loresense-toast', dataset: { tone: 'error' }, text: trace.fallbackNote }));
        }
        if (snapshot.intentRewrite?.used) {
            nodes.push(el('div', {
                className: 'loresense-toast',
                text: `意图拆解：${snapshot.intentRewrite.intent || ''}${snapshot.intentRewrite.entities?.length ? ` [${snapshot.intentRewrite.entities.join('、')}]` : ''}`,
            }));
        }

        if (hits.length === 0) {
            nodes.push(el('div', { className: 'loresense-drawer-empty', text: snapshot.reason || '当前对话未触发绿灯世界书。' }));
        } else {
            for (const hit of hits) {
                nodes.push(renderHitCard(hit, {
                    mutedIds,
                    onToggleMute: (id, shouldMute) => controller?.onToggleMute?.(id, shouldMute),
                }));
            }
        }

        if (dropped.length > 0) {
            const vetoCount = dropped.filter((d) => String(d.reason || '').includes('氛围')).length;
            const summaryText = vetoCount > 0
                ? `查看未入选/拦截条目 (${dropped.length}，含防出戏 ${vetoCount} 条)`
                : `查看未入选/拦截条目 (${dropped.length})`;
            const droppedDetails = el('details', { className: 'loresense-dropped-details' }, [
                el('summary', { className: 'loresense-hint', text: summaryText }),
                ...dropped.slice(0, 20).map((d) => renderHitCard(d, { mutedIds: new Set() })),
            ]);
            nodes.push(droppedDetails);
        }

        drawer.replaceChildren(...nodes);
    }

    return {
        root,
        update,
        setExpanded(v) {
            expanded = Boolean(v);
            bar.setAttribute('aria-expanded', String(expanded));
            drawer.hidden = !expanded;
        },
        destroy() {
            stopTimer();
            root.remove();
        },
    };
}

/**
 * Mount the full LoreSense settings & live sandbox panel (4 core controls + collapsible Advanced drawer).
 */
export function mountLoreSensePanel(container, controller) {
    const root = el('div', { className: 'loresense-root' });
    const panel = el('div', { className: 'loresense-panel' });
    root.appendChild(panel);
    container.replaceChildren(root);

    let toastTimer = null;
    const toastBox = el('div', { className: 'loresense-toast', hidden: true });
    function showToast(msg, tone = 'info') {
        if (toastTimer) clearTimeout(toastTimer);
        toastBox.textContent = msg;
        toastBox.dataset.tone = tone;
        toastBox.hidden = false;
        toastTimer = setTimeout(() => { toastBox.hidden = true; }, 3500);
    }

    // 1. Header + Master Switch + Engine Badge
    const engineBadge = el('span', { className: 'loresense-engine-badge', text: '纯本地' });
    const enabledInput = el('input', { type: 'checkbox' });
    const headerCard = el('div', { className: 'loresense-card' }, [
        el('div', { className: 'loresense-header' }, [
            el('div', { className: 'loresense-brand' }, [
                el('span', { className: 'loresense-brand-title', text: 'LoreSense 语义世界书' }),
                engineBadge,
            ]),
            el('label', { className: 'loresense-switch-wrap' }, [
                el('span', { className: 'loresense-switch-label', text: '启用' }),
                el('span', { className: 'loresense-switch' }, [
                    enabledInput,
                    el('span', { className: 'loresense-switch-track' }),
                ]),
            ]),
        ]),
        el('div', { className: 'loresense-hint', text: '零向量、全量语义扫描、绝不截断单条正文。默认 Depth 3 注入以保护主模型 Prompt Cache。' }),
    ]);

    // 2. Managed Worldbooks Selector + Dropzone
    const bookListEl = el('div', { className: 'loresense-book-list' });
    const fileInput = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
    const dropzone = el('div', { className: 'loresense-dropzone' }, [
        el('span', { className: 'loresense-dropzone-text', text: '拖入 ST worldbook.json 或 V2 角色卡' }),
        el('div', { className: 'loresense-btn-row' }, [
            el('button', { type: 'button', className: 'loresense-btn', text: '导入 JSON', onClick: () => fileInput.click() }),
            el('button', {
                type: 'button',
                className: 'loresense-btn',
                text: '加载演示世界书',
                onClick: async () => {
                    try {
                        await controller.onLoadDemoBook?.();
                        showToast('已加载「雾港编年史」12 条演示世界书');
                    } catch (e) {
                        showToast(`加载演示失败: ${e.message}`, 'error');
                    }
                },
            }),
        ]),
        fileInput,
    ]);

    const handleFiles = async (files) => {
        for (const f of Array.from(files || [])) {
            try {
                const text = await f.text();
                await controller.onImportBookJson?.(text, f.name.replace(/\.json$/i, ''));
                showToast(`已导入世界书：${f.name}`);
            } catch (e) {
                showToast(`导入失败: ${e.message}`, 'error');
            }
        }
    };
    fileInput.addEventListener('change', (e) => { handleFiles(e.target.files); fileInput.value = ''; });
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('loresense-dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('loresense-dragover'));
    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('loresense-dragover');
        handleFiles(e.dataTransfer?.files);
    });

    let skillAbort = null;
    const buildSkillBtn = el('button', {
        type: 'button',
        className: 'loresense-btn loresense-btn-xs',
        text: '建 Skill',
        title: '用 LLM 为托管世界书批量生成并缓存 Skill 摘要与触发时机（增量跳过已有条目）',
        onClick: async () => {
            if (skillAbort) {
                skillAbort.abort();
                return;
            }
            if (typeof controller.onBuildSkillMeta !== 'function') return;
            const ctrl = new AbortController();
            skillAbort = ctrl;
            buildSkillBtn.textContent = '停止';
            try {
                const res = await controller.onBuildSkillMeta({
                    signal: ctrl.signal,
                    onProgress: (p) => {
                        showToast(`正在构建「${p.bookName}」Skill ${p.done}/${p.total}（成功 ${p.built}）`);
                    },
                });
                const covered = res.totalNative + res.totalCached + res.totalBuilt;
                if (res.aborted) {
                    showToast(`已停止 Skill 构建：新增 ${res.totalBuilt} 条（覆盖 ${covered}/${res.totalGreen}）`);
                } else if (res.totalBuilt === 0 && res.totalFailed === 0) {
                    showToast(`托管世界书均已有 Skill 元数据（覆盖 ${covered}/${res.totalGreen}）`);
                } else {
                    showToast(`Skill 构建完成：新增 ${res.totalBuilt} 条${res.totalFailed ? `，失败 ${res.totalFailed} 条` : ''}（覆盖 ${covered}/${res.totalGreen}）`);
                }
            } catch (e) {
                showToast(`Skill 构建失败: ${e.message}`, 'error');
            } finally {
                skillAbort = null;
                buildSkillBtn.textContent = '建 Skill';
            }
        },
    });

    const booksCard = el('div', { className: 'loresense-card' }, [
        el('div', { className: 'loresense-section-head' }, [
            el('span', { className: 'loresense-section-title', text: '托管的世界书' }),
            buildSkillBtn,
        ]),
        bookListEl,
        dropzone,
    ]);

    // 3. Drive Mode Segmented Selector + Optional 1-shot LLM Intent Toggle
    const modeButtons = new Map();
    const segmented = el('div', { className: 'loresense-segmented' }, DRIVE_MODES.map((m) => {
        const btn = el('button', {
            type: 'button',
            className: 'loresense-seg-btn',
            'aria-pressed': 'false',
            text: m.label,
            onClick: () => controller.onUpdateConfig?.({ mode: m.value }),
        });
        modeButtons.set(m.value, btn);
        return btn;
    }));

    const intentRewriteInput = el('input', { type: 'checkbox' });
    const modeCard = el('div', { className: 'loresense-card' }, [
        el('div', { className: 'loresense-section-head' }, [
            el('span', { className: 'loresense-section-title', text: '驱动模式' }),
            el('span', { className: 'loresense-hint', text: '自动优先全量 Decision；超大书库可选 Hybrid' }),
        ]),
        segmented,
        el('label', { className: 'loresense-switch-wrap' }, [
            el('span', { className: 'loresense-switch' }, [
                intentRewriteInput,
                el('span', { className: 'loresense-switch-track' }),
            ]),
            el('span', { className: 'loresense-switch-label', text: '开启 1-shot 轻量 LLM 意图拆解（吃透潜台词与隐喻）' }),
        ]),
    ]);

    // 4. Safety Char Ceiling Pills (never hard-pinches context)
    const capButtons = new Map();
    const capPills = el('div', { className: 'loresense-pills' }, CHAR_CAP_TIERS.map((tier) => {
        const btn = el('button', {
            type: 'button',
            className: 'loresense-pill-btn',
            'aria-pressed': 'false',
            text: tier.label,
            onClick: () => controller.onUpdateConfig?.({ maxTotalChars: tier.value }),
        });
        capButtons.set(tier.value, btn);
        return btn;
    }));

    const budgetCard = el('div', { className: 'loresense-card' }, [
        el('div', { className: 'loresense-section-head' }, [
            el('span', { className: 'loresense-section-title', text: '安全字数天花板' }),
            el('span', { className: 'loresense-hint', text: '过线即整条原文放行，绝不截断单条' }),
        ]),
        capPills,
    ]);

    // Built-in 1-sentence Live Sandbox Tester
    const testInput = el('input', {
        type: 'text',
        className: 'loresense-input',
        placeholder: '试跑一句不含关键词的话，如：她攥紧发凉的左手腕，隐约觉得契约在收紧…',
    });
    const testOutput = el('div', { className: 'loresense-test-output' });
    const testBtn = el('button', { type: 'submit', className: 'loresense-btn loresense-btn-primary', text: '试跑' });
    const testForm = el('form', {
        className: 'loresense-test-form',
        onSubmit: async (e) => {
            e.preventDefault();
            const q = testInput.value.trim();
            if (!q) return;
            testBtn.disabled = true;
            try {
                const res = await controller.onRunSandboxTest?.(q);
                if (res) {
                    const cards = (res.selected || []).map((h) => renderHitCard(h, { mutedIds: new Set() }));
                    testOutput.replaceChildren(
                        el('div', { className: 'loresense-hint', text: `试跑结果：命中 ${cards.length} 条 · ${fmtSec(res.tookMs)} · ${ENGINE_LABELS[res.modeUsed] || res.modeUsed}` }),
                        ...(cards.length ? cards : [el('div', { className: 'loresense-drawer-empty', text: '未命中任何绿灯条目' })])
                    );
                }
            } catch (err) {
                showToast(`试跑失败: ${err.message}`, 'error');
            } finally {
                testBtn.disabled = false;
            }
        },
    }, [testInput, testBtn]);

    const sandboxCard = el('div', { className: 'loresense-card' }, [
        el('div', { className: 'loresense-section-head' }, [
            el('span', { className: 'loresense-section-title', text: '实时试跑沙盒' }),
        ]),
        testForm,
        testOutput,
    ]);

    // Collapsible Advanced Settings Drawer
    const makeField = (labelText, inputType, placeholder, key, isNum = false) => {
        const input = el('input', {
            type: inputType,
            className: 'loresense-input',
            placeholder,
            onChange: () => {
                const raw = input.value.trim();
                if (isNum) {
                    if (raw === '') {
                        controller.onUpdateConfig?.({ [key]: undefined });
                        return;
                    }
                    const n = Number(raw);
                    if (!Number.isFinite(n)) return;
                    controller.onUpdateConfig?.({ [key]: n });
                } else {
                    controller.onUpdateConfig?.({ [key]: raw });
                }
            },
        });
        return { wrap: el('div', { className: 'loresense-field' }, [el('label', { text: labelText }), input]), input };
    };

    const fRerankBase = makeField('Rerank Base URL', 'text', 'https://api.siliconflow.cn/v1', 'rerankBase');
    const fRerankKey = makeField('Rerank API Key', 'password', 'sk-...', 'rerankKey');
    const fRerankModel = makeField('Rerank Model', 'text', 'BAAI/bge-reranker-v2-m3', 'rerankModel');

    const fDecBase = makeField('Decision Base URL', 'text', '留空默认 Gemini / 填 SystemOne 地址', 'decisionBase');
    const fDecKeyInput = el('textarea', {
        rows: 2,
        className: 'loresense-input',
        placeholder: '支持多 Key（换行或逗号分隔）自动轮询与 429 切换',
        onChange: () => controller.onUpdateConfig?.({ decisionKey: fDecKeyInput.value.trim() }),
    });
    const fDecKey = {
        wrap: el('div', { className: 'loresense-field' }, [el('label', { text: 'Decision API Key(s)' }), fDecKeyInput]),
        input: fDecKeyInput,
    };
    const fDecModel = makeField('Decision Model', 'text', 'gemini-decision-1 或 subq-snap-1.2', 'decisionModel');

    const fLlmBase = makeField('旁路 LLM Base URL', 'text', 'https://api.openai.com/v1', 'llmBase');
    const fLlmKey = makeField('旁路 LLM API Key', 'password', 'sk-...', 'llmKey');
    const fLlmModel = makeField('旁路 LLM Model', 'text', '留空或填模型名', 'llmModel');
    const fMaxTokens = makeField('max_tokens（留空沿用原生上限）', 'number', '留空默认不传', 'maxTokens');
    const fTemperature = makeField('temperature（留空沿用模型默认）', 'number', '留空默认不传', 'temperature');
    fTemperature.input.step = '0.1';
    const fReasoning = makeField('reasoning_effort（可选）', 'text', '留空默认 / low / medium / high', 'reasoningEffort');

    const makeLimitField = (labelText, placeholder, limitKey) => {
        const input = el('input', {
            type: 'number',
            min: '0',
            className: 'loresense-input',
            placeholder,
            onChange: () => {
                const raw = input.value.trim();
                const cur = { ...(lastConfig?.retrievalLimits || {}) };
                if (raw === '') {
                    delete cur[limitKey];
                } else {
                    const n = Number(raw);
                    if (!Number.isFinite(n) || n < 0) return;
                    cur[limitKey] = Math.floor(n);
                }
                controller.onUpdateConfig?.({ retrievalLimits: cur });
            },
        });
        return { wrap: el('div', { className: 'loresense-field' }, [el('label', { text: labelText }), input]), input };
    };
    let lastConfig = {};
    const fScanCardMax = makeLimitField('扫描摘要字数上限（默认 2000，0=不限）', '2000', 'scanCardMaxChars');
    const fHybridCap = makeLimitField('Hybrid 送 Decision 上限（默认 40，0=不限）', '40', 'hybridDecisionCap');

    const fDepth = makeField('注入深度 @D（保 Prompt Cache）', 'number', '3', 'depth', true);
    const fTimeout = makeField('超时熔断 (ms)', 'number', '8000', 'timeoutMs', true);
    const fVibe = makeField('防出戏阈值 (vibe)', 'number', '0.25', 'vibeFloor', true);
    fVibe.input.step = '0.05';
    fVibe.input.min = '0';
    fVibe.input.max = '1';

    const snapImportInput = el('input', { type: 'file', accept: '.json', hidden: true });
    snapImportInput.addEventListener('change', async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        try {
            const res = await controller.onImportSnapshot?.(await f.text());
            showToast(`已恢复快照：${res?.importedBooks ?? 0} 本世界书`);
        } catch (err) {
            showToast(`恢复失败: ${err.message}`, 'error');
        }
        snapImportInput.value = '';
    });

    const advancedDetails = el('details', { className: 'loresense-details' }, [
        el('summary', { className: 'loresense-details-summary' }, [
            el('span', { text: '高级配置（API / 深度 / 熔断 / 备份）' }),
            el('span', { className: 'loresense-details-chevron', text: '▸' }),
        ]),
        el('div', { className: 'loresense-details-body' }, [
            el('div', { className: 'loresense-field-group' }, [
                el('div', { className: 'loresense-field-group-title', text: 'Rerank 语义宽扫 API' }),
                fRerankBase.wrap,
                el('div', { className: 'loresense-grid-2' }, [fRerankKey.wrap, fRerankModel.wrap]),
            ]),
            el('div', { className: 'loresense-field-group' }, [
                el('div', { className: 'loresense-field-group-title', text: 'Decision 多维门控 API' }),
                fDecBase.wrap,
                el('div', { className: 'loresense-grid-2' }, [fDecKey.wrap, fDecModel.wrap]),
            ]),
            el('div', { className: 'loresense-field-group' }, [
                el('div', { className: 'loresense-field-group-title', text: '旁路 LLM（用于「建 Skill」与 1-Shot 意图拆解，可选）' }),
                fLlmBase.wrap,
                el('div', { className: 'loresense-grid-2' }, [fLlmKey.wrap, fLlmModel.wrap]),
                el('div', { className: 'loresense-grid-3' }, [fMaxTokens.wrap, fTemperature.wrap, fReasoning.wrap]),
            ]),
            el('div', { className: 'loresense-field-group' }, [
                el('div', { className: 'loresense-field-group-title', text: '注入与工程护栏（填 0 表示不限制，原样透传）' }),
                el('div', { className: 'loresense-grid-3' }, [fDepth.wrap, fTimeout.wrap, fVibe.wrap]),
                el('div', { className: 'loresense-grid-2' }, [fScanCardMax.wrap, fHybridCap.wrap]),
                el('div', { className: 'loresense-hint', text: '默认 Depth 3 注入在对话尾部附近，避免污染 System Prompt 头部导致主模型 Prompt Cache 失效。' }),
            ]),
            el('div', { className: 'loresense-btn-row' }, [
                el('button', {
                    type: 'button',
                    className: 'loresense-btn',
                    text: '导出配置与书库快照',
                    onClick: async () => {
                        try {
                            await controller.onExportSnapshot?.();
                            showToast('已导出快照 JSON');
                        } catch (err) {
                            showToast(`导出失败: ${err.message}`, 'error');
                        }
                    },
                }),
                el('button', {
                    type: 'button',
                    className: 'loresense-btn',
                    text: '导入快照',
                    onClick: () => snapImportInput.click(),
                }),
                snapImportInput,
            ]),
        ]),
    ]);

    enabledInput.addEventListener('change', () => controller.onUpdateConfig?.({ enabled: enabledInput.checked }));
    intentRewriteInput.addEventListener('change', () => controller.onUpdateConfig?.({ llmIntentRewrite: intentRewriteInput.checked }));

    panel.append(headerCard, toastBox, booksCard, modeCard, budgetCard, sandboxCard, advancedDetails);

    function sync(state = {}) {
        const cfg = state.config || {};
        lastConfig = cfg;
        enabledInput.checked = Boolean(cfg.enabled);
        intentRewriteInput.checked = Boolean(cfg.llmIntentRewrite);

        const engKey = detectEngineKey(cfg);
        engineBadge.dataset.engine = engKey;
        engineBadge.textContent = ENGINE_LABELS[engKey] || engKey;

        const modeVal = cfg.mode || 'auto';
        for (const [v, btn] of modeButtons.entries()) {
            btn.setAttribute('aria-pressed', String(v === modeVal));
        }
        const capVal = Number(cfg.maxTotalChars ?? 16000);
        for (const [v, btn] of capButtons.entries()) {
            btn.setAttribute('aria-pressed', String(v === capVal));
        }

        fRerankBase.input.value = cfg.rerankBase || '';
        fRerankKey.input.value = cfg.rerankKey || '';
        fRerankModel.input.value = cfg.rerankModel || '';
        fDecBase.input.value = cfg.decisionBase || '';
        fDecKey.input.value = cfg.decisionKey || '';
        fDecModel.input.value = cfg.decisionModel || '';
        fLlmBase.input.value = cfg.llmBase || '';
        fLlmKey.input.value = cfg.llmKey || '';
        fLlmModel.input.value = cfg.llmModel || '';
        fMaxTokens.input.value = cfg.maxTokens ?? '';
        fTemperature.input.value = cfg.temperature ?? '';
        fReasoning.input.value = cfg.reasoningEffort ?? '';
        const lim = cfg.retrievalLimits && typeof cfg.retrievalLimits === 'object' ? cfg.retrievalLimits : {};
        fScanCardMax.input.value = lim.scanCardMaxChars ?? '';
        fHybridCap.input.value = lim.hybridDecisionCap ?? '';
        fDepth.input.value = String(cfg.depth ?? 3);
        fTimeout.input.value = String(cfg.timeoutMs ?? 8000);
        fVibe.input.value = String(cfg.vibeFloor ?? 0.25);

        // Render worldbook chips
        const books = Array.isArray(state.books) ? state.books : [];
        const enabledIds = new Set(Array.isArray(cfg.enabledBookIds) ? cfg.enabledBookIds : []);
        if (books.length === 0) {
            bookListEl.replaceChildren(el('div', { className: 'loresense-hint', text: '尚未检测到世界书，可点击下方加载演示世界书或拖入 JSON。' }));
        } else {
            bookListEl.replaceChildren(...books.map((b) => {
                const active = enabledIds.has(b.bookId);
                const cb = el('input', {
                    type: 'checkbox',
                    checked: active,
                    onChange: () => controller.onToggleBook?.(b.bookId, cb.checked),
                });
                return el('label', { className: 'loresense-book-chip', dataset: { active: String(active) } }, [
                    cb,
                    el('span', { className: 'loresense-book-name', text: b.bookName || b.bookId }),
                    el('span', { className: 'loresense-book-tag', text: b.source === 'st' ? `ST · ${b.count}条` : `${b.count}条` }),
                    b.source !== 'st'
                        ? el('button', {
                            type: 'button',
                            className: 'loresense-book-del',
                            title: '删除本地导入世界书',
                            text: '×',
                            onClick: (e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                controller.onDeleteBook?.(b.bookId);
                            },
                        })
                        : null,
                ]);
            }));
        }
    }

    return { root, sync, showToast };
}
