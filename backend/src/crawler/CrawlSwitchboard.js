// src/crawler/CrawlSwitchboard.js
// Crawl switchboard / manager. Equivalent to net.yacy.crawler.CrawlSwitchboard
// Handles crawl jobs, queue management, and worker coordination.
//
// This module is now a **compatibility layer** over the global Frontier.
// The legacy crawl-centric worker loop (_runCrawl / _worker) has been
// replaced by a pool of persistent FrontierWorker instances that pull
// from the global frontier table. createCrawl() still works — it just
// enqueues the seed URL into the frontier instead of starting a
// dedicated worker.
//
// Watchdog & retry:
//   - Frontier.recoverStaleFetching() runs every 30s to reset rows
//     stuck in state='fetching' after a crash.
//   - Frontier.fail() applies exponential backoff on transient errors.
//   - Hard failures (4xx, robots, SSRF block) are NOT retried.
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { fetchURL, isAllowed, getRobotsForHost } from './HTTPLoader.js';
import { parseDocument } from '../document/parsers.js';
import { detectLanguage, doctypeOf, tokenize } from '../document/Tokenizer.js';
import { hashUrl, upsertUrl, markIndexed } from '../db/urlStore.js';
import { addRWI } from '../db/wordIndex.js';
import { incrementCounter, setCounter, eventLog } from '../db/database.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { getFrontier } from './Frontier.js';
import { startFrontierWorkers, stopFrontierWorkers, frontierWorkerStats } from './FrontierWorker.js';
import { startRecrawlScheduler, stopRecrawlScheduler } from './RecrawlScheduler.js';
import {
    blockCrawl, unblockCrawl, reconcile as reconcileCrawlControl,
    blockedCrawls, isBlockingStatus
} from './crawlControl.js';

// Errors that indicate a deterministic SSRF / protocol rejection.
// These should NEVER be retried — retrying would either waste attempts
// or trigger the same block repeatedly (e.g. repeatedly probing a
// private host that the LAN toggle forgot to enable).
const NON_RETRYABLE_ERROR_RE = /localhost_blocked|private_host_blocked|robots_disallowed|invalid_url/i;

function _isRetryableError(result) {
    // Network layer errors: result.error is set, status stays 0.
    // The fetchURL contract is "status=0 means we never got an HTTP
    // response" so all of those (DNS failure, ECONNREFUSED,
    // ECONNRESET, ETIMEDOUT, socket hang up, etc.) are retryable.
    if (result.error) {
        if (result.status === 0) {
            if (NON_RETRYABLE_ERROR_RE.test(result.error)) return false;
            return true;
        }
        // result.error populated + non-zero status is unusual but
        // happens for contentType errors — treat as transient.
        if (NON_RETRYABLE_ERROR_RE.test(result.error)) return false;
        return true;
    }
    // HTTP layer errors: 5xx and 429 are transient.
    if (result.status >= 500 && result.status < 600) return true;
    if (result.status === 429) return true;
    // Anything else (2xx / 3xx handled separately, 4xx deterministic)
    // is not retryable.
    return false;
}

// Exponential backoff with a hard cap. The first retry waits 5s,
// then 10s, 20s, 40s, and caps at 60s. attempts is 1-based
// (attempts=1 is the initial failure we're reacting to).
function _computeBackoff(attempts, maxMs = 60000) {
    const n = Math.max(0, attempts - 1);
    return Math.min(maxMs, 5000 * Math.pow(2, n));
}

export class CrawlManager extends EventEmitter {
    constructor() {
        super();
        this.sb = getServerSwitch();
        this.running = false;
        this.activeCrawls = new Map(); // crawl_id -> { abort flag }
        this.stats = { pagesCrawled: 0, pagesFailed: 0, bytesReceived: 0 };
        this.startedAt = null;
        this._intervalHandle = null;
        // Watchdog tick — scans for stalled crawls / stuck
        // 'fetching' queue rows every 30 seconds. Independent from
        // the main _runTick loop so a single stalled crawl can never
        // block the rest of the manager.
        this._watchdogHandle = null;
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.startedAt = Date.now();
        ConcurrentLog.config('CRAWLER', 'Crawl manager started');
        // Re-hold anything the operator parked before the last shutdown.
        // Without this a task paused yesterday would quietly start
        // fetching again on the next launch, because the block set lives
        // in memory and came up empty.
        try {
            const { blocked } = reconcileCrawlControl(getDB());
            if (blocked.length) {
                ConcurrentLog.config('CRAWLER', `Holding ${blocked.length} parked crawl(s): ${blocked.join(', ')}`);
            }
        } catch (e) {
            ConcurrentLog.warn('CRAWLER', `Could not reconcile crawl control state: ${e.message}`);
        }
        // Start the persistent frontier worker pool. These workers
        // never exit — they sleep when the frontier is empty and
        // wake up every second to check for new URLs.
        startFrontierWorkers();
        // Start the recrawl scheduler (freshness / ever-fresh queue).
        startRecrawlScheduler();
        // Legacy crawl-queue watchdog: still runs every 30s to mark
        // stalled crawls and reset orphaned crawl_queue rows. The
        // frontier has its own watchdog inside startFrontierWorkers.
        this._watchdogHandle = setInterval(() => this._runWatchdog(), 30000);
    }

