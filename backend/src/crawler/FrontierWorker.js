// src/crawler/FrontierWorker.js
// Continuously-running worker that pulls URLs from the global frontier,
// fetches them, indexes the content, and enqueues any discovered links.
//
// This replaces the legacy CrawlSwitchboard._worker() crawl-centric
// loop. Instead of "one crawl = one worker pool", we run N persistent
// workers that never exit — they just sleep when the frontier is empty.
//
// Key behaviours:
//   - Per-host politeness is enforced by Frontier.next() (1s gap).
//   - Retryable errors (DNS, timeout, 5xx, 429) get exponential backoff.
//   - Non-retryable errors (robots, SSRF block, 4xx) fail immediately.
//   - Successful fetches update change_rate (EMA) which drives the
//     recrawl interval (see RecrawlScheduler).
//   - Links extracted from the page are enqueued with depth+1 and
//     discovered_via='link'.
import { getFrontier } from './Frontier.js';
import { fetchURL } from './HTTPLoader.js';
import { parseDocument } from '../document/parsers.js';
import { detectLanguage, doctypeOf, tokenize } from '../document/Tokenizer.js';
import { upsertUrl, markIndexed } from '../db/urlStore.js';
import { addRWI } from '../db/wordIndex.js';
import { getDB, incrementCounter, eventLog } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { extractJsLinks } from './discovery/JsLinkExtractor.js';

// Errors that indicate a deterministic SSRF / protocol rejection.
// These should NEVER be retried — retrying would either waste attempts
// or trigger the same block repeatedly.
const NON_RETRYABLE_ERROR_RE = /localhost_blocked|private_host_blocked|robots_disallowed|invalid_url/i;

function _isRetryableError(result) {
    if (result.error) {
        if (result.status === 0) {
            if (NON_RETRYABLE_ERROR_RE.test(result.error)) return false;
            return true;
        }
        if (NON_RETRYABLE_ERROR_RE.test(result.error)) return false;
        return true;
    }
    if (result.status >= 500 && result.status < 600) return true;
    if (result.status === 429) return true;
    return false;
}

function _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Index a fetched document into urls / citations / rwi. This is the
 * same pipeline the legacy CrawlSwitchboard used, extracted so the
 * frontier worker can call it without going through a crawl record.
 */
async function _indexDocument(task, doc, fetchResult) {
    const db = getDB();
    const urlHash = task.url_hash;
    const host = (() => { try { return new URL(doc.url).host; } catch (_) { return null; } })();
    upsertUrl({
        url: doc.url,
        url_hash: urlHash,
        normalized_url: doc.canonical || doc.url,
        host,
        protocol: (() => { try { return new URL(doc.url).protocol.slice(0, -1); } catch (_) { return null; } })(),
        port: (() => { try { return new URL(doc.url).port ? parseInt(new URL(doc.url).port, 10) : null; } catch (_) { return null; } })(),
        title: doc.title,
        description: doc.description,
        author: doc.author,
        keywords: doc.keywords,
        content_type: doc.docType || fetchResult.contentType,
        content_length: doc.contentLength || 0,
        language: doc.language || detectLanguage(doc.content) || null,
        doctype: doctypeOf(doc.url),
        http_status: fetchResult.status,
        last_crawled: Date.now(),
        last_modified: fetchResult.headers['last-modified'] ? Date.parse(fetchResult.headers['last-modified']) : null,
        crawled_count: 1,
        referrer: task.referrer,
        indexed: 1
    });

    // Build citation (search snippet record)
    db.prepare(`
        INSERT INTO citations(url_hash, title, snippet, keywords, description, url, host, language, doctype, content_length, crawldepth, fresh_date, event_id, source_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(url_hash) DO UPDATE SET
            title = excluded.title,
            snippet = excluded.snippet,
            keywords = excluded.keywords,
            description = excluded.description,
            url = excluded.url,
            host = excluded.host,
            language = excluded.language,
            doctype = excluded.doctype,
            content_length = excluded.content_length,
            fresh_date = excluded.fresh_date
    `).run(
        urlHash,
        doc.title || null,
        (doc.description || doc.content || '').slice(0, 240),
        doc.keywords || null,
        doc.description || null,
        doc.url,
        host,
        doc.language || null,
        doc.docType || null,
        doc.contentLength || 0,
        task.depth,
        Date.now(),
        `evt-${Date.now()}`,
        doc.content ? doc.content.slice(0, 32000) : null
    );
    markIndexed(urlHash);

    // Add to reverse word index
    if (doc.content || doc.title || doc.description) {
        const text = [doc.title, doc.description, doc.keywords, doc.content].filter(Boolean).join(' ');
        const tokens = tokenize(text, { maxLength: 50, removeStopWords: true });
        const seen = new Set();
        for (let i = 0; i < tokens.length && i < 5000; i++) {
            const t = tokens[i];
            if (seen.has(t)) continue;
            seen.add(t);
            addRWI(urlHash, t, [i], 1.0);
        }
    }

    incrementCounter('pages_indexed_total', 1);
    incrementCounter('bytes_indexed_total', doc.contentLength || 0);
}

export class FrontierWorker {
    constructor(id) {
        this.id = id;
        this.running = false;
        this.frontier = getFrontier();
        this.sb = getServerSwitch();
        this.stats = { fetched: 0, failed: 0, linksEnqueued: 0 };
    }

    async start() {
        if (this.running) return;
        this.running = true;
        ConcurrentLog.config('FRONTIER', `Worker ${this.id} started`);
        // Fire-and-forget: the loop runs until stop() is called.
        this._loop().catch(err => {
            ConcurrentLog.exception('FRONTIER', `Worker ${this.id} crashed: ${err.message}`, err);
        });
    }

