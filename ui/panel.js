import { exportWorldbookJson } from '../engine/worldbook_adapter.js';
import { normalizeAliases } from '../engine/query_builder.js';
import { configuredServices, serviceLabels } from '../engine/retrieval_engine.js';
import { isSelected, selectedBooks } from '../engine/entry_scope.js';

function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
}

function button(text, action, className = '') {
    const el = node('button', text, className);
    el.type = 'button';
    el.onclick = action;
    return el;
}

function fold(label, className = '') {
    const details = node('details', null, className);
    details.append(node('summary', label));
    return details;
}

function listHits(container, result, mute) {
    const { selected, pinned, dropped, modeUsed, tookMs, fallbackNote, confirmed, reused } = result;
    const extra = selected.filter(h => !h.isExplicit && !h.isSticky).length;
    const hits = [...selected, ...pinned];
    const chars = hits.reduce((sum, h) => sum + h.entry.content.length, 0);
    container.replaceChildren();
    if (fallbackNote) container.append(node('p', fallbackNote, 'ls-warn'));
    if (result.trace?.heldSkipped) container.append(node('p', '已跳过 ' + result.trace.heldSkipped +
        ' 条有变动或当前不可用的资料。关闭持续复用可在下轮重新检索。', 'ls-warn'));
    const line = node('div', null, 'ls-statline');
    line.append(node('strong', (confirmed ? '已采用 ' : '推荐 ') + hits.length + ' 条'),
        node('span', serviceLabels[modeUsed] + ' · ' + (result.trace?.strategyUsed === 'hold' ? '已复用' : reused ? '缓存' : tookMs + ' ms'), 'ls-muted'));
    container.append(line, node('p', '关键词 ' + selected.filter(h => h.isExplicit).length +
        ' · 补充 ' + extra + ' · 延续 ' + selected.filter(h => !h.isExplicit && h.isSticky).length +
        ' · 常驻 ' + pinned.length + ' · ' + chars + ' 字', 'ls-muted'));
    if (result.nativeExtra?.length) {
        const extra = fold('酒馆另行触发 · ' + result.nativeExtra.length);
        extra.append(node('p', result.nativeExtra.map(e => e.title).join('、'), 'ls-muted'));
        container.append(extra);
    }
    if (!hits.length) container.append(node('p', '没有命中。可在书架里查找条目，核对关键词和启用状态。'));
    function fill(target, items, active) {
        let offset = 0;
        function more() {
            for (const hit of items.slice(offset, offset + 30)) {
                const box = fold(hit.title, 'ls-hit');
                const summary = box.firstChild;
                summary.append(node('span', hit.reason, 'ls-reason'));
                box.ontoggle = () => {
                    if (!box.open || box.childElementCount > 1) return;
                    box.append(node('p', hit.entry.bookName + ' · #' + hit.entry.uid + ' · ' +
                        hit.entry.content.length + ' 字' + (hit.score != null ? ' · 得分 ' + hit.score.toFixed(2) : ''), 'ls-muted'),
                        node('div', hit.entry.content, 'ls-body'));
                    if (active && !(hit.entry._native && hit.entry.constant)) box.append(button(hit.entry._native ? '本局停止推荐此条' : '本局屏蔽此条', () => mute(hit.id, true)));
                };
                target.append(box);
            }
            offset += 30;
            if (offset < items.length) target.append(button('显示更多', e => { e.target.remove(); more(); }));
        }
        more();
    }
    fill(container, hits, true);
    if (dropped.length) {
        const other = fold('未采用 · ' + dropped.length, 'ls-other');
        other.ontoggle = () => {
            if (other.open && other.childElementCount === 1) fill(other, dropped, false);
        };
        container.append(other);
    }
}

