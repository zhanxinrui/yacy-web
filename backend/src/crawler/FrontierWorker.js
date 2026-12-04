// src/crawler/FrontierWorker.js
// Continuously-running worker that pulls URLs from the global frontier,
// fetches them, indexes the content, and enqueues any discovered links.
//
// This replaces the legacy CrawlSwitchboard._worker() crawl-centric
// loop. Instead of "one crawl = one worker pool", we run N persistent
// workers that never exit — they just sleep when the frontier is empty.
//
// Key behaviours:
//   - Per-host politeness is enforced by Frontier.next() (claim-time
//     gate). It is adaptive: LAN hosts get 100ms, public hosts 500ms,
//     scaled by the origin's observed latency and blown out on 429/503.
//     HTTPLoader's own waitForHost() is disabled here (fetchDelay: 0)
//     so the gap is applied exactly once, and as a non-blocking skip
//     rather than a sleep that pins a worker to the bench.
//   - Conditional GET: a recrawl replays If-Modified-Since / If-None-Match
//     so an unchanged page costs a bodiless 304 instead of a full
//     download + re-parse.
//   - Retryable errors (DNS, timeout, 5xx, 429) get exponential backoff.
//   - Non-retryable errors (robots, SSRF block, 4xx) fail immediately.
//   - Successful fetches update change_rate (EMA) which drives the
//     recrawl interval (see RecrawlScheduler).
//   - Links extracted from the page are enqueued with depth+1 and
//     discovered_via='link'.
//   - A row's crawl_id is carried onto every URL we discover from it,
//     so one task's pause actually holds back that task's whole subtree
//     instead of just the seed URL it was created with.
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
import { isIpBlocked } from '../data/ipBlacklist.js';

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
        // blockedIp is declared next to the rest rather than created on
        // first block: a counter that is absent until it fires is read by
        // the UI as "nothing known about this" instead of "zero".
        this.stats = { fetched: 0, failed: 0, linksEnqueued: 0, notModified: 0, blockedIp: 0 };
        // Prepared once per worker: this runs on every attributed
        // fetch, and re-parsing the SQL each time is pure waste on a
        // path that fires thousands of times an hour.
        this._noteStmt = getDB().prepare(`
            UPDATE crawls SET
                pages_crawled = pages_crawled + ?,
                last_activity_at = ?,
                status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
                updated_at = ?
            WHERE id = ?
        `);
    }

    /**
     * Record progress against the crawl that owns `task`.
     *
     * Both columns used to be bumped only by the legacy crawl-centric
     * worker, which no longer runs — so on every task created through
     * the Frontier path `pages_crawled` stayed at 0 and
     * `last_activity_at` stayed NULL. The task table was a list of names
     * with no progress on it, and "did the pause take effect?" had no
     * answer, because there was no number that should have stopped
     * moving. The status flip off 'queued' is the same fix: a task is
     * only 'running' once something has actually been fetched for it.
     *
     * A no-op for unattributed rows (crawl_id IS NULL) — a LAN scan or
     * a sitemap root belongs to no task and has no row here to bump.
     */
    _noteCrawl(task, indexed) {
        const id = task && task.crawl_id;
        if (!id) return;
        try {
            this._noteStmt.run(indexed ? 1 : 0, Date.now(), Date.now(), id);
        } catch (_) {
            // Telemetry must never take down a fetch we already paid
            // for. If the crawls table is missing or locked we would
            // rather lose one counter than the page.
        }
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
        // The base gap. Frontier.next() turns this into a per-host
        // adaptive value; 500ms matches DEFAULT_POLITENESS_MS there.
        const politenessMs = parseInt(this.sb.getConfig('frontier.politenessMs', '500'), 10) || 500;
        const maxAttempts = parseInt(this.sb.getConfig('frontier.maxAttempts', '3'), 10) || 3;
        const timeout = parseInt(this.sb.getConfig('crawl.timeoutMs', '30000'), 10) || 30000;
        const maxBytes = parseInt(this.sb.getConfig('crawl.maxFileSizeMb', '32'), 10) * 1024 * 1024;
        const maxDepth = parseInt(this.sb.getConfig('frontier.maxDepth', '10'), 10) || 10;
        // Per-parent-page cap on how many links to the same host we
        // will follow. Without it a single navigation page (a portal
        // linking 400 colleague sites, a "departments" index) enqueues
        // hundreds of same-host rows and floods the queue before the
        // site budget in next() ever gets a chance to ration them.
        const crossHostLinksPerPage = parseInt(
            this.sb.getConfig('autodiscovery.explore.crossHostLinksPerPage', '50'), 10) || 50;

        while (this.running) {
            const task = this.frontier.next(this.id, politenessMs);
            if (!task) {
                await _sleep(1000);
                continue;
            }
            await this._processTask(task, { maxAttempts, timeout, maxBytes, maxDepth, crossHostLinksPerPage });
        }
        ConcurrentLog.config('FRONTIER', `Worker ${this.id} stopped`);
    }

    async _processTask(task, opts) {
        const { maxAttempts, timeout, maxBytes, maxDepth, crossHostLinksPerPage } = opts;

        // Last line of defence for the deny list. enqueue() refuses denied
        // addresses and next() skips denied rows, but between a row being
        // claimed and this line running there is a window in which a user
        // can add a range covering the host we are about to contact. It is
        // narrow, and it is the only place we are still sure we have not
        // yet sent a packet.
        //
        // The row is released rather than failed: the URL did not fail,
        // it was refused, and refusing it must be reversible — remove
        // the rule and the same URL becomes crawlable again on its own.
        // Failing it would spend retry budget and then strand it as
        // 'failed' once the rule was gone.
        if (isIpBlocked(task.host)) {
            this.frontier.release(task.url_hash, { reason: 'ip_blacklisted' });
            this.stats.blockedIp++;
            ConcurrentLog.info('FRONTIER', `Skipped ${task.url}: address is on the IP deny list`);
            return;
        }

        // Conditional GET. On a recrawl we replay the validators from the
        // last successful fetch; an unchanged page answers 304 with no
        // body and we skip the whole parse/index pipeline below.
        //
        // fetchDelay: 0 — politeness is already enforced when we claimed
        // this row. Leaving HTTPLoader's 1s waitForHost() on would apply
        // the same rule a second time, as a blocking sleep: with 16
        // workers that alone caps us at 16 fetches per second no matter
        // how fast the network is. The two mechanisms also disagreed
        // (fixed 1s here vs. adaptive gap there), so hosts the frontier
        // wanted to slow down were being sped up again.
        const result = await fetchURL(task.url, {
            timeout,
            maxBytes,
            fetchDelay: 0,
            userAgent: 'YaCy/2.0 (Node; +https://yacy.net) Frontier',
            allowPrivateHosts: true,   // LAN crawler — RFC1918 is the whole point
            allowLocalhost: true,
            ifModifiedSince: task.last_modified_header || null,
            ifNoneMatch: task.etag || null
        });

        // Fold the outcome into the host's scheduling state on every
        // exit path, so a 429/503 slows the next claim for this host
        // and a fast origin speeds it up. A DNS/timeout failure also
        // carries a responseTime, which is a latency sample too.
        this.frontier.observeHost(task.host, {
            responseTime: result.responseTime,
            status: result.status,
            error: result.error,
            retryAfterMs: result.retryAfterMs
        });

        if (result.error) {
            const retryable = _isRetryableError(result);
            this.frontier.fail(task.url_hash, result.error, retryable, maxAttempts);
            // Heartbeat even on failure: the watchdog reads
            // last_activity_at to tell "slow host" from "dead task",
            // and a crawl failing every URL is still demonstrably alive.
            this._noteCrawl(task, false);
            this.stats.failed++;
            return;
        }

        // Past this point the fetch succeeded (a 304 included — the page
        // is still there, which is all a site-level budget cares about).
        // This is what graduates a brand-new site from its small
        // first-round budget to the mature one: it has now shown us it
        // actually serves pages.
        this.frontier.noteSiteFetch(task.host);
        // Record the resolved peer address against the site so the IP
        // overview can show which hosts map to which addresses without a
        // live DNS lookup. Best-effort: a null remoteAddress (e.g. a
        // mocked response in tests) is skipped, and a write failure must
        // never abort the fetch/index path.
        if (result.remoteAddress) {
            try { this.frontier.recordSiteIp(task.host, result.remoteAddress); } catch (_) { /* ignore */ }
        }

        // 304: our copy is still current. complete() refreshes the
        // freshness bookkeeping (last_fetched_at / change_rate / next
        // recrawl) and keeps the stored validators; there is nothing to
        // parse or re-index. A 304 to a request we never conditioned is
        // a broken origin — complete() stores no validator for it, so
        // the next recrawl goes out unconditional and self-heals.
        if (result.notModified) {
            this.frontier.complete(task.url_hash, result);
            this.stats.notModified++;
            return;
        }

        // Success — update frontier bookkeeping first so a crash mid-
        // index doesn't leave the row in 'fetching' forever.
        this.frontier.complete(task.url_hash, result);
        this._noteCrawl(task, true);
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
            // Capped per target host. This is the point where a
            // cross-host link becomes a new site (see Frontier.enqueue),
            // so an uncapped list of them would let one hub page mint
            // hundreds of sites' worth of queue rows at once.
            const perHost = new Map();
            for (const link of doc.links) {
                let targetHost = '';
                try { targetHost = new URL(link).host; } catch (_) { continue; }
                if (!targetHost) continue;
                const used = perHost.get(targetHost) || 0;
                if (used >= crossHostLinksPerPage) continue;
                perHost.set(targetHost, used + 1);
                const enq = this.frontier.enqueue(link, {
                    depth: nextDepth,
                    discoveredVia: 'link',
                    referrer: task.url,
                    crawlId: task.crawl_id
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
                        fetchDelay: 0,   // same politeness authority as above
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
                                referrer: jsUrl,
                                crawlId: task.crawl_id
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
let _quotaHandle = null;

export function startFrontierWorkers(count = null) {
    const sb = getServerSwitch();
    // 16 by default. With the adaptive per-host gate the limiter is
    // politeness, not socket count, so the pool is sized to cover a
    // crawl spread over many distinct hosts (the usual case) while a
    // single host still tops out at one in-flight request.
    const n = count || parseInt(sb.getConfig('frontier.workers', '16'), 10) || 16;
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

    // Site quota rotation. Every site gets its page budget back on this
    // clock — this is the "and keep going forever" half of the budget.
    // Without a rotation a site would serve its quota once and then be
    // permanently invisible, which would make the crawler converge on
    // the first few sites it ever saw. Run once immediately so the
    // round counter starts above whatever the table already holds.
    const quotaRoundMs = Math.max(60000,
        parseInt(sb.getConfig('autodiscovery.explore.roundMs', '600000'), 10) || 600000);
    try {
        getFrontier().resetSiteBudgets();
    } catch (e) {
        ConcurrentLog.warn('FRONTIER', `Initial site quota rotation failed: ${e.message}`);
    }
    _quotaHandle = setInterval(() => {
        try {
            getFrontier().resetSiteBudgets();
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `Site quota rotation failed: ${e.message}`);
        }
    }, quotaRoundMs);
    ConcurrentLog.config('FRONTIER', `Site quota rotates every ${Math.round(quotaRoundMs / 60000)}m`);

    return _workers;
}

export function stopFrontierWorkers() {
    for (const w of _workers) w.stop();
    _workers = [];
    if (_watchdogHandle) {
        clearInterval(_watchdogHandle);
        _watchdogHandle = null;
    }
    if (_quotaHandle) {
        clearInterval(_quotaHandle);
        _quotaHandle = null;
    }
}

export function frontierWorkerStats() {
    return _workers.map(w => ({
        id: w.id,
        running: w.running,
        fetched: w.stats.fetched,
        failed: w.stats.failed,
        notModified: w.stats.notModified,
        linksEnqueued: w.stats.linksEnqueued
    }));
}

/**
 * Per-host politeness snapshot for the crawl dashboard: which hosts the
 * frontier is currently throttling and why (LAN budget, measured
 * latency, or an active 429/503 cool-off).
 */
export function frontierPolitenessSnapshot(limit = 10) {
    try {
        return getFrontier().politenessSnapshot(limit);
    } catch (e) {
        ConcurrentLog.warn('FRONTIER', `Politeness snapshot failed: ${e.message}`);
        return [];
    }
}