    stop() {
        this.running = false;
        stopFrontierWorkers();
        stopRecrawlScheduler();
        if (this._watchdogHandle) {
            clearInterval(this._watchdogHandle);
            this._watchdogHandle = null;
        }
        for (const ctx of this.activeCrawls.values()) {
            if (ctx.abort) ctx.abort.aborted = true;
        }
        ConcurrentLog.config('CRAWLER', 'Crawl manager stopped');
    }

    _runTick() {
        if (!this.running) return;
        // Resume paused/queued crawl jobs
        const db = getDB();
        const queuedCrawls = db.prepare(`SELECT * FROM crawls WHERE status IN ('queued','running') LIMIT 10`).all();
        for (const crawl of queuedCrawls) {
            if (!this.activeCrawls.has(crawl.id)) {
                // Start a worker for this crawl if not at max concurrency
                const concurrency = this.sb.getInt('crawl.concurrency', 4);
                if (this.activeCrawls.size >= concurrency) continue;
                const ctx = { aborted: false };
                this.activeCrawls.set(crawl.id, ctx);
                this._runCrawl(crawl).catch(err => {
                    ConcurrentLog.exception('CRAWLER', `Crawl ${crawl.id} crashed: ${err.message}`, err);
                }).finally(() => {
                    this.activeCrawls.delete(crawl.id);
                });
            }
        }
    }

    async _runCrawl(crawl) {
        const db = getDB();
        // Recover any queue rows that were left in `status='fetching'`
        // by a previous process (crash, OOM, restart mid-fetch).
        // Without this, an orphaned row blocks its parent crawl
        // forever because the worker only picks `status='pending'`.
        this._recoverOrphans(crawl.id);

        const concurrency = Math.min(this.sb.getInt('crawl.concurrency', 4), crawl.max_pages > 0 ? Math.min(4, crawl.max_pages) : 4);
        ConcurrentLog.info('CRAWLER', `Starting crawl #${crawl.id} "${crawl.name}" concurrency=${concurrency}`);
        db.prepare(`UPDATE crawls SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?`).run(Date.now(), crawl.id);
        eventLog('crawl.start', `Crawl #${crawl.id} "${crawl.name}" started`);

        const mustMatch = this._compilePattern(crawl.must_match);
        const mustNotMatch = this._compilePattern(crawl.must_not_match);
        const filter = this._compilePattern(crawl.filter);
        const maxPages = crawl.max_pages || 1000;
        const maxPerHost = crawl.max_pages_per_host || 100;
        const maxDepth = crawl.depth || 3;
        const hostCounts = new Map();
        // linkCtx is shared with the worker and _indexDocument so that any of them
        // can call _acceptLink with the same must-match / must-not-match / filter rules.
        const linkCtx = { mustMatch, mustNotMatch, filter };

        // Mark all pending tasks from queue
        const workers = [];
        for (let i = 0; i < concurrency; i++) {
            workers.push(this._worker(crawl, {
                mustMatch, mustNotMatch, filter, maxPerHost, maxDepth, hostCounts, linkCtx
            }));
        }
        await Promise.all(workers);
        const finalStatus = this._checkCrawlComplete(crawl.id);
        eventLog('crawl.complete', `Crawl #${crawl.id} "${crawl.name}" finished status=${finalStatus}`);
        ConcurrentLog.info('CRAWLER', `Crawl #${crawl.id} finished status=${finalStatus}`);
    }

