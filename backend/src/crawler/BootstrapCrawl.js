// src/crawler/BootstrapCrawl.js
// On startup, seed the local index with a few public RSS feeds so the
// user has real content to search even before their own crawl jobs
// finish. Runs again every 6 hours to keep things fresh.
//
// Sources are chosen for stability and topic diversity:
//   - lobste.rs                (programming / tech)
//   - opensource.com           (open source news)
//   - lwn.net                  (Linux kernel / free software)
//   - hackernoon               (general tech)
//   - blog.rust-lang.org       (Rust language)
//
// Feeds that are unreachable from this host are skipped silently — the
// whole point is to be best-effort.
import axios from 'axios';
import { getCrawlManager } from './CrawlSwitchboard.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { eventLog } from '../db/database.js';

const USER_AGENT = 'YaCy-Node/2.0 (+https://yacy.net)';
const FEED_TIMEOUT_MS = 8000;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

const RSS_FEEDS = [
    { url: 'https://lobste.rs/rss', host: 'lobste.rs', label: 'Lobsters' },
    { url: 'https://opensource.com/feed', host: 'opensource.com', label: 'OpenSource.com' },
    { url: 'https://lwn.net/headlines/rss', host: 'lwn.net', label: 'LWN.net' },
    { url: 'https://hackernoon/feed', host: 'hackernoon.com', label: 'HackerNoon' },
    { url: 'https://blog.rust-lang.org/feed.xml', host: 'blog.rust-lang.org', label: 'Rust Blog' }
];

/**
 * Very small RSS/Atom parser. We don't pull in a heavyweight library for
 * what is essentially "give me the list of <link> entries inside <item>
 * or <entry> elements". The regex handles the common cases:
 *   - <link>https://...</link>           (RSS 2.0, Atom)
 *   - <link href="https://..." />       (Atom with href)
 *   - <guid>https://...</guid>          (RSS)
 */
function _parseFeedUrls(xml, maxItems = 20) {
    if (!xml) return [];
    const urls = [];
    // Atom <entry><link href="..."/></entry>
    const atomRe = /<entry[\s\S]*?<link[^>]*?href=["']([^"']+)["'][^>]*\/?>[\s\S]*?<\/entry>/g;
    let m;
    while ((m = atomRe.exec(xml)) !== null && urls.length < maxItems) {
        urls.push(m[1]);
    }
    if (urls.length >= maxItems) return urls;
    // RSS 2.0 <item><link>https://...</link></item>
    const rssRe = /<item[\s\S]*?<link>([^<]+)<\/link>[\s\S]*?<\/item>/g;
    while ((m = rssRe.exec(xml)) !== null && urls.length < maxItems) {
        urls.push(m[1].trim());
    }
    if (urls.length >= maxItems) return urls;
    // Fallback: any <link>https://...</link> as last resort
    const anyRe = /<link[^>]*>([^<]+)<\/link>/g;
    while ((m = anyRe.exec(xml)) !== null && urls.length < maxItems) {
        const v = m[1].trim();
        if (/^https?:\/\//.test(v)) urls.push(v);
    }
    return urls;
}

async function _fetchFeed(feed) {
    try {
        const resp = await axios.get(feed.url, {
            timeout: FEED_TIMEOUT_MS,
            responseType: 'text',
            transformResponse: x => x,
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8' },
            maxRedirects: 3,
            validateStatus: () => true
        });
        if (resp.status !== 200) {
            ConcurrentLog.info('BOOTSTRAP', `${feed.label} feed returned HTTP ${resp.status}, skipping`);
            return [];
        }
        const urls = _parseFeedUrls(String(resp.data || ''), 20);
        // Filter to URLs that belong to the feed's host so we don't
        // accidentally crawl someone else's content from a syndicated
        // link.
        const host = feed.host.toLowerCase();
        const own = urls.filter((u) => {
            try {
                const h = new URL(u).hostname.toLowerCase();
                return h === host || h.endsWith('.' + host);
            } catch (_) {
                return false;
            }
        });
        ConcurrentLog.info('BOOTSTRAP', `${feed.label}: parsed ${urls.length} URLs (${own.length} on host)`);
        return own.slice(0, 5); // cap per-feed to avoid overwhelming the crawler
    } catch (e) {
        ConcurrentLog.info('BOOTSTRAP', `${feed.label} feed failed: ${e.message}`);
        return [];
    }
}

let _interval = null;
let _running = false;
let _lastRun = 0;

/**
 * Run one bootstrap pass. Pulls all feeds in parallel, dedupes the
 * URLs, and queues a low-priority crawl for each URL (the crawler will
 * pick it up in FIFO order). One crawl per URL keeps the load on the
 * outbound HTTP fetcher predictable and matches what the user would do
 * via the Crawler page.
 */
export async function runBootstrap() {
    if (_running) return { skipped: true };
    _running = true;
    const t0 = Date.now();
    try {
        const settled = await Promise.allSettled(RSS_FEEDS.map(_fetchFeed));
        const all = new Set();
        for (const r of settled) {
            if (r.status === 'fulfilled') for (const u of r.value) all.add(u);
        }
        const urls = Array.from(all);
        if (urls.length === 0) {
            ConcurrentLog.info('BOOTSTRAP', 'No URLs collected from any feed; nothing to crawl');
            return { urls: 0, crawlIds: [] };
        }
        const crawlManager = getCrawlManager();
        const crawlIds = [];
        for (const u of urls) {
            const id = crawlManager.createCrawl({
                name: `bootstrap-${new Date().toISOString().slice(0, 16)}-${urls.indexOf(u) + 1}`,
                baseUrl: u,
                depth: 0, // single-page crawl for each seed; lets the user expand later
                maxPages: 5,
                maxPagesPerHost: 5,
                initiator: 'bootstrap',
                description: `Bootstrap crawl of ${u}`
            });
            crawlIds.push(id);
        }
        eventLog('crawl.bootstrap', `Bootstrapped ${urls.length} URLs across ${RSS_FEEDS.length} feeds in ${Date.now() - t0}ms`);
        ConcurrentLog.info('BOOTSTRAP', `Queued ${crawlIds.length} crawls from ${RSS_FEEDS.length} feeds (${urls.length} URLs)`);
        _lastRun = Date.now();
        return { urls: urls.length, crawlIds };
    } finally {
        _running = false;
    }
}

/**
 * Start the periodic background bootstrap. Called once from the server
 * boot path. Idempotent.
 */
export function startBootstrap({ intervalMs = REFRESH_INTERVAL_MS, runNow = true } = {}) {
    if (_interval) return;
    if (runNow) {
        // Defer to next tick so other startup tasks aren't blocked.
        setImmediate(() => {
                runBootstrap().catch((e) => {
                    ConcurrentLog.warn('BOOTSTRAP', `Initial pass failed: ${e.message}`);
                });
        });
    }
    _interval = setInterval(() => {
        runBootstrap().catch((e) => {
            ConcurrentLog.warn('BOOTSTRAP', `Periodic pass failed: ${e.message}`);
        });
    }, intervalMs);
    ConcurrentLog.info('BOOTSTRAP', `Started periodic bootstrap (every ${Math.round(intervalMs / 3600000)}h)`);
}

export function stopBootstrap() {
    if (_interval) {
        clearInterval(_interval);
        _interval = null;
    }
}

export function bootstrapStatus() {
    return { running: _running, lastRun: _lastRun, feeds: RSS_FEEDS.length };
}