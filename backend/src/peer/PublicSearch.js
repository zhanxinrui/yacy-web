// src/peer/PublicSearch.js
// Fallback search across public open web indexes. Used when the local
// YaCy P2P network returns too few results so the user is not staring at
// an empty page.
//
// Each backend is queried in parallel with a tight per-source timeout.
// Returned results are normalised into the same shape that the local
// SearchEngine and the RemoteSearch fan-out use, so the rest of the
// application (merge, rank, UI) doesn't need to know where a hit came from.
//
// Backends enabled today:
//   - HackerNews Algolia   (free, no API key, rate-limited but generous)
//   - StackExchange API    (free, no API key for read)
//   - DuckDuckGo HTML lite (free, scrapes html.duckduckgo.com/html/)
//   - Wikipedia opensearch (free, requires a User-Agent and sometimes
//                            blocked from cloud IPs)
//   - OpenAlex             (academic works, 200 OK with no key)
//   - CrossRef             (DOI metadata, free, no key)
//   - arXiv                (preprint abstracts, free, no key)
//
// All backends go through an in-process LRU cache keyed on (query, limit)
// so popular queries (e.g. "linux", "javascript") don't refetch on every
// keystroke. TTL defaults to 5 minutes; old entries are evicted on insert.
import axios from 'axios';
import https from 'https';
import { LRUCache } from '../util/lruCache.js';

// Allow self-signed certs the same way PeerManager does.
const httpsAgent = new https.Agent({ rejectUnauthorized: false });

// Per-source HTTP timeout. Kept tight because the user is waiting on the
// synchronous /api/search handler; the full waterfall (local + P2P +
// public sources) should complete in well under 2 seconds. Configurable
// via server.switch (`publicsearch.sourcetimeoutMs`).
const SOURCE_TIMEOUT_MS_DEFAULT = 1000;

// Sources that are frequently blocked in cloud / sandbox environments
// (Wikipedia, arXiv, OpenAlex). We still try them, but with a tighter
// timeout so they don't drag the whole request out when they're blocked.
const TRICKY_SOURCES = new Set(['wikipedia', 'openalex', 'arxiv', 'ddg']);
const TRICKY_TIMEOUT_MS = 700;

// The User-Agent we send. Some endpoints (Wikipedia, DDG) refuse or
// throttle the default UA.
const USER_AGENT = 'YaCy-Node/2.0 (+https://yacy.net)';

// ---- LRU cache ----
// Bounded by entry count. We hash (query|limit) so the lookup key is short
// and JSON.stringify isn't needed. Cache is process-local; restart clears it.
const _cache = new LRUCache({ maxEntries: 200, ttlMs: 5 * 60 * 1000 });

/**
 * Normalise a result item into the shape consumed by mergeResults() and
 * the React search UI. The `source` and `peer` fields tag the hit so the
 * UI can show where it came from.
 */
function _item({ title, url, snippet, score = 1.0, host, source, peer, language = null }) {
    return {
        urlHash: null,
        title: title || url || '(no title)',
        url: url || '',
        host: host || (url ? (() => { try { return new URL(url).host; } catch { return ''; } })() : ''),
        snippet: snippet || '',
        description: snippet || null,
        language,
        score,
        source,         // 'hn' | 'stackexchange' | 'ddg' | 'wikipedia' | 'openalex' | 'crossref' | 'arxiv'
        peer,           // display name for the source
        peerAddress: '',
        favicon: url ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host || '')}` : null
    };
}

// ---------------- HackerNews Algolia ----------------
// API docs: https://hn.algolia.com/api
async function _searchHN(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'https://hn.algolia.com/api/v1/search';
    const t0 = Date.now();
    const resp = await axios.get(url, {
        timeout: timeoutMs,
        httpsAgent,
        params: { query, hitsPerPage: limit, tags: 'story' },
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
    });
    if (resp.status !== 200 || !resp.data) return { items: [], durationMs: Date.now() - t0 };
    const hits = resp.data.hits || [];
    const items = hits.map((h, i) => _item({
        title: h.title || h.story_title || '',
        url: h.url || h.story_url || `https://news.ycombinator.com/item?id=${h.objectID}`,
        snippet: [
            h._tags?.includes('story') ? `${h.points || 0} points · ${h.num_comments || 0} comments` : '',
            h.author ? `by ${h.author}` : '',
            h.created_at ? new Date(h.created_at).toISOString().slice(0, 10) : ''
        ].filter(Boolean).join(' · '),
        score: (h.points || 1) / 100 + (1 - i * 0.05),
        host: 'news.ycombinator.com',
        source: 'hn',
        peer: 'HackerNews'
    })).filter(it => it.url);
    return { items, durationMs: Date.now() - t0 };
}