export function mountStatusCapsule(host, controller) {
    const root = fold('LoreSense', 'ls-app ls-status');
    const body = node('div');
    root.append(body);
    host.replaceChildren(root);
    let holding = false;
    return { update({ state, result, error, holdReuse }) {
        if (holdReuse !== undefined) holding = holdReuse;
        if (state === 'idle' || state === 'paused') holding = false;
        body.replaceChildren();
        root.hidden = state === 'idle' || state === 'paused';
        root.firstChild.textContent = 'LoreSense · ' + (result
            ? (holding ? '持续复用 · ' : '') + (result.confirmed ? '采用 ' : '推荐 ') + (result.selected.length + result.pinned.length) + ' 条'
            : error || '检索中…');
        if (result) {
            listHits(body, result, (id, muted) => controller.onToggleMute(id, muted));
            const toggle = button(holding ? '关闭复用，下轮重新检索' : '开启持续复用', async () => {
                try { await controller.onHoldReuse(!holding); }
                catch (err) { body.prepend(node('p', err.message, 'ls-warn')); }
            });
            toggle.setAttribute('aria-pressed', String(holding));
            body.prepend(toggle);
        }
        else root.open = false;
    } };
}

export function mountLoreSensePanel(host, controller) {
    const root = node('section', null, 'ls-app ls-panel');
    root.innerHTML = `
        <header class="ls-row ls-header">
          <div class="ls-brand"><svg viewBox="0 0 28 28" aria-hidden="true"><path d="M14 7Q8 3 2 5v17q6-2 12 2 6-4 12-2V5q-6-2-12 2v17M6 10l4 1m-4 3 4 1m8-4 4-1m-4 5 4-1"/></svg><div class="ls-brand-copy"><strong>LoreSense</strong><span>语境世界书</span></div></div>
          <label class="ls-switch"><span data-enabled-label></span><input type="checkbox" data-key="enabled" aria-label="启用 LoreSense"></label>
        </header>
        <nav aria-label="世界书"><button type="button">试查</button><button type="button">书架</button><button type="button">设置</button></nav>
        <div role="alert" class="ls-warn"></div>
        <section data-page>
          <div class="ls-page-heading"><div><h2>试查当前语境</h2><p>先看会被召回的资料，再决定是否发送下一句。</p></div></div>
          <div class="ls-context-row"><button type="button" class="ls-context-select" data-books></button><button type="button" class="ls-context-select" data-mode></button></div>
          <label class="ls-hold-control"><input type="checkbox" data-hold> 本聊天持续复用</label>
          <p class="ls-muted" data-hold-note></p>
          <textarea rows="3" data-query aria-label="试查文本" placeholder="输入下一句，或留空使用当前对话"></textarea>
          <div class="ls-row"><span class="ls-muted" data-tip></span><button type="button" class="ls-primary" data-run>试查</button></div>
          <div data-results aria-live="polite"></div>
        </section>
        <section data-page hidden>
          <div class="ls-page-heading"><div><h2>书架</h2><p>只处理已选条目，其余原生条目由酒馆管理。</p></div></div>
          <div class="ls-tools"></div>
          <input type="search" data-filter placeholder="搜索书名、关键词或正文" aria-label="搜索书架">
          <div data-shelf></div>
          <div data-edit></div>
          <div data-muted></div>
        </section>
        <section data-page hidden>
          <div class="ls-page-heading"><div><h2>设置</h2><p>配置检索服务，选择哪些世界书条目交给酒馆。</p></div></div>
          <label>界面主题<select data-key="theme">
            <option value="follow">跟随酒馆主题</option><option value="dark">深色</option><option value="light">浅色</option>
          </select></label>
          <label>检索方式<select data-key="mode">
            <option value="auto">自动选择已配置的服务</option>
            <option value="decision">Decision 优先</option><option value="llm">仅语言模型</option>
            <option value="rerank">重排优先</option>
          </select></label>
          <p class="ls-muted">检索会向所选服务发送近期对话、场景注记和条目扫描卡。自动模式依次尝试已配置的 Decision、重排和语言模型。全部失败时跳过本轮，酒馆照常扫描。</p>
          <details data-service><summary>检索服务</summary>
            <p class="ls-muted">密钥随酒馆设置保存。仅填写你信任的服务。多把 Decision 密钥用空格或逗号分隔。</p>
            <div data-api></div>
            <div class="ls-grid">
              <label>触发阈值<input data-key="decisionThreshold" type="number" min="0" max="1" step="0.01"></label>
              <label>超时（毫秒）<input data-key="timeoutMs" type="number" min="0"></label>
            </div>
            <label><input type="checkbox" data-key="crossfire"> 二阶段原文确认</label>
            <p class="ls-muted">默认只用 Skill 初筛。手动打开后，约 0.4 分以上的候选再读取原文确认。没有 Skill 的条目始终直接读取正文。</p>
          </details>
          <label data-precision><input type="checkbox" data-key="precision"> 接管已勾选的原生普通绿灯</label>
          <p class="ls-muted" data-precision>默认只补充推荐。开启后，仅过滤书架中已勾选但本轮未推荐的普通绿灯。未勾选的条目和常驻、时效、特殊规则仍由酒馆处理。</p>
          <label><input type="checkbox" data-key="reduceNoise"> 减少共用关键词和密集关联误触</label>
          <label><input type="checkbox" data-key="roleContext"> 结合本轮回复角色检索</label>
          <p class="ls-muted">闲聊也会参考角色的说话方式和近期互动。旁白卡或多人共用一张卡时可关闭。</p>
          <label><input type="checkbox" data-key="competeSimilar"> 同名章节得分和顺序相同时，优先放入更贴合对话的章节</label>
          <div class="ls-grid">
            <label>扫描消息数<input type="number" min="1" data-key="scanDepth"></label>
            <label>关联扩展<select data-key="maxHops"><option value="0">关闭</option><option value="1">一层</option><option value="2">两层</option></select></label>
            <label>本地书字数上限<input type="number" min="0" data-key="maxTotalChars"></label>
            <label>本地书注入深度<input type="number" min="0" data-key="depth"></label>
          </div>
          <p class="ls-muted">字数上限填 0 表示不限。原生书沿用酒馆的预算和位置。</p>
          <details><summary>别名</summary>
            <label>每行一组，第一项为标题或关键词<textarea data-aliases rows="3" placeholder="赤铜怀表 | 老铜表 | 怀中钟"></textarea></label>
          </details>
          <details><summary>检索摘要 · Skill</summary>
            <label><input type="checkbox" data-key="compactSkill"> Decision 使用自然语言摘要</label>
            <p class="ls-muted">只发送 Skill 里的自然语言摘要，不发送触发条件、实体列表或排除条件。</p>
            <p class="ls-muted">手动调用上方语言模型，只发送书架中已勾选且待处理的非常驻条目正文，可能产生费用。</p>
            <div class="ls-row"><button data-build type="button">生成缺失摘要</button><span data-progress></span></div>
          </details>
          <details><summary>备份与恢复</summary>
            <p class="ls-muted">包含本地书及所有聊天的运行记录，也可能包含旧版角色记忆。请妥善保管。</p>
            <div class="ls-row" data-backup></div>
          </details>
        </section>`;
    host.replaceChildren(root);
    const $ = selector => root.querySelector(selector);
    const all = selector => [...root.querySelectorAll(selector)];
    const alert = $('[role=alert]');
    const results = $('[data-results]');
    let epoch = 0;
    let snapshot;
    let build;
    const act = fn => async (...args) => {
        alert.textContent = '';
        try { await fn(...args); } catch (error) { alert.textContent = error.message; }
    };
    function applyTheme(theme) {
        const mode = ['follow', 'dark', 'light'].includes(theme) ? theme : 'follow';
        root.dataset.theme = mode;
        root.style.colorScheme = mode === 'follow' ? '' : mode;
        document.documentElement.dataset.loresenseTheme = mode;
    }
    function show(i) {
        all('nav button').forEach((b, j) => b.setAttribute('aria-pressed', i === j));
        all('[data-page]').forEach((p, j) => p.hidden = j !== i);
        alert.textContent = '';
    }
    all('nav button').forEach((b, i) => b.onclick = () => show(i));
    $('[data-books]').onclick = () => show(1);
    function openServiceSettings() {
        show(2);
        const section = $('[data-service]');
        section.open = true;
        const config = snapshot?.config || {};
        const tier = Object.hasOwn(serviceLabels, config.mode) ? config.mode : configuredServices(config)[0] || 'decision';
        const field = $('[data-key="' + tier + 'Base"]');
        field.closest('details').open = true;
        field.focus();
    }
    $('[data-mode]').onclick = openServiceSettings;
    const hold = $('[data-hold]');
    function syncHold(enabled, ready) {
        hold.checked = !!enabled;
        $('[data-hold-note]').textContent = !enabled ? '开启后沿用最近一次正式检索，试查不受影响。'
            : (ready ? '持续复用中，关闭后下轮重新检索。' : '下一次正式检索后开始复用。') +
                '已修改或移除的条目会跳过。';
    }
    hold.onchange = act(async () => {
        const enabled = hold.checked;
        hold.disabled = true;
        try { await controller.onHoldReuse(enabled); }
        catch (err) { hold.checked = !enabled; throw err; }
        finally { hold.disabled = false; }
    });
    show(0);

    for (const [key, name] of Object.entries(serviceLabels)) {
        const box = fold(name);
        for (const [suffix, label] of [['Base', '接口地址'], ['Model', '模型'], ['Key', '密钥']]) {
            const field = node('label', label);
            const input = node('input');
            input.type = suffix === 'Key' ? 'password' : 'text';
            input.autocomplete = 'off';
            input.dataset.key = key + suffix;
            field.append(input);
            box.append(field);
        }
        $('[data-api]').append(box);
    }
    for (const input of all('[data-key]')) input.onchange = act(async () => {
        if (!input.reportValidity()) return;
        if (input.type === 'number' && !input.value) {
            input.value = snapshot.config[input.dataset.key];
            return;
        }
        const value = input.type === 'checkbox' ? input.checked :
            input.type === 'number' || input.dataset.key === 'maxHops' ? Number(input.value) : input.value.trim();
        await controller.onUpdateConfig({ [input.dataset.key]: value });
    });
    $('[data-aliases]').onchange = act(e => controller.onUpdateConfig({ aliases: e.target.value.split('\n')
        .map(line => line.split('|').map(s => s.trim()).filter(Boolean)).filter(row => row.length > 1) }));
    const run = $('[data-run]');
    function updateTrial() {
        const { config, books } = snapshot;
        const selected = selectedBooks(books);
        const count = selected.reduce((sum, b) => sum + b.entries.length, 0);
        const [service] = configuredServices(config);
        $('[data-books]').textContent = count ? selected.length + ' 本书 · ' + count + ' 条 ›' : '去书架勾选条目 ›';
        $('[data-mode]').textContent = (serviceLabels[service] || '未配置检索服务') + ' ›';
        $('[data-query]').placeholder = selected.length === 1 && selected[0].bookName === '雾港编年史'
            ? '试试「我摸了摸赤铜怀表。」' : '输入下一句，或留空使用当前对话';
        $('[data-tip]').textContent = !count ? '尚未选择条目，自动检索已跳过' : service
            ? '试查会调用检索服务，可能产生费用' : '请先配置 Decision、重排或语言模型';
        if (!run.disabled) run.textContent = !count ? '选择条目' : service ? '试查' : '配置服务';
    }
    run.onclick = act(async () => {
        if (!snapshot || !selectedBooks(snapshot.books).length) return show(1);
        if (!configuredServices(snapshot.config).length) return openServiceSettings();
        const ticket = ++epoch;
        run.disabled = true;
        run.textContent = '检索中…';
        results.replaceChildren();
        try {
            const res = await controller.onRunSandboxTest($('[data-query]').value);
            if (ticket === epoch) listHits(results, res, act((id, mute) => controller.onToggleMute(id, mute)));
        } catch (error) {
            if (ticket === epoch && error.name !== 'AbortError') throw error;
        } finally {
            run.disabled = false;
            updateTrial();
        }
    });
    $('[data-query]').oninput = () => { epoch++; results.replaceChildren(); };
    $('[data-query]').onkeydown = e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') run.click(); };
    $('[data-build]').onclick = act(async e => {
        if (build) return build.abort();
        build = new AbortController();
        const progress = $('[data-progress]');
        const target = e.currentTarget;
        target.textContent = '取消';
        try {
            const result = await controller.onBuildSkillMeta({ request: build,
                onProgress: p => progress.textContent = p.bookName + ' ' + p.done + '/' + p.total });
            progress.textContent = (result.aborted ? '已停止 · ' : '') + '新增 ' + result.totalBuilt + ' · 已有 ' +
                (result.totalNative + result.totalCached) + ' · 失败 ' + result.totalFailed;
        } finally {
            build = null;
            target.textContent = '生成缺失摘要';
        }
    });
    function upload(label, handle) {
        const input = node('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = act(async () => {
            const file = input.files?.[0];
            if (file) await handle(await file.text(), file.name.replace(/\.json$/i, ''));
            input.value = '';
        });
        return button(label, () => input.click());
    }
    $('[data-backup]').append(button('导出快照', act(() => controller.onExportSnapshot())),
        upload('恢复快照', text => {
            if (confirm('将覆盖同名本地书和对应的聊天记录，恢复的书需要重新勾选条目。继续恢复？')) return controller.onImportSnapshot(text);
        }));
    const shelf = $('[data-shelf]');
    const editor = $('[data-edit]');
    const filter = $('[data-filter]');
    function edit(book, entry) {
        editor.innerHTML = `
        <label>书名<input data-name></label>
        <label>条目标题<input data-title></label>
        <label>主关键词（用竖线隔开）<input data-keys></label>
        <label>正文<textarea data-content rows="6" required></textarea></label>
        <div class="ls-row"><label><input type="checkbox" data-pin> 常驻</label>
        <label><input type="checkbox" data-off> 禁用</label></div>
        <details><summary>触发条件</summary>
          <label>副关键词（用竖线隔开）<input data-secondary></label>
          <label>匹配条件<select data-logic>
            <option value="-1">忽略副关键词</option>
            <option value="0">至少命中一个</option>
            <option value="3">必须全部命中</option>
            <option value="2">命中任意一个就排除</option>
            <option value="1">全部命中才排除</option>
          </select></label>
          <label><input type="checkbox" data-strict> 此条仅通过关键词触发</label>
          <label>插入顺序<input type="number" data-order></label>
        </details>
        <div class="ls-row" data-actions></div>`;
        const name = $('[data-name]');
        name.value = book?.bookName || '';
        name.readOnly = !!book;
        $('[data-title]').value = entry?.title || '';
        $('[data-keys]').value = entry?.keys.join(' | ') || '';
        $('[data-content]').value = entry?.content || '';
        $('[data-secondary]').value = entry?.secondaryKeys.join(' | ') || '';
        $('[data-logic]').value = entry?.selective ? entry.selectiveLogic : -1;
        $('[data-secondary]').oninput = () => {
            if ($('[data-logic]').value === '-1') $('[data-logic]').value = 0;
        };
        $('[data-order]').value = entry?.order ?? 100;
        $('[data-strict]').checked = !!entry?.stPassthrough?.extensions?.loresense?.keywordOnly;
        $('[data-pin]').checked = !!entry?.constant;
        $('[data-off]').checked = !!entry?.disabled;
        const raw = book ? exportWorldbookJson(book) : { entries: {} };
        let uid = entry?.uid ?? 0;
        if (!entry) while (Object.hasOwn(raw.entries, uid)) uid++;
        const actions = $('[data-actions]');
        const close = () => { editor.replaceChildren(); shelf.hidden = filter.hidden = false; };
        const save = async () => {
            await controller.onSaveLocalBook(name.value.trim(), raw, book?.bookId);
            close();
        };
        actions.append(button('取消', close));
        if (entry) actions.append(button('删除条目', act(async () => {
            if (!confirm('删除「' + entry.title + '」？')) return;
            delete raw.entries[uid];
            await save();
        })));
        actions.append(button('保存', act(async () => {
            if (!name.value.trim() || !$('[data-content]').value.trim()) throw new Error('请填写书名和正文');
            const title = $('[data-title]').value.trim();
            const old = raw.entries[uid] || {};
            const keyText = $('[data-keys]').value;
            const keys = keyText === entry?.keys.join(' | ') ? entry.keys : keyText.split('|').map(k => k.trim()).filter(Boolean);
            const comment = entry && title === entry.title ? old.comment :
                [title, ...(old.comment?.match(/<!--\s*ACU_[\s\S]*?-->/gi) || [])].join('\n');
            const secondary = $('[data-secondary]').value;
            const keysecondary = secondary === entry?.secondaryKeys.join(' | ') ? entry.secondaryKeys
                : secondary.split('|').map(k => k.trim()).filter(Boolean);
            const logic = Number($('[data-logic]').value);
            const strict = $('[data-strict]').checked;
            if (strict || old.extensions?.loresense?.keywordOnly) {
                old.extensions = { ...old.extensions, loresense: { ...old.extensions?.loresense, keywordOnly: strict } };
            }
            raw.entries[uid] = { ...old, uid: old.uid ?? uid, comment, key: keys, keysecondary,
                selective: logic >= 0, selectiveLogic: logic < 0 ? old.selectiveLogic ?? 0 : logic,
                order: Number($('[data-order]').value || 100),
                content: $('[data-content]').value, constant: $('[data-pin]').checked,
                disable: $('[data-off]').checked };
            await save();
        }), 'ls-primary'));
        shelf.hidden = filter.hidden = true;
        (book ? $('[data-title]') : name).focus();
    }

    function download(book) {
        const blob = new Blob([JSON.stringify(exportWorldbookJson(book), null, 2)], { type: 'application/json' });
        const a = node('a');
        a.href = URL.createObjectURL(blob);
        a.download = book.bookName + '.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
    $('.ls-tools').append(button('新建', () => edit()), upload('导入 JSON', (t, n) => controller.onImportBookJson(t, n)),
        button('示例书', act(() => controller.onLoadDemoBook())), button('刷新', act(() => controller.onRefresh())));
    function renderShelf() {
        const { books, mutedIds } = snapshot;
        const term = filter.value.trim().toLowerCase();
        const expanded = new Set([...shelf.querySelectorAll('[data-book][open]')].map(el => el.dataset.book));
        shelf.replaceChildren();
        const targets = books.map(book => ({
            book, entries: !term || book.bookName.toLowerCase().includes(term) ? book.entries :
                book.entries.filter(e => [e.title, ...e.keys, ...e.secondaryKeys, e.content].some(s => s.toLowerCase().includes(term))),
        })).filter(t => !term || t.entries.length);
        const updates = [];
        const select = (scope, action) => {
            controller.onSelectEntries(scope, action);
            epoch++;
            results.replaceChildren();
            alert.textContent = '';
            for (const update of updates) update();
            updateTrial();
        };
        function bulkBar(scope, label, toggle = null) {
            const bar = node('div', null, 'ls-bulk');
            const count = node('span');
            const available = scope.reduce((n, { book, entries }) =>
                n + entries.filter(e => !book.blocked.has(e.uid)).length, 0);
            const controls = node('div');
            for (const [action, text] of [['select', '全选'], ['invert', '反选'], ['clear', '清空']]) {
                const control = button(text, () => select(scope, action));
                control.disabled = !available;
                control.dataset.bulk = action;
                controls.append(control);
            }
            bar.append(count, controls);
            const update = () => {
                let n = 0;
                for (const { book, entries } of scope) {
                    for (const entry of entries) if (isSelected(book, entry)) n++;
                }
                count.textContent = label + ' · 已选 ' + n + ' / ' + available;
                if (toggle) {
                    toggle.disabled = !available;
                    toggle.checked = n > 0 && n === available;
                    toggle.indeterminate = n > 0 && n < available;
                }
            };
            updates.push(update);
            update();
            return bar;
        }
        if (targets.length) {
            const allBooksBar = bulkBar(targets, term ? '搜索结果' : '全部可选');
            allBooksBar.firstChild.setAttribute('aria-live', 'polite');
            shelf.append(allBooksBar);
        }
        for (const target of targets) {
            const { book: b, entries: matches } = target;
            const local = b.source === 'local';
            const row = node('div', null, 'ls-book');
            const check = node('input');
            check.type = 'checkbox';
            check.setAttribute('aria-label', b.bookName + (term ? ' 匹配条目全选' : ' 全书可选条目'));
            check.onchange = () => select([target], check.checked ? 'select' : 'clear');
            const details = fold(b.bookName);
            details.dataset.book = b.bookId;
            const meta = node('span', '', 'ls-muted');
            details.firstChild.append(meta);
            const skillCount = b.entries.filter(e => e.skillMeta).length;
            const updateMeta = () => {
                const total = b.entries.filter(e => isSelected(b, e)).length;
                meta.textContent = (local ? '本地' : '酒馆') + ' · 已选 ' + total + ' / 共 ' + b.entries.length + ' 条' +
                    (term ? ' · 匹配 ' + matches.length + ' 条' : skillCount ? ' · ' + skillCount + ' 条有摘要' : '');
            };
            updates.push(updateMeta);
            updateMeta();
            const actions = node('div', null, 'ls-actions');
            if (local) actions.append(button('新增条目', () => edit(b)), button('导出 JSON', () => download(b)),
                button('移除', act(() => {
                    if (confirm('删除本地书「' + b.bookName + '」及其全部条目？')) return controller.onDeleteBook(b.bookId);
                })));
            else actions.append(node('p', '请在酒馆世界书中编辑原书。', 'ls-muted'));
            const bookBar = bulkBar([target], term ? '本书匹配' : '本书可选', check);
            bookBar.hidden = targets.length === 1;
            details.append(actions, bookBar);
            const list = node('div', null, 'ls-entries');
            details.append(list);
            const appendEntries = (start = 0) => {
                for (const entry of matches.slice(start, start + 40)) {
                    const line = node('div', null, 'ls-entry');
                    const blocked = b.blocked.get(entry.uid);
                    const tick = node('input');
                    tick.type = 'checkbox';
                    tick.disabled = !!blocked;
                    tick.dataset.uid = entry.uid;
                    tick.setAttribute('aria-label', b.bookName + ' · ' + entry.title + ' #' + entry.uid);
                    tick.onchange = () => select([{ book: b, entries: [entry] }], tick.checked ? 'select' : 'clear');
                    const update = () => { tick.checked = isSelected(b, entry); };
                    updates.push(update);
                    update();
                    const item = fold(entry.title, 'ls-entry-detail');
                    const note = blocked || (entry.constant ? '常驻注入' :
                        !local && (entry.sticky || entry.cooldown || entry.delay) ? '仅补充' : '');
                    if (note) item.firstChild.append(node('span', note, 'ls-entry-note'));
                    item.ontoggle = () => {
                        if (!item.open || item.childElementCount > 1) return;
                        item.append(node('p', entry.keys.join('、') || '无主关键词', 'ls-muted'),
                            node('div', entry.content, 'ls-body'));
                        if (entry.skillMeta) {
                            const info = fold('检索摘要 · Skill');
                            const meta = entry.skillMeta;
                            for (const [label, value] of [['摘要', meta.description], ['触发', meta.triggerWhen],
                                ['实体', meta.entities], ['线索', meta.implicitTriggers], ['排除', meta.excludeWhen]]) {
                                if (value?.length) info.append(node('p', label + ' · ' + (Array.isArray(value) ? value.join('、') : value)));
                            }
                            item.append(info);
                        }
                        if (local) item.append(button('编辑', () => edit(b, entry)));
                    };
                    line.append(tick, item);
                    list.append(line);
                }
                if (matches.length > start + 40) list.append(button('显示更多', e => {
                    e.target.remove();
                    appendEntries(start + 40);
                }));
            };
            details.ontoggle = () => { if (details.open && !list.childElementCount) appendEntries(); };
            details.open = !!term || expanded.has(b.bookId);
            row.append(check, details);
            shelf.append(row);
        }
        if (!shelf.childElementCount) shelf.append(node('p', term ? '没有找到匹配的条目。' : '从酒馆启用世界书，或导入一份 JSON。'));
        const muted = $('[data-muted]');
        muted.replaceChildren();
        if (mutedIds.length) {
            const box = fold('本局屏蔽 · ' + mutedIds.length);
            for (const id of mutedIds) {
                const title = books.flatMap(b => b.entries).find(e => e.id === id)?.title;
                box.append(button('恢复 · ' + (title || id), act(() => controller.onToggleMute(id, false))));
            }
            muted.append(box);
        }
    }
    filter.oninput = renderShelf;

    return { syncHold, sync(data) {
        syncHold(data.holdReuse, data.hasAnchor);
        snapshot = data;
        applyTheme(data.config.theme);
        epoch++;
        results.replaceChildren();
        const { config, books, canBridge } = data;
        updateTrial();
        $('[data-enabled-label]').textContent = config.enabled ? '已启用' : '已暂停';
        all('[data-precision]').forEach(el => el.hidden = !canBridge);
        for (const input of all('[data-key]')) {
            const value = config[input.dataset.key];
            if (input.type === 'checkbox') input.checked = !!value;
            else if (input !== document.activeElement) input.value = value ?? '';
        }
        $('[data-aliases]').value = normalizeAliases(config.aliases).map(a => a.patterns.join(' | ')).join('\n');
        renderShelf();
        if (!books.length && !editor.childElementCount) show(1);
    } };
}
