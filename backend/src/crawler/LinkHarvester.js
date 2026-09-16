// src/crawler/LinkHarvester.js
// LANscape-style deep link collector. Given a base URL, harvests every
// clickable URL we can find from:
//   1) The homepage itself — <a>, <link>, <iframe>, <area>, <script>,
//      <img>, plus inline JS that hints at API endpoints.
//   2) /sitemap.xml and /sitemap_index.xml (recursively, one level).
//   3) /robots.txt Sitemap: directives → those sitemaps too.
//   4) RSS / Atom <link rel="alternate" type="application/rss+xml">.
//
// Each entry is annotated with the source so the user can see
// "this came from the homepage <a>" vs "this came from the sitemap".
import pLimit from 'p-limit';
import { parseHTML } from '../utils/HTMLToolkit.js';
import { probeUrl } from './ServiceProbe.js';

const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_MAX_URLS = 500;
const DEFAULT_CONCURRENCY = 8;

// Tags we surface from the homepage. <link href> is interesting because
// it surfaces stylesheet/icon/rss references; the others are the
// obvious "clickable things" + assets the crawler might want to follow.
const HOMEPAGE_SELECTOR = 'a[href], link[href], iframe[src], area[href], script[src], img[src]';
// Some sites only list their RSS endpoint in <link rel="alternate">.
// Already covered above; we just classify it differently.
const RSS_SELECTOR = 'link[rel="alternate"][type*="rss"], link[rel="alternate"][type*="atom"]';

function _safeUrl(href, base) {
    if (!href) return null;
    const h = String(href).trim();
    if (!h) return null;
    if (h.startsWith('#')) return null;
    if (h.startsWith('javascript:')) return null;
    if (h.startsWith('mailto:')) return null;
    if (h.startsWith('tel:')) return null;
    try { return new URL(h, base).toString(); } catch (_) { return null; }
}

function _extractHomepageLinks(html, baseUrl) {
    const out = [];
    if (!html) return out;
    let $;
    try { $ = parseHTML(html, baseUrl); } catch (_) { return out; }
    $(HOMEPAGE_SELECTOR).each((_, el) => {
        const tag = (el.tagName || '').toLowerCase();
        const attr = (tag === 'a' || tag === 'link' || tag === 'area') ? 'href' : 'src';
        const href = $(el).attr(attr);
        const url = _safeUrl(href, baseUrl);
        if (!url) return;
        out.push({ url, source: 'homepage', type: tag });
    });
    // Extract RSS / Atom feed URLs separately so the UI can flag them.
    $(RSS_SELECTOR).each((_, el) => {
        const href = $(el).attr('href');
        const url = _safeUrl(href, baseUrl);
        if (!url) return;
        out.push({ url, source: 'homepage', type: 'feed' });
    });
    return out;
}

/**
 * Recurse one sitemap level. A sitemap index can point at nested
 * sitemaps; we follow exactly one level so a hostile / gigantic sitemap
 * doesn't pin the scan for minutes.
 */
async function _harvestSitemap(sitemapUrl, seen, limit, timeoutMs, depth = 0) {
    const out = [];
    if (seen.has(sitemapUrl) || depth > 1) return out;
    seen.add(sitemapUrl);
    const r = await probeUrl(sitemapUrl, { timeoutMs, includeBody: true });
    if (!r || r.error || !r.status || !r.body) return out;
    // probeUrl reuses ServiceProbe which only reads up to 64 KB. For a
    // typical sitemap that's enough; giant sitemaps get truncated and
    // we still capture the head of <loc> entries.
    const body = Buffer.from(r.body || '').toString('utf8');
    const isIndex = /<sitemapindex[\s>]/i.test(body);
    const locs = body.match(/<loc>([^<]+)<\/loc>/gi) || [];
    for (const m of locs) {
        const u = m.replace(/<\/?loc>/gi, '').trim();
        if (!u) continue;
        if (isIndex) {
            // Recurse into nested sitemaps.
            const sub = await _harvestSitemap(u, seen, limit, timeoutMs, depth + 1);
            out.push(...sub);
        } else {
            out.push({ url: u, source: 'sitemap', type: 'url' });
        }
        if (out.length >= limit) break;
    }
    return out;
}

/**
 * Read robots.txt and pick out `Sitemap:` directives. Anything that's
 * not a directive is ignored — robots.txt's main job (allow/deny) is
 * handled by HTTPLoader when we eventually crawl.
 */
async function _harvestRobotsSitemaps(baseUrl, timeoutMs) {
    const out = [];
    try {
        const robotsUrl = new URL('/robots.txt', baseUrl).toString();
        const r = await probeUrl(robotsUrl, { timeoutMs, includeBody: true });
        if (!r || r.error || !r.status || !r.body) return out;
        const text = Buffer.from(r.body || '').toString('utf8');
        for (const line of text.split('\n')) {
            const m = line.match(/^\s*sitemap\s*:\s*(.+?)\s*$/i);
            if (m && m[1]) out.push({ url: m[1].trim(), source: 'robots', type: 'sitemap' });
        }
    } catch (_) { /* ignore */ }
    return out;
}