    async _worker(crawl, ctx) {
        const db = getDB();
        // Per-crawl retry budget. Falls back to the manager default if
        // the crawler was created before this column existed.
        const maxAttempts = Number.isFinite(crawl.max_attempts) && crawl.max_attempts > 0
            ? crawl.max_attempts
            : (parseInt(this.sb.getConfig('crawl.maxAttempts', '3'), 10) || 3);
        const maxBackoff = parseInt(this.sb.getConfig('crawl.retryMaxBackoffMs', '60000'), 10) || 60000;
        while (true) {
            // Control checkpoint, before taking a task.
            //
            // Requests already in flight finish and are indexed; this
            // stops the *next* claim. Placing it after the fetch would be
            // pointless — by then the request has gone out and there is
            // nothing left to cancel.
            //
            // NOTE: this is the legacy crawl-queue loop. It is not the
            // path that fetches today — the FrontierWorker pool in
            // FrontierWorker.js is, and it reads the same control state
            // through crawler/crawlControl.js. Kept correct so the two
            // loops agree if the legacy path is ever revived; the live
            // pause/stop semantics are in Frontier.next().
            const ctrl = db.prepare('SELECT status FROM crawls WHERE id = ?').get(crawl.id);
            if (!ctrl || ctrl.status === 'paused' || ctrl.status === 'stopped') return;
            // Pick next pending URL
            const task = db.prepare(`
                SELECT * FROM crawl_queue
                WHERE crawl_id = ? AND status = 'pending'
                  AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
                ORDER BY id LIMIT 1
            `).get(crawl.id, Date.now());
            if (!task) return;

            // Mark this row as actively fetching. `started_at` lets
            // the watchdog distinguish "currently in-flight" from
            // "stuck since the last crash".
            const fetchStartedAt = Date.now();
            db.prepare(`UPDATE crawl_queue SET status = 'fetching', started_at = ?, updated_at = ? WHERE id = ?`)
              .run(fetchStartedAt, fetchStartedAt, task.id);
            this._bumpHeartbeat(crawl.id, task.url);

            // Per-host count check
            let host = '';
            try { host = new URL(task.url).host; } catch (_) { /* skip */ }
            if (host) {
                const c = ctx.hostCounts.get(host) || 0;
                if (ctx.maxPerHost > 0 && c >= ctx.maxPerHost) {
                    db.prepare(`UPDATE crawl_queue SET status = 'skipped', updated_at = ? WHERE id = ?`).run(Date.now(), task.id);
                    continue;
                }
                ctx.hostCounts.set(host, c + 1);
            }

            // Fetch
            const result = await fetchURL(task.url, {
                timeout: crawl.crawler_timeout || 30000,
                maxBytes: (crawl.max_file_size || 32) * 1024 * 1024,
                userAgent: 'YaCy/2.0 (Node; +https://yacy.net)',
                // LAN auto-discovery stores this flag so the worker
                // can skip the RFC1918 guard for the whole crawl.
                allowPrivateHosts: !!crawl.allow_private_hosts
            });

            // Heartbeat: even failures count as activity, otherwise a
            // sequence of hard-fails looks identical to a stalled
            // worker from the UI.
            this._bumpHeartbeat(crawl.id, task.url);

            // 1) Hard, deterministic failures: SSRF guards, robots
            //    block, invalid URL. Never retry.
            if (result.error && NON_RETRYABLE_ERROR_RE.test(result.error)) {
                db.prepare(`UPDATE crawl_queue SET status='failed', last_error=?, attempts=attempts+1, updated_at=? WHERE id=?`)
                    .run(result.error, Date.now(), task.id);
                db.prepare(`UPDATE crawls SET pages_failed=pages_failed+1, last_activity_at=?, current_url=? WHERE id=?`)
                    .run(Date.now(), task.url, crawl.id);
                this.stats.pagesFailed++;
                continue;
            }

            // 2) Transient / HTTP failures — decide retry vs fail.
            const attempts = (task.attempts || 0) + 1;
            const retryable = _isRetryableError(result);
            const statusForLast = Number.isFinite(result.status) ? result.status : 0;
            const errMsg = result.error || `HTTP ${statusForLast}`;

            if (retryable && attempts < maxAttempts) {
                // Schedule a retry via next_fetch_at. The worker pick
                // query already filters `next_fetch_at <= now`, so
                // this row is invisible to workers until the backoff
                // elapses. We DON'T bump pages_failed because the
                // URL hasn't permanently failed yet.
                const backoffMs = _computeBackoff(attempts, maxBackoff);
                db.prepare(`UPDATE crawl_queue SET status='pending', last_error=?, attempts=?, next_fetch_at=?, updated_at=? WHERE id=?`)
                    .run(errMsg, attempts, Date.now() + backoffMs, Date.now(), task.id);
                ConcurrentLog.fine('CRAWLER',
                    `Retry ${attempts}/${maxAttempts} for ${task.url} in ${backoffMs}ms (${errMsg})`);
                continue;
            }

            // A response we can actually work with: no transport error and
            // a 2xx/3xx status. Anything else — an error, a 4xx, a bare
            // status=0 — is a failure and belongs in the block below.
            //
            // This split is load-bearing. If a *successful* fetch falls
            // through to the failure marking, the parse/index block below
            // is unreachable, so no page is ever stored and — because
            // _indexDocument is the only caller of _acceptLink — no
            // discovered link is ever enqueued. The crawl then stops dead
            // at its seed URLs and reports pages_crawled=0. That is what
            // "the crawler only ever gets a handful of pages" looks like
            // from the outside.
            const fetchOk = !result.error && statusForLast >= 200 && statusForLast < 400;
            if (!fetchOk) {
                // 3) Retries exhausted, or non-retryable status code.
                db.prepare(`UPDATE crawl_queue SET status='failed', last_error=?, attempts=?, updated_at=? WHERE id=?`)
                    .run(errMsg, attempts, Date.now(), task.id);
                db.prepare(`UPDATE crawls SET pages_failed=pages_failed+1, last_activity_at=?, current_url=? WHERE id=?`)
                    .run(Date.now(), task.url, crawl.id);
                this.stats.pagesFailed++;
                // Record HTTP failure in urls (network errors with status=0
                // are skipped — no useful HTTP status to record).
                if (statusForLast >= 100 && statusForLast < 600) {
                    upsertUrl({
                        url: task.url,
                        normalized_url: task.url,
                        host,
                        http_status: statusForLast,
                        failure_reason: errMsg,
                        last_crawled: Date.now()
                    });
                }
                continue;
            }

            // A 304 to a request we never conditioned (this worker sends no
            // validators, unlike FrontierWorker) means a misbehaving origin.
            // Take the success bookkeeping but skip parsing: there is no
            // body, and parseDocument on an empty buffer would report a
            // bogus parse failure.
            if (result.notModified) {
                db.prepare(`UPDATE crawl_queue SET status='done', last_error=NULL, attempts=?, updated_at=? WHERE id=?`)
                    .run(attempts, Date.now(), task.id);
                continue;
            }

            // Parse & index
            try {
                const doc = parseDocument(Buffer.from(result.body), result.contentType, result.url);
                await this._indexDocument(crawl, task, doc, result, ctx.linkCtx);
                db.prepare(`UPDATE crawls SET pages_crawled = pages_crawled + 1, bytes_received = bytes_received + ?, last_activity_at = ?, current_url = ? WHERE id = ?`)
                    .run(doc.contentLength || 0, Date.now(), task.url, crawl.id);
                this.stats.pagesCrawled++;
                this.stats.bytesReceived += doc.contentLength || 0;
            } catch (e) {
                ConcurrentLog.warn('CRAWLER', `Parse failed for ${task.url}: ${e.message}`);
                db.prepare(`UPDATE crawl_queue SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`).run(e.message, Date.now(), task.id);
                db.prepare(`UPDATE crawls SET last_activity_at = ?, current_url = ? WHERE id = ?`).run(Date.now(), task.url, crawl.id);
                continue;
            }
            db.prepare(`UPDATE crawl_queue SET status = 'done', updated_at = ? WHERE id = ?`).run(Date.now(), task.id);
        }
    }