// ---------------- StackExchange ----------------
// Free read API at api.stackexchange.com. Requires a `site` and accepts
// `intitle` to search within titles.
async function _searchStackExchange(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'https://api.stackexchange.com/2.3/search/advanced';
    const t0 = Date.now();
    const resp = await axios.get(url, {
        timeout: timeoutMs,
        httpsAgent,
        params: {
            order: 'desc',
            sort: 'relevance',
            intitle: query,
            site: 'stackoverflow',
            pagesize: Math.min(limit, 30)
        },
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
    });
    if (resp.status !== 200 || !resp.data) return { items: [], durationMs: Date.now() - t0 };
    const hits = resp.data.items || [];
    const items = hits.map((it, i) => _item({
        title: it.title || '',
        url: it.link || '',
        snippet: [
            it.is_answered ? '✓ answered' : '',
            `${it.score || 0} score`,
            `${it.answer_count || 0} answers`,
            it.tags ? it.tags.slice(0, 3).map(t => `\`${t}\``).join(' ') : ''
        ].filter(Boolean).join(' · '),
        score: (it.score || 0) / 50 + (1 - i * 0.05),
        host: 'stackoverflow.com',
        source: 'stackexchange',
        peer: 'StackExchange'
    })).filter(it => it.url);
    return { items, durationMs: Date.now() - t0 };
}

// ---------------- DuckDuckGo HTML lite ----------------
// html.duckduckgo.com serves a small HTML result page; we parse it
// without a full DOM by using regex. This works without an API key.
async function _searchDDG(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'https://html.duckduckgo.com/html/';
    const t0 = Date.now();
    const resp = await axios.post(url, {
        q: query,
        kl: 'us-en'
    }, {
        timeout: timeoutMs,
        httpsAgent,
        validateStatus: () => true,
        headers: {
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        maxRedirects: 3
    });
    if (resp.status !== 200 || !resp.data) return { items: [], durationMs: Date.now() - t0 };
    const html = String(resp.data);
    const results = [];
    const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(html)) !== null && results.length < limit) {
        const rawUrl = m[1];
        let resolved = rawUrl;
        try {
            const u = new URL(rawUrl, 'https://duckduckgo.com');
            const uddg = u.searchParams.get('uddg');
            if (uddg) resolved = uddg;
        } catch (_) { /* leave raw */ }
        const title = m[2].replace(/<[^>]+>/g, '').trim();
        const snippet = m[3].replace(/<[^>]+>/g, '').trim();
        if (!title && !snippet) continue;
        results.push(_item({
            title,
            url: resolved,
            snippet,
            score: 1.0 - results.length * 0.05,
            source: 'ddg',
            peer: 'DuckDuckGo'
        }));
    }
    return { items: results, durationMs: Date.now() - t0 };
}

