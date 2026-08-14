// src/crawler/CrawlSwitchboard.js
// Crawl switchboard / manager. Equivalent to net.yacy.crawler.CrawlSwitchboard
// Handles crawl jobs, queue management, and worker coordination.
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

export class CrawlManager extends EventEmitter {
    constructor() {
        super();
        this.sb = getServerSwitch();
        this.running = false;
        this.activeCrawls = new Map(); // crawl_id -> { abort flag }
        this.stats = { pagesCrawled: 0, pagesFailed: 0, bytesReceived: 0 };
        this._intervalHandle = null;
    }

    start() {
        if (this.running) return;
        this.running = true;
        ConcurrentLog.config('CRAWLER', 'Crawl manager started');
        this._intervalHandle = setInterval(() => this._runTick(), 1000);
    }

    stop() {
        this.running = false;
        if (this._intervalHandle) {
            clearInterval(this._intervalHandle);
            this._intervalHandle = null;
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
        while (true) {
            // Pick next pending URL
            const task = db.prepare(`
                SELECT * FROM crawl_queue
                WHERE crawl_id = ? AND status = 'pending'
                  AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
                ORDER BY id LIMIT 1
            `).get(crawl.id, Date.now());
            if (!task) return;

            db.prepare(`UPDATE crawl_queue SET status = 'fetching', updated_at = ? WHERE id = ?`).run(Date.now(), task.id);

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
                userAgent: 'YaCy/2.0 (Node; +https://yacy.net)'
            });

            if (result.error) {
                db.prepare(`UPDATE crawl_queue SET status = 'failed', last_error = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`)
                    .run(result.error, Date.now(), task.id);
                db.prepare(`UPDATE crawls SET pages_failed = pages_failed + 1 WHERE id = ?`).run(crawl.id);
                this.stats.pagesFailed++;
                continue;
            }
            if (result.status < 200 || result.status >= 400) {
                db.prepare(`UPDATE crawl_queue SET status = 'failed', last_error = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`)
                    .run(`HTTP ${result.status}`, Date.now(), task.id);
                db.prepare(`UPDATE crawls SET pages_failed = pages_failed + 1 WHERE id = ?`).run(crawl.id);
                this.stats.pagesFailed++;
                // Save failure record in urls
                upsertUrl({
                    url: task.url,
                    normalized_url: task.url,
                    host,
                    http_status: result.status,
                    failure_reason: `HTTP ${result.status}`,
                    last_crawled: Date.now()
                });
                continue;
            }

            // Parse & index
            try {
                const doc = parseDocument(Buffer.from(result.body), result.contentType, result.url);
                await this._indexDocument(crawl, task, doc, result, ctx.linkCtx);
                db.prepare(`UPDATE crawls SET pages_crawled = pages_crawled + 1, bytes_received = bytes_received + ? WHERE id = ?`)
                    .run(doc.contentLength || 0, crawl.id);
                this.stats.pagesCrawled++;
                this.stats.bytesReceived += doc.contentLength || 0;
            } catch (e) {
                ConcurrentLog.warn('CRAWLER', `Parse failed for ${task.url}: ${e.message}`);
                db.prepare(`UPDATE crawl_queue SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`).run(e.message, Date.now(), task.id);
                continue;
            }
            db.prepare(`UPDATE crawl_queue SET status = 'done', updated_at = ? WHERE id = ?`).run(Date.now(), task.id);
        }
    }

    _checkCrawlComplete(crawlId) {
        const db = getDB();
        const remaining = db.prepare(`SELECT COUNT(*) AS c FROM crawl_queue WHERE crawl_id = ? AND status IN ('pending','fetching')`).get(crawlId).c;
        const status = remaining === 0 ? 'finished' : 'running';
        db.prepare(`UPDATE crawls SET status = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?`).run(status, Date.now(), crawlId);
        return status;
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
                crawl_order, crawl_type, status, created_at, updated_at, initiator)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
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
            opts.initiator || 'admin'
        ).lastInsertRowid;
        // Insert seed URL into queue
        const urlHash = hashUrl(opts.baseUrl);
        db.prepare(`
            INSERT INTO crawl_queue(crawl_id, url, url_hash, depth, status, discovered_at, updated_at)
            VALUES (?, ?, ?, 0, 'pending', ?, ?)
        `).run(id, opts.baseUrl, urlHash, Date.now(), Date.now());
        eventLog('crawl.create', `Created crawl #${id} "${name}" url=${opts.baseUrl}`);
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

    pauseCrawl(id) {
        const db = getDB();
        db.prepare("UPDATE crawls SET status = 'paused' WHERE id = ?").run(id);
        eventLog('crawl.pause', `Paused crawl #${id}`);
    }

    resumeCrawl(id) {
        const db = getDB();
        db.prepare("UPDATE crawls SET status = 'running' WHERE id = ?").run(id);
        eventLog('crawl.resume', `Resumed crawl #${id}`);
    }

    deleteCrawl(id) {
        const db = getDB();
        db.prepare('DELETE FROM crawl_queue WHERE crawl_id = ?').run(id);
        db.prepare('DELETE FROM crawls WHERE id = ?').run(id);
        eventLog('crawl.delete', `Deleted crawl #${id}`);
    }

    crawlStats() {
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
        return {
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
            byStatus: { running, queued, finished, failed, paused },
            history
        };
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