    _checkCrawlComplete(crawlId) {
        const db = getDB();
        const remaining = db.prepare(`SELECT COUNT(*) AS c FROM crawl_queue WHERE crawl_id = ? AND status IN ('pending','fetching')`).get(crawlId).c;
        // An operator control state outranks the queue-derived one. This
        // runs the moment the last worker drains, which is usually a few
        // milliseconds after a pause — so computing the status from
        // `remaining` alone and writing it unconditionally used to
        // overwrite the pause the user had just asked for, and the task
        // would flip straight back to 'running' in the UI.
        const cur = db.prepare('SELECT status FROM crawls WHERE id = ?').get(crawlId);
        const parked = cur && isBlockingStatus(cur.status);
        const status = parked ? cur.status : (remaining === 0 ? 'finished' : 'running');
        db.prepare(`UPDATE crawls SET status = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?`).run(status, Date.now(), crawlId);
        return status;
    }

    // Bump the parent crawl's heartbeat. Called by _worker() before
    // fetching (so the UI can show "in flight") and after every
    // outcome (success / retry / fail / parse-error). Without this,
    // a crawl that hits a string of failures would look stalled even
    // though it's actively making decisions.
    _bumpHeartbeat(crawlId, url) {
        try {
            getDB().prepare(`UPDATE crawls SET last_activity_at = ?, current_url = ? WHERE id = ?`)
                .run(Date.now(), url || null, crawlId);
        } catch (_) { /* ignore — column may not exist on very old DBs */ }
    }

    // Reset any queue rows still marked `fetching` back to
    // `pending`. Used at crawl startup so a previous-process crash
    // doesn't permanently orphan those rows. Bumps `attempts` so the
    // retry counter reflects "had to be recovered once".
    _recoverOrphans(crawlId) {
        const db = getDB();
        // Only target rows with no fresh `started_at` OR rows whose
        // started_at predates the previous boot. Conservative: if
        // `started_at` is NULL we treat the row as orphaned.
        const cutoff = Date.now() - 60000; // anything older than 1m with status='fetching' is suspect
        const recovered = db.prepare(`
            UPDATE crawl_queue
            SET status = 'pending',
                attempts = attempts + 1,
                last_error = COALESCE(last_error, 'recovered_from_fetching'),
                next_fetch_at = ?,
                updated_at = ?
            WHERE crawl_id = ?
              AND status = 'fetching'
              AND (started_at IS NULL OR started_at < ?)
        `).run(Date.now() + 3000, Date.now(), crawlId, cutoff);
        if (recovered.changes > 0) {
            ConcurrentLog.warn('CRAWLER',
                `Recovered ${recovered.changes} stale "fetching" task(s) on crawl #${crawlId}`);
        }
        return recovered.changes;
    }