// ---------------- Wikipedia opensearch ----------------
async function _searchWikipedia(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'https://en.wikipedia.org/w/api.php';
    const t0 = Date.now();
    const resp = await axios.get(url, {
        timeout: timeoutMs,
        httpsAgent,
        params: {
            action: 'opensearch',
            search: query,
            limit,
            namespace: 0,
            format: 'json',
            origin: '*'
        },
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
    });
    if (resp.status !== 200 || !Array.isArray(resp.data)) return { items: [], durationMs: Date.now() - t0 };
    const [, titles, descs, urls] = resp.data;
    if (!Array.isArray(titles)) return { items: [], durationMs: Date.now() - t0 };
    const items = titles.map((t, i) => _item({
        title: t,
        url: urls[i] || '',
        snippet: descs[i] || '',
        score: 1.0 - i * 0.05,
        host: 'en.wikipedia.org',
        source: 'wikipedia',
        peer: 'Wikipedia'
    })).filter(it => it.url);
    return { items, durationMs: Date.now() - t0 };
}

// ---------------- OpenAlex ----------------
// OpenAlex is a free, open catalogue of 200M+ academic papers. No key
// required. We use the works endpoint and reconstruct the abstract URL
// from the work's DOI (preferred) or the OpenAlex landing page.
async function _searchOpenAlex(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'https://api.openalex.org/works';
    const t0 = Date.now();
    const resp = await axios.get(url, {
        timeout: timeoutMs,
        httpsAgent,
        params: {
            search: query,
            per_page: Math.min(limit, 25),
            'sort': 'relevance_score:desc',
            'select': 'id,title,doi,authorships,publication_year,cited_by_count,primary_location'
        },
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' }
    });
    if (resp.status !== 200 || !resp.data || !Array.isArray(resp.data.results)) {
        return { items: [], durationMs: Date.now() - t0 };
    }
    const items = resp.data.results.map((w, i) => {
        // OpenAlex URL looks like https://api.openalex.org/works/W...
        // Replace /api/ with the landing page so the user gets the human
        // readable abstract page.
        const landing = (w.id || '').replace('api.openalex.org', 'openalex.org');
        const authors = (w.authorships || []).slice(0, 3)
            .map(a => a?.author?.display_name).filter(Boolean).join(', ');
        const venue = w.primary_location?.source?.display_name || '';
        return _item({
            title: w.title || '(untitled)',
            url: landing,
            snippet: [
                authors ? `by ${authors}` : '',
                w.publication_year ? String(w.publication_year) : '',
                `${w.cited_by_count || 0} citations`,
                venue ? `· ${venue}` : ''
            ].filter(Boolean).join(' · '),
            score: (w.cited_by_count || 1) / 100 + (1 - i * 0.05),
            host: 'openalex.org',
            source: 'openalex',
            peer: 'OpenAlex'
        });
    }).filter(it => it.url);
    return { items, durationMs: Date.now() - t0 };
}

// ---------------- CrossRef ----------------
// CrossRef is the canonical DOI registry. Free, no key, returns bib
// metadata. We map the result to a doi.org landing page.
async function _searchCrossRef(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'https://api.crossref.org/works';
    const t0 = Date.now();
    const resp = await axios.get(url, {
        timeout: timeoutMs,
        httpsAgent,
        params: {
            query,
            rows: Math.min(limit, 20),
            sort: 'relevance',
            select: 'DOI,title,author,published-print,published-online,is-referenced-by-count,container-title'
        },
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' }
    });
    if (resp.status !== 200 || !resp.data || !resp.data.message) {
        return { items: [], durationMs: Date.now() - t0 };
    }
    const hits = resp.data.message.items || [];
    const items = hits.map((w, i) => {
        const doi = w.DOI || '';
        if (!doi) return null;
        const title = Array.isArray(w.title) ? (w.title[0] || '') : (w.title || '');
        const authors = (w.author || []).slice(0, 3)
            .map(a => a?.family || a?.name).filter(Boolean).join(', ');
        const venue = Array.isArray(w['container-title']) ? (w['container-title'][0] || '') : '';
        const year = (w['published-print'] || w['published-online'] || {})['date-parts']?.[0]?.[0];
        return _item({
            title,
            url: `https://doi.org/${doi}`,
            snippet: [
                authors ? `by ${authors}` : '',
                year ? String(year) : '',
                `${w['is-referenced-by-count'] || 0} citations`,
                venue ? `· ${venue}` : ''
            ].filter(Boolean).join(' · '),
            score: (w['is-referenced-by-count'] || 1) / 100 + (1 - i * 0.05),
            host: 'doi.org',
            source: 'crossref',
            peer: 'CrossRef'
        });
    }).filter(Boolean);
    return { items, durationMs: Date.now() - t0 };
}