    stop() {
        this.running = false;
    }

    async _loop() {
        const politenessMs = parseInt(this.sb.getConfig('frontier.politenessMs', '1000'), 10) || 1000;
        const maxAttempts = parseInt(this.sb.getConfig('frontier.maxAttempts', '3'), 10) || 3;
        const timeout = parseInt(this.sb.getConfig('crawl.timeoutMs', '30000'), 10) || 30000;
        const maxBytes = parseInt(this.sb.getConfig('crawl.maxFileSizeMb', '32'), 10) * 1024 * 1024;
        const maxDepth = parseInt(this.sb.getConfig('frontier.maxDepth', '10'), 10) || 10;

        while (this.running) {
            const task = this.frontier.next(this.id, politenessMs);
            if (!task) {
                await _sleep(1000);
                continue;
            }
            await this._processTask(task, { maxAttempts, timeout, maxBytes, maxDepth });
        }
        ConcurrentLog.config('FRONTIER', `Worker ${this.id} stopped`);
    }

    async _processTask(task, opts) {
        const { maxAttempts, timeout, maxBytes, maxDepth } = opts;
        const result = await fetchURL(task.url, {
            timeout,
            maxBytes,
            userAgent: 'YaCy/2.0 (Node; +https://yacy.net) Frontier',
            allowPrivateHosts: true,   // LAN crawler — RFC1918 is the whole point
            allowLocalhost: true
        });

        if (result.error) {
            const retryable = _isRetryableError(result);
            this.frontier.fail(task.url_hash, result.error, retryable, maxAttempts);
            this.stats.failed++;
            return;
        }

        // Success — update frontier bookkeeping first so a crash mid-
        // index doesn't leave the row in 'fetching' forever.
        this.frontier.complete(task.url_hash, result);
        this.stats.fetched++;

        // Parse + index
        let doc;
        try {
            doc = parseDocument(Buffer.from(result.body), result.contentType, result.url);
            await _indexDocument(task, doc, result);
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `Parse failed for ${task.url}: ${e.message}`);
            this.frontier.fail(task.url_hash, `parse_error: ${e.message}`, false, maxAttempts);
            return;
        }

        // Enqueue discovered links. Depth is capped so we don't
        // spider off into infinity on a link-heavy site.
        const nextDepth = (task.depth || 0) + 1;
        if (nextDepth <= maxDepth && doc.links && doc.links.length > 0) {
            for (const link of doc.links) {
                const enq = this.frontier.enqueue(link, {
                    depth: nextDepth,
                    discoveredVia: 'link',
                    referrer: task.url
                });
                if (enq.inserted) this.stats.linksEnqueued++;
            }
        }

        // JS link extraction: if the page references .js files, fetch
        // them and pull out fetch()/axios()/import() URLs. This is how
        // Google discovers API endpoints that never appear in <a> tags.
        if (doc.links && doc.links.length > 0) {
            const jsUrls = doc.links.filter(u => /\.js(\?|$)/i.test(u));
            for (const jsUrl of jsUrls.slice(0, 5)) {  // cap at 5 JS files per page
                try {
                    const jsResult = await fetchURL(jsUrl, {
                        timeout: 10000,
                        maxBytes: 1024 * 1024,
                        userAgent: 'YaCy/2.0 (Node; +https://yacy.net) Frontier',
                        allowPrivateHosts: true,
                        allowLocalhost: true,
                        skipRobots: true   // JS files are rarely in robots.txt
                    });
                    if (!jsResult.error && jsResult.body) {
                        const jsLinks = extractJsLinks(jsResult.body.toString('utf8'), task.url);
                        for (const link of jsLinks) {
                            const enq = this.frontier.enqueue(link, {
                                depth: nextDepth,
                                discoveredVia: 'js-link',
                                referrer: jsUrl
                            });
                            if (enq.inserted) this.stats.linksEnqueued++;
                        }
                    }
                } catch (_) { /* ignore JS fetch errors */ }
            }
        }
    }
}

// ---- Worker pool manager ----
let _workers = [];
let _watchdogHandle = null;

export function startFrontierWorkers(count = null) {
    const sb = getServerSwitch();
    const n = count || parseInt(sb.getConfig('frontier.workers', '8'), 10) || 8;
    if (_workers.length) return _workers;  // already running
    for (let i = 0; i < n; i++) {
        const w = new FrontierWorker(`worker-${i}`);
        w.start();
        _workers.push(w);
    }
    ConcurrentLog.config('FRONTIER', `Started ${n} frontier workers`);

    // Watchdog: reset stale 'fetching' rows every 30s.
    const stallMs = parseInt(sb.getConfig('crawl.stallMs', '90000'), 10) || 90000;
    _watchdogHandle = setInterval(() => {
        try {
            getFrontier().recoverStaleFetching(stallMs);
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `Watchdog tick failed: ${e.message}`);
        }
    }, 30000);

    return _workers;
}

export function stopFrontierWorkers() {
    for (const w of _workers) w.stop();
    _workers = [];
    if (_watchdogHandle) {
        clearInterval(_watchdogHandle);
        _watchdogHandle = null;
    }
}

export function frontierWorkerStats() {
    return _workers.map(w => ({
        id: w.id,
        running: w.running,
        fetched: w.stats.fetched,
        failed: w.stats.failed,
        linksEnqueued: w.stats.linksEnqueued
    }));
}