    // 30s watchdog tick: marks idle crawls as 'stalled' and resets
    // orphaned queue rows. Two atomic UPDATEs — we never read-then-
    // write the same row, so we can't race with the worker.
    _runWatchdog() {
        if (!this.running) return;
        try {
            const db = getDB();
            const now = Date.now();
            // Stall threshold = crawler_timeout * 3 by default, so a
            // slow (but eventually responsive) host doesn't trigger
            // a false positive. Reads from server switch so it can
            // be tuned per deployment.
            const defaultTimeout = parseInt(this.sb.getConfig('crawl.timeoutMs', '30000'), 10) || 30000;
            const stallMs = parseInt(this.sb.getConfig('crawl.stallMs', String(defaultTimeout * 3)), 10)
                || (defaultTimeout * 3);

            // 1) Crawls that look "running" but have no heartbeat.
            //    Only act on rows that DO have a recorded heartbeat,
            //    otherwise freshly-created crawls would be flagged
            //    as stalled before their first fetch lands.
            const stalledCrawls = db.prepare(`
                UPDATE crawls
                SET status = 'stalled',
                    error = COALESCE(error, 'no_activity_for_' || ? || 'ms')
                WHERE status = 'running'
                  AND last_activity_at IS NOT NULL
                  AND last_activity_at < ?
            `).run(stallMs, now - stallMs);
            if (stalledCrawls.changes > 0) {
                ConcurrentLog.fine('CRAWLER',
                    `Watchdog marked ${stalledCrawls.changes} crawl(s) as stalled (idle > ${stallMs}ms)`);
            }

            // 2) Stale "fetching" rows whose worker must have died.
            const recoveredRows = db.prepare(`
                UPDATE crawl_queue
                SET status = 'pending',
                    attempts = attempts + 1,
                    last_error = COALESCE(last_error, 'stalled_recovered'),
                    next_fetch_at = ?,
                    updated_at = ?
                WHERE status = 'fetching'
                  AND started_at IS NOT NULL
                  AND started_at < ?
            `).run(now + 5000, now, now - stallMs);
            if (recoveredRows.changes > 0) {
                ConcurrentLog.fine('CRAWLER',
                    `Watchdog reset ${recoveredRows.changes} stale fetching row(s) back to pending`);
            }
        } catch (e) {
            ConcurrentLog.warn('CRAWLER', `Watchdog tick failed: ${e.message}`);
        }
    }

    async _indexDocument(crawl, task, doc, fetchResult, linkCtx = null) {
        const db = getDB();
        const urlHash = hashUrl(doc.url);
        // Update URL row with metadata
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

        // Add links back into queue if depth allows
        const nextDepth = (task.depth || 0) + 1;
        if (nextDepth <= crawl.depth && doc.links && doc.links.length > 0) {
            for (const link of doc.links) {
                if (!this._acceptLink(crawl, link, linkCtx)) continue;
                const linkHash = hashUrl(link);
                // Check if already in DB
                const exists = db.prepare('SELECT 1 FROM urls WHERE url_hash = ?').get(linkHash);
                if (exists) continue;
                // Check if already in queue
                const inQueue = db.prepare('SELECT 1 FROM crawl_queue WHERE crawl_id = ? AND url_hash = ?').get(crawl.id, linkHash);
                if (inQueue) continue;
                try {
                    db.prepare(`
                        INSERT INTO crawl_queue(crawl_id, url, url_hash, depth, referrer, status, discovered_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
                    `).run(crawl.id, link, linkHash, nextDepth, doc.url, Date.now(), Date.now());
                    db.prepare(`UPDATE crawls SET pages_queued = pages_queued + 1 WHERE id = ?`).run(crawl.id);
                } catch (_) { /* duplicate */ }
            }
        }

        // Update counters
        incrementCounter('pages_indexed_total', 1);
        incrementCounter('bytes_indexed_total', doc.contentLength || 0);
    }

