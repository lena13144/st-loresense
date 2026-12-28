/**
 * Standalone HTTP / CORS-proxy / Rerank helpers for st-loresense
 * (mirrors LoreCodex shared helpers without external cross-package imports).
 */

const stCorsProxyOrigins = new Set();
let cachedStProxyCsrf = '';

export function clearStCorsProxyCache() {
    stCorsProxyOrigins.clear();
    cachedStProxyCsrf = '';
}

function isStBrowser() {
    if (typeof window === 'undefined' || typeof location === 'undefined') return false;
    if (!/^https?:$/i.test(location.protocol || '')) return false;
    let hasSt = Boolean(globalThis?.SillyTavern);
    if (!hasSt) {
        try {
            hasSt = Boolean(window.parent && window.parent !== window && window.parent.SillyTavern);
        } catch (_) {}
    }
    return hasSt;
}

function getStCrossOriginProxyOrigin(url) {
    if (!isStBrowser()) return '';
    try {
        const parsed = new URL(String(url || ''));
        if (!/^https?:$/i.test(parsed.protocol)) return '';
        if (parsed.origin === location.origin) return '';
        return parsed.origin;
    } catch (_) {
        return '';
    }
}

function isCorsLikeFetchError(err) {
    if (!err) return false;
    if (err.name === 'TypeError') return true;
    return /failed to fetch|networkerror|load failed|cors/i.test(String(err.message || ''));
}

async function getStProxyCsrfToken(runnerFetch, forceRefresh = false, signal = undefined) {
    if (!forceRefresh) {
        try {
            const h = globalThis?.SillyTavern?.getContext?.()?.getRequestHeaders?.();
            const t = h?.['X-CSRF-Token'] || h?.['x-csrf-token'];
            if (t) return String(t);
        } catch (_) {}
        try {
            if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
                const h = window.parent.SillyTavern?.getContext?.()?.getRequestHeaders?.();
                const t = h?.['X-CSRF-Token'] || h?.['x-csrf-token'];
                if (t) return String(t);
            }
        } catch (_) {}
        if (cachedStProxyCsrf) return cachedStProxyCsrf;
    }
    try {
        const r = await runnerFetch('/csrf-token', { cache: 'no-store', ...(signal ? { signal } : {}) });
        if (r?.ok) {
            const j = await r.json().catch(() => null);
            if (j && typeof j.token === 'string' && j.token) {
                cachedStProxyCsrf = j.token;
                return cachedStProxyCsrf;
            }
        }
    } catch (err) {
        if (signal?.aborted) throw err;
    }
    return '';
}

async function fetchViaStCorsProxy(runnerFetch, url, init) {
    const proxyUrl = `/proxy/${encodeURIComponent(url)}`;
    const send = async (forceRefreshCsrf) => {
        const csrf = await getStProxyCsrfToken(runnerFetch, forceRefreshCsrf, init?.signal);
        const headers = { ...(init?.headers || {}) };
        if (csrf && !headers['X-CSRF-Token'] && !headers['x-csrf-token']) {
            headers['X-CSRF-Token'] = csrf;
        }
        return runnerFetch(proxyUrl, { ...init, headers });
    };
    let res = await send(false);
    if (res.status === 403) {
        const txt = await res.clone().text().catch(() => '');
        if (/csrf/i.test(txt)) res = await send(true);
    }
    if (res.status === 404 || res.status === 403) {
        const txt = await res.clone().text().catch(() => '');
        if (res.status === 404 || /cors\s*proxy is disabled|enableCorsProxy/i.test(txt)) {
            const err = new Error('酒馆未开启跨域代理，请在 config.yaml 设置 enableCorsProxy: true 并重启酒馆');
            err.isCorsProxyDisabled = true;
            throw err;
        }
    }
    return res;
}

export async function fetchWithStCorsProxyFallback(runnerFetch, url, init, mode = 'auto') {
    const crossOrigin = getStCrossOriginProxyOrigin(url);
    if (!crossOrigin) return runnerFetch(url, init);
    if (mode === 'direct') return runnerFetch(url, init);
    if (mode === 'proxy' || stCorsProxyOrigins.has(crossOrigin)) {
        return fetchViaStCorsProxy(runnerFetch, url, init);
    }
    try {
        return await runnerFetch(url, init);
    } catch (err) {
        if (init?.signal?.aborted || !isCorsLikeFetchError(err)) throw err;
        const proxyRes = await fetchViaStCorsProxy(runnerFetch, url, init);
        if (proxyRes.ok) stCorsProxyOrigins.add(crossOrigin);
        return proxyRes;
    }
}

// A throughput quota cannot be fixed by splitting the same payload into more requests.
const RATE_WINDOW_RE = /\b(?:tokens?|requests?)\s*(?:per|\/)\s*(?:min(?:ute)?|sec(?:ond)?|hour|day|[ms])\b|\b(?:tpm|rpm|rpd)\b/i;
const QUOTA_EXHAUSTED_RE = /insufficient[_\s-]*quota|billing|credit(?:s)?\s*(?:exhausted|depleted|limit)|quota\s*(?:exceeded|exhausted|depleted)/i;