// ---------------- arXiv ----------------
// arXiv exposes its API as Atom XML. We parse the <entry> blocks with
// regex so we don't pull in an XML dependency.
async function _searchArxiv(query, { limit = 10, timeoutMs = SOURCE_TIMEOUT_MS_DEFAULT } = {}) {
    const url = 'http://export.arxiv.org/api/query';
    const t0 = Date.now();
    const resp = await axios.get(url, {
        timeout: timeoutMs,
        httpsAgent,
        params: {
            search_query: `all:${encodeURIComponent(query)}`,
            start: 0,
            max_results: Math.min(limit, 15)
        },
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT }
    });
    if (resp.status !== 200 || !resp.data) return { items: [], durationMs: Date.now() - t0 };
    const xml = String(resp.data);
    const items = [];
    const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
    let m;
    while ((m = entryRe.exec(xml)) !== null && items.length < limit) {
        const body = m[1];
        const title = (body.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
        const id = (body.match(/<id>([\s\S]*?)<\/id>/) || [])[1] || '';
        const summary = (body.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1] || '';
        const published = (body.match(/<published>([\s\S]*?)<\/published>/) || [])[1] || '';
        const authorMatches = body.match(/<author>\s*<name>([\s\S]*?)<\/name>\s*<\/author>/g) || [];
        const authors = authorMatches.slice(0, 3)
            .map(a => (a.match(/<name>([\s\S]*?)<\/name>/) || [])[1])
            .filter(Boolean)
            .join(', ');
        if (!id) continue;
        items.push(_item({
            title: title.replace(/\s+/g, ' ').trim(),
            url: id.trim(),
            snippet: [
                authors ? `by ${authors}` : '',
                published ? published.slice(0, 10) : ''
            ].filter(Boolean).join(' · '),
            score: 1.0 - items.length * 0.05,
            host: 'arxiv.org',
            source: 'arxiv',
            peer: 'arXiv'
        }));
    }
    return { items, durationMs: Date.now() - t0 };
}

// Map source name → handler. Each entry must return { items, durationMs }.
// Failures (timeout, HTTP error, parse error) are swallowed by the caller
// (Promise.allSettled) so a single broken source does not take down the rest.
const SOURCES = {
    hn: _searchHN,
    stackexchange: _searchStackExchange,
    ddg: _searchDDG,
    wikipedia: _searchWikipedia,
    openalex: _searchOpenAlex,
    crossref: _searchCrossRef,
    arxiv: _searchArxiv
};

/**
 * Fan out a query across all enabled public sources. Each source is
 * queried in parallel with a tight budget so the user isn't waiting on
 * a flaky upstream.
 *
 * Results from all enabled sources are stored in the LRU cache keyed on
 * (query, limit) — repeated requests within the TTL window skip the
 * upstream network calls entirely.
 *
 * @returns {{
 *   items: object[], sources: object[],
 *   totalRemote: number, peerCount: number, okCount: number,
 *   durationMs: number, disabled: boolean, query: string, limit: number,
 *   cacheHit: boolean
 * }}
 */