    // ---- public API ----
    createCrawl(opts) {
        const db = getDB();
        // Resolve unique name (auto-suffix on collision)
        let name = opts.name;
        if (!name) {
            name = `crawl-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        } else {
            const existing = db.prepare('SELECT id FROM crawls WHERE name = ?').get(name);
            if (existing) {
                let suffix = 2;
                while (db.prepare('SELECT id FROM crawls WHERE name = ?').get(`${name}-${suffix}`)) suffix++;
                name = `${name}-${suffix}`;
            }
        }
        const id = db.prepare(`
            INSERT INTO crawls(name, base_url, depth, filter, must_match, must_not_match,
                max_pages, max_pages_per_host, max_file_size, crawler_timeout,
                crawl_order, crawl_type, status, created_at, updated_at, initiator,
                allow_private_hosts, max_attempts)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
        `).run(
            name,
            opts.baseUrl,
            opts.depth || 1,
            opts.filter || null,
            opts.mustMatch || null,
            opts.mustNotMatch || null,
            opts.maxPages || 1000,
            opts.maxPagesPerHost || 100,
            (opts.maxFileSizeMb || 32) * 1024 * 1024,
            opts.timeout || 30000,
            opts.crawlOrder || 'depth_first',
            opts.crawlType || 'url',
            Date.now(),
            Date.now(),
            opts.initiator || 'admin',
            opts.allowPrivateHosts ? 1 : 0,
            (Number.isFinite(opts.maxAttempts) && opts.maxAttempts > 0) ? opts.maxAttempts : 3
        ).lastInsertRowid;
        // Enqueue the seed URL into the global frontier. The legacy
        // crawl_queue row is still written so the UI can show "this
        // crawl has 1 pending URL" — but the actual fetch is done by
        // the FrontierWorker pool.
        const urlHash = hashUrl(opts.baseUrl);
        db.prepare(`
            INSERT INTO crawl_queue(crawl_id, url, url_hash, depth, status, discovered_at, updated_at)
            VALUES (?, ?, ?, 0, 'pending', ?, ?)
        `).run(id, opts.baseUrl, urlHash, Date.now(), Date.now());
        // Also enqueue into the global frontier so the persistent
        // workers pick it up. Priority is high because this is an
        // explicit user action.
        //
        // crawlId is what makes pause/stop real for this task: the seed
        // and every URL later discovered on its behalf inherit the id, so
        // Frontier.next() can hold back exactly this subtree. See
        // crawler/crawlControl.js.
        getFrontier().enqueue(opts.baseUrl, {
            discoveredVia: 'manual',
            priority: 100,
            depth: 0,
            crawlId: id
        });
        eventLog('crawl.create', `Created crawl #${id} "${name}" url=${opts.baseUrl}`);
        this.invalidateCrawlStatsCache();
        return id;
    }

    getCrawl(id) {
        const db = getDB();
        return db.prepare('SELECT * FROM crawls WHERE id = ?').get(id);
    }

    listCrawls({ status = null, limit = 50, offset = 0 } = {}) {
        const db = getDB();
        if (status) {
            return db.prepare('SELECT * FROM crawls WHERE status = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(status, limit, offset);
        }
        return db.prepare('SELECT * FROM crawls ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
    }

    /**
     * Park a task. Requests already in flight are deliberately not
     * cancelled — killing them would abandon a half-written index entry
     * and waste the request we paid for. What stops is the next claim,
     * so the effect is visible within one fetch of the click.
     *
     * @returns {{ok: true, id: number, status: string} | {ok: false, error: string}}
     */
    pauseCrawl(id) {
        const crawl = this._requireCrawl(id);
        if (!crawl) return { ok: false, error: 'not_found' };
        getDB().prepare("UPDATE crawls SET status = 'paused', updated_at = ? WHERE id = ?")
            .run(Date.now(), crawl.id);
        blockCrawl(crawl.id);
        eventLog('crawl.pause', `Paused crawl #${crawl.id} by ${crawl.initiator || 'api'}`);
        this.invalidateCrawlStatsCache();
        return { ok: true, id: crawl.id, status: 'paused' };
    }

    resumeCrawl(id) {
        const crawl = this._requireCrawl(id);
        if (!crawl) return { ok: false, error: 'not_found' };
        getDB().prepare("UPDATE crawls SET status = 'running', error = NULL, updated_at = ? WHERE id = ?")
            .run(Date.now(), crawl.id);
        unblockCrawl(crawl.id);
        // Re-arm this task's own frontier rows. next() defers a row whose
        // crawl is blocked (Frontier._deferCandidate) so that parked work
        // cannot hold the candidate window open, which means a resumed
        // crawl would otherwise sit idle for up to that defer interval
        // with the UI saying "running". Only rows still waiting are
        // touched; done/failed ones are left to retry-failed and restart.
        const nowTs = Date.now();
        const rearmed = getDB().prepare(`
            UPDATE frontier SET next_fetch_at = ?, updated_at = ?
            WHERE crawl_id = ? AND state = 'pending' AND next_fetch_at > ?
        `).run(nowTs, nowTs, crawl.id, nowTs).changes;
        eventLog('crawl.resume', `Resumed crawl #${crawl.id} by ${crawl.initiator || 'api'}` +
            (rearmed ? `, re-armed ${rearmed} queued row(s)` : ''));
        this.invalidateCrawlStatsCache();
        return { ok: true, id: crawl.id, status: 'running', rearmed };
    }

    /**
     * Stop is pause with an intent attached: the task keeps its queue so
     * a later restart has something to run, but nothing will move it
     * again on its own. That is the entire difference from deleteCrawl,
     * which drops the rows outright.
     */
    stopCrawl(id) {
        const crawl = this._requireCrawl(id);
        if (!crawl) return { ok: false, error: 'not_found' };
        const db = getDB();
        db.prepare("UPDATE crawls SET status = 'stopped', updated_at = ? WHERE id = ?")
            .run(Date.now(), crawl.id);
        blockCrawl(crawl.id);
        // Anything a worker had claimed but not finished goes back to
        // pending. Left in 'fetching' those URLs would be stranded
        // until the stale-fetching watchdog noticed, which is 30s of
        // the task looking alive after it was stopped.
        const released = db.prepare(`
            UPDATE crawl_queue SET status = 'pending', updated_at = ?
            WHERE crawl_id = ? AND status = 'fetching'
        `).run(Date.now(), crawl.id).changes;
        eventLog('crawl.stop', `Stopped crawl #${crawl.id} by ${crawl.initiator || 'api'}` +
            (released ? `, released ${released} in-flight row(s)` : ''));
        this.invalidateCrawlStatsCache();
        return { ok: true, id: crawl.id, status: 'stopped', released };
    }

    /**
     * Re-run a task from wherever it got to.
     *
     * Not the same as retry-failed, and the difference is the whole
     * point of having both: retry-failed only lifts `failed` rows back
     * to pending and touches nothing else, which is the right move after
     * fixing an upstream cause. A restart means "do this job again" —
     * it re-arms the frontier rows this task owns, including the ones
     * already fetched, so a site that has changed since last time is
     * actually re-read instead of served from a `done` row that will
     * never be claimed again.
     *
     * @param {number} id
     * @param {{retryFailed?: boolean}} [opts] when false (default) the
     *   `failed` rows are left alone, so a restart does not silently
     *   turn into a retry loop against a host that is hard-down.
     */
    restartCrawl(id, { retryFailed = false } = {}) {
        const crawl = this._requireCrawl(id);
        if (!crawl) return { ok: false, error: 'not_found' };
        const db = getDB();
        const now = Date.now();
        // `skipped` is included: rows the frontier never wanted (robots
        // disallowed, permanently unreachable) get one more chance on a
        // deliberate re-run, since the operator is asking for the whole
        // job rather than the part that happened to work.
        const rearmed = db.prepare(`
            UPDATE frontier SET state = 'pending', next_fetch_at = NULL, updated_at = ?
            WHERE crawl_id = ? AND state IN ('done', 'skipped', 'failed')
        `).run(now, crawl.id).changes;
        // Anything mid-flight at the moment of the click is unreachable:
        // the response is still coming, and we have no handle on it.
        const released = db.prepare(`
            UPDATE crawl_queue SET status = 'pending', updated_at = ?
            WHERE crawl_id = ? AND status = 'fetching'
        `).run(now, crawl.id).changes;
        let retried = 0;
        if (retryFailed) {
            retried = db.prepare(`
                UPDATE crawl_queue SET status = 'pending', last_error = NULL,
                    next_fetch_at = NULL, updated_at = ?
                WHERE crawl_id = ? AND status = 'failed'
            `).run(now, crawl.id).changes;
        }
        db.prepare(`UPDATE crawls SET status = 'running', error = NULL, started_at = ?, finished_at = NULL, updated_at = ? WHERE id = ?`)
            .run(now, now, crawl.id);
        unblockCrawl(crawl.id);
        eventLog('crawl.restart', `Restarted crawl #${crawl.id}: ${rearmed} frontier row(s) re-armed` +
            `, ${released} in-flight released${retried ? `, ${retried} failed retried` : ''}`);
        this.invalidateCrawlStatsCache();
        return { ok: true, id: crawl.id, status: 'running', rearmed, released, retried };
    }

    /**
     * @returns {object|null} the crawl row, or null when `id` is not a
     *   positive integer or matches nothing. Control endpoints used to
     *   UPDATE ... WHERE id = ? against a row that might not exist and
     *   report success regardless, so a stale UI clicking pause on a
     *   deleted task got a green check that meant nothing.
     */
    _requireCrawl(id) {
        const n = parseInt(id, 10);
        if (!Number.isFinite(n) || n <= 0) return null;
        return getDB().prepare('SELECT * FROM crawls WHERE id = ?').get(n) || null;
    }

    deleteCrawl(id) {
        const crawl = this._requireCrawl(id);
        if (!crawl) return { ok: false, error: 'not_found' };
        const db = getDB();
        db.prepare('DELETE FROM crawl_queue WHERE crawl_id = ?').run(crawl.id);
        // The frontier rows go with it. They carry crawl_id, so deleting
        // the task without them would leave the queue pointing at an id
        // that no longer means anything — and, because a stopped task's
        // block entry is only in memory, those rows would keep being
        // served with nothing left in the UI to explain them.
        const orphans = db.prepare('DELETE FROM frontier WHERE crawl_id = ?').run(crawl.id).changes;
        db.prepare('DELETE FROM crawls WHERE id = ?').run(crawl.id);
        unblockCrawl(crawl.id);
        eventLog('crawl.delete', `Deleted crawl #${crawl.id}, ${orphans} frontier row(s) reclaimed`);
        this.invalidateCrawlStatsCache();
        return { ok: true, id: crawl.id, reclaimed: orphans };
    }

    /**
     * Engine-level state, for the one-key start / stop controls.
     * `stop()` is the real "stop everything": it halts the whole
     * frontier worker pool, so in-flight requests are aborted rather
     * than drained. Nothing shorter of process exit does that.
     */
    engineControl() {
        const db = getDB();
        const workers = frontierWorkerStats();
        const counts = {};
        for (const row of db.prepare(`SELECT status, COUNT(*) AS c FROM crawls GROUP BY status`).all()) {
            counts[row.status] = row.c;
        }
        return {
            running: this.running,
            startedAt: this.startedAt || null,
            workers,
            parked: blockedCrawls(),
            crawlStatus: counts
        };
    }

    startEngine() {
        const was = this.running;
        this.start();
        eventLog('crawl.engine.start', `Crawl engine started (was running: ${was})`);
        this.invalidateCrawlStatsCache();
        return { ok: true, running: true, wasRunning: was, control: this.engineControl() };
    }

    /**
     * @param {{abortInFlight?: boolean}} [opts] aborting is the default
     *   and the honest meaning of "stop"; the escape hatch exists for
     *   the shutdown path, where the workers are about to be torn down
     *   anyway.
     */
    stopEngine({ abortInFlight = true } = {}) {
        const was = this.running;
        if (!abortInFlight) {
            this.running = false;
            if (this._watchdogHandle) {
                clearInterval(this._watchdogHandle);
                this._watchdogHandle = null;
            }
        } else {
            this.stop();
        }
        eventLog('crawl.engine.stop', `Crawl engine stopped by operator (was running: ${was})`);
        this.invalidateCrawlStatsCache();
        return { ok: true, running: this.running, wasRunning: was, control: this.engineControl() };
    }

    crawlStats() {
        // 3s TTL. This endpoint is polled by the crawl console every 8s and
        // also called inline from /api/crawl (list + stats in one round-trip).
        // Without a cache, each poll triggers 9 SQL queries including a
        // full frontier scan (via getFrontier().stats()), saturating SQLite
        // and blocking the worker fetch loop. 3s is short enough that
        // start/stop actions feel immediate (invalidateCrawlStatsCache is
        // called on every mutation below).
        const now = Date.now();
        // now >= at: without it a backwards clock step makes the age negative,
        // a negative age is under any TTL, and the counters freeze at the
        // stale snapshot until the process restarts.
        if (this._statsCache && now >= this._statsCache.at && now - this._statsCache.at < 3000) {
            return this._statsCache.data;
        }
        const db = getDB();
        const total = db.prepare('SELECT COUNT(*) AS c FROM crawls').get().c;
        const running = db.prepare("SELECT COUNT(*) AS c FROM crawls WHERE status = 'running'").get().c;
        const queued = db.prepare("SELECT COUNT(*) AS c FROM crawls WHERE status = 'queued'").get().c;
        const finished = db.prepare("SELECT COUNT(*) AS c FROM crawls WHERE status = 'finished'").get().c;
        const failed = db.prepare("SELECT COUNT(*) AS c FROM crawls WHERE status = 'failed'").get().c;
        const paused = db.prepare("SELECT COUNT(*) AS c FROM crawls WHERE status = 'paused'").get().c;
        const pending = db.prepare("SELECT COUNT(*) AS c FROM crawl_queue WHERE status = 'pending'").get().c;
        const pages_crawled = db.prepare("SELECT COALESCE(SUM(pages_crawled), 0) AS s FROM crawls").get().s;
        const pages_failed = db.prepare("SELECT COALESCE(SUM(pages_failed), 0) AS s FROM crawls").get().s;
        // Per-day history (last 7 days)
        const history = db.prepare(`
            SELECT date(created_at, 'unixepoch') AS date, COUNT(*) AS count
            FROM crawls
            WHERE created_at > strftime('%s', 'now', '-7 days')
            GROUP BY date(created_at, 'unixepoch')
            ORDER BY date ASC
        `).all();
        // Frontier stats: the global queue that actually drives crawling.
        // Core-only here. The console reads the frontier counters (pending /
        // fetching / done / failed) from this 3s/8s-hot path, but never the
        // per-host rollup or conditional-GET aggregates -- those 2M-row scans
        // belong to the dedicated /api/frontier/stats deep-dive, not to every
        // list poll that nests this call.
        const frontier = getFrontier().stats({ extended: false });
        const result = {
            total,
            running,
            queued,
            finished,
            failed,
            paused,
            pending,
            pages_crawled,
            pages_failed,
            activeWorkers: this.activeCrawls.size,
            frontierWorkers: frontierWorkerStats(),
            frontier,
            byStatus: { running, queued, finished, failed, paused },
            history
        };
        this._statsCache = { at: now, data: result };
        return result;
    }

    /**
     * Drop the cached crawlStats result. Called by every mutation path
     * (create/pause/resume/stop/restart/delete and engine start/stop) so
     * the next read reflects the write. Without this, a UI action would
     * appear to do nothing for up to 3s.
     */
    invalidateCrawlStatsCache() {
        this._statsCache = null;
    }

    _compilePattern(pattern) {
        if (!pattern) return null;
        try { return new RegExp(pattern, 'i'); } catch (_) { return null; }
    }
    _acceptLink(crawl, link, ctx) {
        try {
            const u = new URL(link);
            if (!/^https?:$/.test(u.protocol)) return false;
            const baseHost = (() => { try { return new URL(crawl.base_url).host; } catch (_) { return ''; } })();
            // Stay on the same host by default (you can use must_match for cross-domain)
            if (ctx && ctx.mustMatch && !ctx.mustMatch.test(link)) return false;
            if (ctx && ctx.mustNotMatch && ctx.mustNotMatch.test(link)) return false;
            if (ctx && ctx.filter && !ctx.filter.test(link)) return false;
            return true;
        } catch (_) {
            return false;
        }
    }
}

let _manager = null;
export function getCrawlManager() {
    if (!_manager) _manager = new CrawlManager();
    return _manager;
}