const PAYLOAD_LIMIT_RE = new RegExp(
    [
        'payload\\s*too\\s*large',
        'request\\s*(?:entity\\s*)?too\\s*large',
        'content\\s*too\\s*large',
        'body\\s*(?:is\\s*)?too\\s*(?:large|big)',
        'too\\s*many\\s*(?:questions|items|documents|entries|tokens?)',
        'at\\s*most\\s*\\d+\\s*(?:questions|items|documents|entries|tokens?)',
        'max(?:imum)?\\s*(?:number\\s*of\\s*)?(?:\\d+\\s*)?(?:questions|items|documents|entries|batch\\s*size)(?:\\s*(?:exceed(?:ed)?|reached|limit|allowed|is\\b))?',
        '(?:questions|items|documents|entries)\\s*(?:limit|count)\\s*(?:exceed(?:ed)?|reached)',
        'input\\s*tokens?\\s*(?:limit|exceed(?:ed)?|too\\s*large)',
        'token\\s*limit\\s*(?:exceed(?:ed)?|reached)',
        'context[_\\s-]*(?:length|window|size)?\\s*(?:exceed(?:ed)?|overflow|limit|too\\s*long)',
        'max(?:imum)?[_\\s-]*(?:context|token|input|content|prompt|request|body|payload)[_\\s-]*(?:length|size|tokens?|limit)?\\s*(?:exceed(?:ed)?|reached|is\\b)',
        'input\\s*(?:is\\s*)?too\\s*long',
        'prompt\\s*(?:is\\s*)?too\\s*long',
    ].join('|'),
    'i'
);

export function isPayloadLimitMessage(text) {
    const msg = String(text || '');
    if (!msg) return false;
    if (RATE_WINDOW_RE.test(msg) || QUOTA_EXHAUSTED_RE.test(msg)) return false;
    return PAYLOAD_LIMIT_RE.test(msg);
}

export function isSplittableLimitError(err) {
    const st = Number(err?.status || 0);
    const msg = String(err?.message || '');
    if (st === 413) return true;
    if (st === 500 || st === 400 || st === 422) return isPayloadLimitMessage(msg);
    if (st === 429) return err?.isTokenLimit ?? isPayloadLimitMessage(msg);
    return false;
}

export function retrievalFailureReason(err) {
    if (err?.isCorsProxyDisabled) return '酒馆未开启跨域代理 (enableCorsProxy)';
    const detail = [err?.status, err?.cause?.name, err?.name, err?.message].join(' ');
    if (/429/.test(detail)) return '限流 (429)';
    if (/timeout|timedout|abort|超时/i.test(detail)) return '超时';
    if (/fetch|network|ECONN/i.test(detail)) return '网络异常';
    const status = detail.match(/\b[45]\d\d\b/)?.[0];
    return status ? '请求失败 (' + status + ')' : '请求失败';
}

function resolveRerankEndpoint(rawBase) {
    const clean = String(rawBase || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(?:chat\/completions|models)$/i, '')
        .replace(/\/+$/, '');
    if (!clean) return '';
    return /\/rerank$/i.test(clean) ? clean : `${clean}/rerank`;
}

function safeJsonStringify(value) {
    return JSON.stringify(value, (_k, v) => {
        if (typeof v !== 'string') return v;
        if (typeof v.toWellFormed === 'function') return v.toWellFormed();
        return v.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
    });
}

function resolveOptionalCap(val, fallback) {
    if (val === 0 || val === '0') return Infinity;
    if (val === '' || val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export async function requestSceneRerank(query, documents, rerankCfg = {}, { signal = null, timeoutMs = 0, fetchImpl = fetch } = {}) {
    const q = String(query || '').trim();
    const docCap = resolveOptionalCap(rerankCfg?.retrievalLimits?.rerankDocMaxChars ?? rerankCfg?.rerankDocMaxChars, 2000);
    const docs = Array.isArray(documents)
        ? documents.map((d) => {
            const s = String(d ?? '').trim();
            return Number.isFinite(docCap) ? s.slice(0, docCap) : s;
        })
        : [];
    if (!q || !docs.length) return [];
    const rawRerankBase = String(rerankCfg.rerankBase || '').trim();
    const rawChatBase = String(rerankCfg.chatBase || rerankCfg.llmBase || '').trim();
    const endpoint = resolveRerankEndpoint(rawRerankBase || rawChatBase);
    const apiKey = String(rerankCfg.rerankKey || (!rawRerankBase ? (rerankCfg.chatKey || rerankCfg.llmKey || '') : '')).trim();
    const model = String(rerankCfg.rerankModel || '').trim();
    if (!endpoint || !apiKey || !model) {
        throw new Error('请先配置 Rerank 模型（rerankModel）及 API Base / Key');
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) throw new Error('检索请求已中止');
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const effTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : 0;
    const timer = effTimeoutMs > 0 ? setTimeout(() => controller.abort(), effTimeoutMs) : null;
    try {
        const res = await fetchWithStCorsProxyFallback(fetchImpl, endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: safeJsonStringify({ model, query: q, documents: docs, return_documents: false }),
            signal: controller.signal,
        });
        const rawText = await res.text();
        if (!res.ok) {
            const err = new Error(`Rerank API ${res.status}: ${rawText.slice(0, 180)}`);
            err.status = res.status;
            throw err;
        }
        const payload = JSON.parse(rawText);
        const rawList = Array.isArray(payload?.results)
            ? payload.results
            : Array.isArray(payload?.data?.results)
                ? payload.data.results
                : Array.isArray(payload?.data)
                    ? payload.data
                    : [];
        const out = [];
        for (let i = 0; i < rawList.length; i++) {
            const it = rawList[i];
            if (!it || typeof it !== 'object') continue;
            const idx = Number.isFinite(Number(it.index ?? it.document_index ?? it.documentIndex))
                ? Math.floor(Number(it.index ?? it.document_index ?? it.documentIndex))
                : i;
            const score = Number(it.relevance_score ?? it.relevanceScore ?? it.score ?? it.rerank_score);
            if (idx >= 0 && idx < docs.length && Number.isFinite(score)) {
                out.push({ index: idx, relevanceScore: score });
            }
        }
        return out;
    } finally {
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
    }
}