export async function publicSearch(query, { limit = 10, sources = null, bypassCache = false } = {}) {
    const t0 = Date.now();
    if (!query || !query.trim()) {
        return {
            items: [], sources: [], totalRemote: 0, peerCount: 0, okCount: 0,
            durationMs: 0, disabled: true, query, limit, cacheHit: false
        };
    }
    // Cache hit path. Skip if caller is forcing a refresh.
    if (!bypassCache) {
        const hit = _cache.get([query, limit]);
        if (hit) {
            return {
                ...hit,
                durationMs: Date.now() - t0,
                cacheHit: true
            };
        }
    }
    // No upstream calls when everything is disabled.
    const enabled = sources || Object.keys(SOURCES);
    if (!enabled.length) {
        return {
            items: [], sources: [], totalRemote: 0, peerCount: 0, okCount: 0,
            durationMs: 0, disabled: true, query, limit, cacheHit: false
        };
    }
    const entries = Object.entries(SOURCES).filter(([k]) => enabled.includes(k));
    // Hard cap on the whole fan-out. Even if every source is misbehaving
    // we return after this many ms. Configurable via
    // `publicsearch.maxbudgetMs` in server.switch.
    const maxBudgetMs = (typeof process !== 'undefined' && process.env)
        ? Number(process.env.PUBLICSEARCH_MAX_BUDGET_MS) || 1500
        : 1500;
    let settled;
    try {
        settled = await Promise.race([
            Promise.allSettled(entries.map(async ([name, fn]) => {
                const timeoutMs = TRICKY_SOURCES.has(name) ? TRICKY_TIMEOUT_MS : SOURCE_TIMEOUT_MS_DEFAULT;
                return { name, ...(await fn(query, { limit, timeoutMs })) };
            })),
            new Promise(resolve => setTimeout(() => resolve([]), maxBudgetMs))
        ]);
        // If the budget timer wins, the Promise.race returns an empty
        // array. Treat that as a hard timeout — fill the slots with
        // synthesised error entries so the UI still shows what happened.
        if (Array.isArray(settled) && settled.length === 0) {
            settled = entries.map(([name]) => ({
                status: 'rejected',
                reason: { message: `budget ${maxBudgetMs}ms exceeded` }
            }));
        }
    } catch (e) {
        settled = entries.map(() => ({ status: 'rejected', reason: e }));
    }
    const sourcesOut = [];
    let allItems = [];
    let okCount = 0;
    for (let i = 0; i < settled.length; i++) {
        const r = settled[i];
        const name = entries[i]?.[0] || 'unknown';
        if (r.status === 'fulfilled') {
            const { items, durationMs } = r.value;
            sourcesOut.push({ name, ok: true, items: items.length, durationMs });
            okCount++;
            allItems = allItems.concat(items);
        } else {
            const msg = String(r.reason?.message || r.reason || 'unknown');
            sourcesOut.push({
                name,
                ok: false,
                items: 0,
                durationMs: Date.now() - t0,
                error: msg.length > 160 ? msg.slice(0, 160) + '…' : msg
            });
        }
    }
    // Sort by score desc so the merge step keeps good hits on top.
    allItems.sort((a, b) => (b.score || 0) - (a.score || 0));
    const result = {
        items: allItems,
        sources: sourcesOut,
        totalRemote: allItems.length,
        peerCount: entries.length,
        okCount,
        durationMs: Date.now() - t0,
        disabled: false,
        query,
        limit
    };
    // Cache successful responses only. An empty result is also worth
    // caching briefly to avoid hammering a flaky upstream.
    _cache.set([query, limit], {
        items: result.items,
        sources: result.sources,
        totalRemote: result.totalRemote,
        peerCount: result.peerCount,
        okCount: result.okCount,
        disabled: result.disabled,
        query: result.query,
        limit: result.limit
    });
    return { ...result, cacheHit: false };
}

export const PUBLIC_SOURCES = Object.keys(SOURCES);

/** Public accessor for the in-process cache so callers can show the user
 *  a "from cache" indicator. */
export function publicSearchCacheStats() {
    return _cache.stats();
}

/** Drop all cached entries (admin / debugging). */
export function clearPublicSearchCache() {
    _cache.clear();
}