// src/crawler/discovery/SitemapDiscovery.js
// Sitemap discovery + recursive parsing. Extends the legacy
// AutoDiscovery._discoverSitemapUrls with:
//   - Recursive sitemap index (depth 3, was 1)
//   - <lastmod> parsing → used for priority calculation
//   - gzip-compressed sitemaps (.xml.gz)
//   - RSS / Atom feeds treated as sitemaps
//   - robots.txt Sitemap: directives
//
// All discovered URLs are fed into the global frontier with
// discovered_via='sitemap' (or 'feed' for RSS/Atom entries).
import axios from 'axios';
import zlib from 'zlib';
import { getFrontier } from '../Frontier.js';
import { ConcurrentLog } from '../../log/ConcurrentLog.js';

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_SITEMAP_DEPTH = 3;
const MAX_URLS_PER_SITEMAP = 5000;
const USER_AGENT = 'YaCy-Node/2.0 (+https://yacy.net) SitemapDiscovery';

/**
 * Fetch a URL, transparently gunzipping if the Content-Type or
 * extension suggests gzip. Returns the decompressed body as a string.
 */
async function _fetchText(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const r = await axios.get(url, {
        timeout: timeoutMs,
        headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip, deflate' },
        validateStatus: () => true,
        responseType: 'arraybuffer'
    });
    if (r.status !== 200) return null;
    let buf = Buffer.from(r.data || '');
    // axios may or may not auto-decompress depending on the server.
    // If the first two bytes are 0x1f 0x8b it's gzip.
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
        try { buf = zlib.gunzipSync(buf); } catch (_) { /* ignore */ }
    }
    return buf.toString('utf8');
}

/**
 * Parse a sitemap XML body. Returns { urls: [{url, lastmod}], isIndex, nestedSitemaps: [] }.
 */
function _parseSitemap(body) {
    const out = { urls: [], isIndex: false, nestedSitemaps: [] };
    if (!body) return out;
    out.isIndex = /<sitemapindex[\s>]/i.test(body);
    // Match <url><loc>...</loc><lastmod>...</lastmod></url> blocks.
    // We use a regex instead of a full XML parser because sitemaps
    // in the wild are often malformed and cheerio would choke.
    const urlBlocks = body.match(/<url>[\s\S]*?<\/url>/gi) || [];
    for (const block of urlBlocks) {
        const locM = block.match(/<loc>([^<]+)<\/loc>/i);
        if (!locM) continue;
        const url = locM[1].trim();
        const lastmodM = block.match(/<lastmod>([^<]+)<\/lastmod>/i);
        const lastmod = lastmodM ? Date.parse(lastmodM[1].trim()) : null;
        out.urls.push({ url, lastmod });
        if (out.urls.length >= MAX_URLS_PER_SITEMAP) break;
    }
    if (out.isIndex) {
        const sitemapBlocks = body.match(/<sitemap>[\s\S]*?<\/sitemap>/gi) || [];
        for (const block of sitemapBlocks) {
            const locM = block.match(/<loc>([^<]+)<\/loc>/i);
            if (!locM) continue;
            out.nestedSitemaps.push(locM[1].trim());
        }
    }
    return out;
}

/**
 * Parse an RSS or Atom feed. Returns [{url, lastmod}].
 */
function _parseFeed(body) {
    const out = [];
    if (!body) return out;
    // RSS: <item><link>...</link><pubDate>...</pubDate></item>
    const rssItems = body.match(/<item>[\s\S]*?<\/item>/gi) || [];
    for (const item of rssItems) {
        const linkM = item.match(/<link>([^<]+)<\/link>/i);
        if (!linkM) continue;
        const pubDateM = item.match(/<pubDate>([^<]+)<\/pubDate>/i);
        out.push({
            url: linkM[1].trim(),
            lastmod: pubDateM ? Date.parse(pubDateM[1].trim()) : null
        });
    }
    // Atom: <entry><link href="..."/><updated>...</updated></entry>
    const atomEntries = body.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
    for (const entry of atomEntries) {
        const linkM = entry.match(/<link[^>]+href\s*=\s*["']([^"']+)["']/i);
        if (!linkM) continue;
        const updatedM = entry.match(/<updated>([^<]+)<\/updated>/i);
        out.push({
            url: linkM[1].trim(),
            lastmod: updatedM ? Date.parse(updatedM[1].trim()) : null
        });
    }
    return out;
}