/**
 * Pull <link rel="alternate" type="application/rss+xml|atom+xml"> and
 * <guid> entries out of a feed. We keep it simple — feed XML is parsed
 * with cheerio rather than a dedicated RSS library to avoid another
 * dependency.
 */
async function _harvestFeedLinks(feedUrl, seen, timeoutMs) {
    const out = [];
    if (seen.has(feedUrl)) return out;
    seen.add(feedUrl);
    const r = await probeUrl(feedUrl, { timeoutMs, includeBody: true });
    if (!r || r.error || !r.status || !r.body) return out;
    const body = Buffer.from(r.body || '').toString('utf8');
    let $;
    try { $ = parseHTML(body, feedUrl); } catch (_) { return out; }
    // RSS: <link>...</link> inside <item>; Atom: <link href="..."/>
    $('item link, item guid, entry link[href], entry id').each((_, el) => {
        const href = $(el).attr('href') || $(el).text();
        const url = _safeUrl(href, feedUrl);
        if (url) out.push({ url, source: 'feed', type: 'url' });
    });
    return out;
}

/**
 * Top-level entrypoint. Pulls links from the homepage + every sitemap
 * (recursively one level) + every RSS / Atom feed the homepage
 * advertises. Capped at `maxUrls` for the whole response.
 *
 * Returns:
 *   {
 *     baseUrl, entries: [{ url, source, type }],
 *     homepageFound, sitemapsFound, feedsFound, durationMs
 *   }
 */
export async function harvestLinks(baseUrl, opts = {}) {
    const {
        sources = null,            // restrict: 'homepage', 'sitemap', 'feed', 'robots'
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxUrls = DEFAULT_MAX_URLS,
        concurrency = DEFAULT_CONCURRENCY
    } = opts;
    const enabled = sources ? new Set(sources) : null;
    const startedAt = Date.now();
    let parsed;
    try { parsed = new URL(baseUrl); } catch (_) {
        return { baseUrl, entries: [], homepageFound: 0, sitemapsFound: 0, feedsFound: 0, durationMs: 0, error: 'invalid_url' };
    }
    const entries = new Map();   // url → entry (dedupe)
    const seen = new Set();
    const limit = pLimit(Math.max(1, Math.min(32, concurrency)));
    // Homepage fetch (always)
    let homepageHtml = null;
    if (!enabled || enabled.has('homepage')) {
        const r = await probeUrl(baseUrl, { timeoutMs, includeBody: true });
        if (r && !r.error && r.status && r.body) {
            homepageHtml = Buffer.from(r.body).toString('utf8');
            for (const e of _extractHomepageLinks(homepageHtml, baseUrl)) {
                entries.set(e.url, e);
            }
        }
    }
    // Sitemap variants. Try in order; stop after the first that returns
    // 200 with content.
    const sitemapCandidates = [
        new URL('/sitemap.xml', baseUrl).toString(),
        new URL('/sitemap_index.xml', baseUrl).toString(),
        new URL('/sitemap-index.xml', baseUrl).toString()
    ];
    let sitemapsFound = 0;
    if (!enabled || enabled.has('sitemap') || enabled.has('robots')) {
        const tasks = [];
        for (const s of sitemapCandidates) tasks.push(limit(() => _harvestSitemap(s, seen, maxUrls, timeoutMs, 0)));
        if (!enabled || enabled.has('robots')) {
            tasks.push(limit(async () => _harvestRobotsSitemaps(baseUrl, timeoutMs)));
        }
        const all = await Promise.all(tasks);
        for (const group of all) {
            for (const e of group) {
                entries.set(e.url, e);
                if (e.source === 'sitemap' || e.source === 'robots') sitemapsFound++;
            }
        }
    }
    // Feeds advertised by the homepage.
    let feedsFound = 0;
    if ((!enabled || enabled.has('feed')) && homepageHtml) {
        try {
            const $ = parseHTML(homepageHtml, baseUrl);
            const feedUrls = [];
            $(RSS_SELECTOR).each((_, el) => {
                const u = _safeUrl($(el).attr('href'), baseUrl);
                if (u) feedUrls.push(u);
            });
            const feedResults = await Promise.all(feedUrls.map((u) => limit(() => _harvestFeedLinks(u, seen, timeoutMs))));
            for (const group of feedResults) {
                for (const e of group) {
                    entries.set(e.url, e);
                    feedsFound++;
                }
            }
        } catch (_) { /* ignore */ }
    }
    // Trim + final sort. Sort: homepage first (most likely the user's
    // intent), then sitemap, then feeds.
    const sourceOrder = { homepage: 0, sitemap: 1, robots: 2, feed: 3 };
    const finalList = Array.from(entries.values())
        .slice(0, maxUrls)
        .sort((a, b) => (sourceOrder[a.source] ?? 9) - (sourceOrder[b.source] ?? 9));
    return {
        baseUrl,
        entries: finalList,
        homepageFound: finalList.filter(e => e.source === 'homepage').length,
        sitemapsFound,
        feedsFound,
        durationMs: Date.now() - startedAt
    };
}