/**
 * Recursively fetch a sitemap (or feed) and enqueue all URLs into
 * the frontier. Depth-limited so a hostile sitemap index can't pin
 * us for minutes.
 *
 * @param {string} sitemapUrl
 * @param {number} depth  current recursion depth (0 = top level)
 * @param {Set<string>} seen  dedupe set across the whole recursion
 * @returns {Promise<{enqueued: number, skipped: number}>}
 */
async function _harvestSitemap(sitemapUrl, depth = 0, seen = new Set()) {
    const frontier = getFrontier();
    let enqueued = 0, skipped = 0;
    if (seen.has(sitemapUrl) || depth > MAX_SITEMAP_DEPTH) return { enqueued, skipped };
    seen.add(sitemapUrl);

    const body = await _fetchText(sitemapUrl);
    if (!body) return { enqueued, skipped };

    // Detect feed vs sitemap by root element.
    const isFeed = /<(?:rss|feed)[\s>]/i.test(body);
    if (isFeed) {
        const entries = _parseFeed(body);
        for (const e of entries) {
            const r = frontier.enqueue(e.url, {
                discoveredVia: 'feed',
                priority: 55,   // feeds are usually fresh content
                nextFetchAt: e.lastmod ? Math.max(0, e.lastmod) : null
            });
            if (r.inserted) enqueued++; else skipped++;
        }
        return { enqueued, skipped };
    }

    const parsed = _parseSitemap(body);
    for (const u of parsed.urls) {
        // Priority boost for recently-modified URLs. Anything modified
        // in the last 24h gets +10; last week gets +5.
        let priority = 90;
        if (u.lastmod) {
            const ageMs = Date.now() - u.lastmod;
            if (ageMs < 24 * 3600 * 1000) priority += 10;
            else if (ageMs < 7 * 24 * 3600 * 1000) priority += 5;
        }
        const r = frontier.enqueue(u.url, {
            discoveredVia: 'sitemap',
            priority,
            nextFetchAt: null
        });
        if (r.inserted) enqueued++; else skipped++;
    }
    // Recurse into nested sitemaps.
    for (const nested of parsed.nestedSitemaps) {
        const sub = await _harvestSitemap(nested, depth + 1, seen);
        enqueued += sub.enqueued;
        skipped += sub.skipped;
    }
    return { enqueued, skipped };
}

/**
 * Discover sitemaps for a given base URL. Tries the common variants
 * plus anything mentioned in robots.txt.
 *
 * @param {string} baseUrl  e.g. "http://192.168.1.10:8080"
 * @returns {Promise<{enqueued: number, skipped: number, sitemapsFound: string[]}>}
 */
export async function discoverSitemaps(baseUrl) {
    const seen = new Set();
    const sitemapsFound = [];
    let enqueued = 0, skipped = 0;

    const variants = [
        '/sitemap.xml',
        '/sitemap_index.xml',
        '/sitemap-index.xml',
        '/sitemap/sitemap.xml',
        '/sitemap.xml.gz',
        '/sitemap_index.xml.gz'
    ];
    for (const path of variants) {
        const url = new URL(path, baseUrl).toString();
        try {
            const r = await axios.head(url, {
                timeout: 3000,
                headers: { 'User-Agent': USER_AGENT },
                validateStatus: () => true
            });
            if (r.status === 200) {
                sitemapsFound.push(url);
                const res = await _harvestSitemap(url, 0, seen);
                enqueued += res.enqueued;
                skipped += res.skipped;
            }
        } catch (_) { /* ignore */ }
    }

    // robots.txt Sitemap: directives
    try {
        const robotsUrl = new URL('/robots.txt', baseUrl).toString();
        const body = await _fetchText(robotsUrl, 3000);
        if (body) {
            for (const line of body.split('\n')) {
                const m = line.match(/^\s*sitemap\s*:\s*(.+?)\s*$/i);
                if (!m) continue;
                const url = m[1].trim();
                if (sitemapsFound.includes(url)) continue;
                sitemapsFound.push(url);
                const res = await _harvestSitemap(url, 0, seen);
                enqueued += res.enqueued;
                skipped += res.skipped;
            }
        }
    } catch (_) { /* ignore */ }

    ConcurrentLog.info('SITEMAP', `discoverSitemaps(${baseUrl}): enqueued=${enqueued} skipped=${skipped} sitemaps=${sitemapsFound.length}`);
    return { enqueued, skipped, sitemapsFound };
}
