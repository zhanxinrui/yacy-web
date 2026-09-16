// src/crawler/Frontier.js
// Global URL frontier — Mercator / Googlebot style scheduling queue.
//
// Replaces the per-crawl `crawl_queue` semantics with a single global
// queue. Every discovery source (LAN scan, sitemap, link harvest, JS
// extraction, manual submit, recrawl scheduler) feeds URLs into this
// table; the FrontierWorker pool pulls from it ordered by priority and
// per-host politeness.
//
// Key properties:
//   - url_hash UNIQUE → a URL is only ever queued once. Re-enqueue
//     just bumps its priority (we keep MAX).
//   - priority is computed at enqueue time from the discovery source
//     and depth. Recrawl adds change_rate as a freshness signal.
//   - next_fetch_at is the only scheduling gate. Workers filter on
//     state='pending' AND (next_fetch_at IS NULL OR next_fetch_at<=now).
//   - Per-host politeness is enforced in-memory (Map<host, lastFetchAt>)
//     so we never open two simultaneous connections to the same host.
//   - change_rate is an EMA updated on every successful fetch. It
//     drives the recrawl interval: high change → 1h, low → 24h.
import crypto from 'crypto';
import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { hashUrl } from '../db/urlStore.js';

// Priority bands by discovery source. Higher = crawled sooner.
const PRIORITY = {
    manual: 100,
    sitemap: 90,
    api: 85,
    'dir-bust': 70,
    vhost: 60,
    feed: 55,
    link: 50,           // subtracted by depth*5 at enqueue time
    'lan-scan': 45,
    'js-link': 40,
    recrawl: 30         // added change_rate*40 at enqueue time
};

// Recrawl intervals by change_rate bucket. A URL whose content never
// changes gets re-fetched weekly; one that changes every time gets
// re-fetched hourly.
const RECRAWL_HIGH_MS = 60 * 60 * 1000;          // 1h
const RECRAWL_MID_MS = 6 * 60 * 60 * 1000;       // 6h
const RECRAWL_LOW_MS = 24 * 60 * 60 * 1000;      // 24h
const RECRAWL_NEVER_MS = 7 * 24 * 60 * 60 * 1000; // 7d

// Per-host politeness. We never open two simultaneous connections to
// the same host, and we wait at least this long between requests.
const DEFAULT_POLITENESS_MS = 1000;

// Retry policy: exponential backoff capped at 60s. Same shape as the
// legacy CrawlSwitchboard._computeBackoff so behaviour is consistent.
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 60000;
const DEFAULT_MAX_ATTEMPTS = 3;

// In-memory per-host last-fetch timestamps. This is the ONLY state we
// keep outside SQLite — losing it on restart just means we might hit
// a host twice in quick succession once, which is harmless.
const _lastFetchByHost = new Map();

function _now() { return Date.now(); }

function _hashBody(buf) {
    if (!buf) return null;
    return crypto.createHash('sha1').update(buf).digest('hex');
}

function _computeBackoff(attempts, maxMs = RETRY_MAX_MS) {
    const n = Math.max(0, attempts - 1);
    return Math.min(maxMs, RETRY_BASE_MS * Math.pow(2, n));
}

function _recrawlInterval(changeRate) {
    const cr = Number.isFinite(changeRate) ? changeRate : 0;
    if (cr >= 0.7) return RECRAWL_HIGH_MS;
    if (cr >= 0.3) return RECRAWL_MID_MS;
    if (cr > 0) return RECRAWL_LOW_MS;
    return RECRAWL_NEVER_MS;
}

/**
 * Normalise a URL for frontier storage. We only do the bare minimum:
 *   - parse + re-serialise to strip default ports
 *   - lowercase scheme + host
 *   - drop fragment
 * We deliberately do NOT sort query params or strip utm_* — those
 * are the caller's job (see urlStore.upsertUrl).
 */
function _normaliseUrl(url) {
    try {
        const u = new URL(url);
        u.hash = '';
        return u.toString();
    } catch (_) {
        return null;
    }
}

export class Frontier {
    constructor() {
        this.db = getDB();
    }

    /**
     * Enqueue a URL. If it already exists we bump priority (keeping
     * the MAX) and update next_fetch_at only if the row is currently
     * 'pending' — we never resurrect a 'done' row just because it was
     * re-discovered. The recrawl scheduler handles that.
     *
     * @param {string} url
     * @param {{depth?: number, priority?: number, discoveredVia?: string,
     *          referrer?: string, nextFetchAt?: number}} [opts]
     * @returns {{inserted: boolean, urlHash: string, priority: number}}
     */
    enqueue(url, opts = {}) {
        const norm = _normaliseUrl(url);
        if (!norm) return { inserted: false, urlHash: null, priority: 0 };
        const urlHash = hashUrl(norm);
        const now = _now();
        let host = '';
        let scheme = null;
        let port = null;
        try {
            const u = new URL(norm);
            host = u.host;
            scheme = u.protocol.slice(0, -1);
            port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
        } catch (_) { /* ignore */ }

        const via = opts.discoveredVia || 'manual';
        const basePriority = Number.isFinite(opts.priority)
            ? opts.priority
            : (PRIORITY[via] ?? PRIORITY.manual);
        // Depth penalty: each hop away from the seed costs 5 priority.
        // This is the Mercator "front queue" bias — shallow pages first.
        const depth = Number.isFinite(opts.depth) ? opts.depth : 0;
        const priority = Math.max(0, basePriority - depth * 5);

        const nextFetchAt = Number.isFinite(opts.nextFetchAt) ? opts.nextFetchAt : null;

        const stmt = this.db.prepare(`
            INSERT INTO frontier(
                url, url_hash, host, scheme, port, depth, priority,
                state, discovered_via, referrer, discovered_at,
                next_fetch_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
            ON CONFLICT(url_hash) DO UPDATE SET
                priority = MAX(frontier.priority, excluded.priority),
                -- Only bump next_fetch_at if the row is still pending;
                -- done/failed rows are handled by the recrawl scheduler.
                next_fetch_at = CASE
                    WHEN frontier.state = 'pending' THEN COALESCE(excluded.next_fetch_at, frontier.next_fetch_at)
                    ELSE frontier.next_fetch_at
                END,
                updated_at = excluded.updated_at
        `);
        const info = stmt.run(
            norm, urlHash, host, scheme, port, depth, priority,
            via, opts.referrer || null, now, nextFetchAt, now
        );
        return { inserted: info.changes > 0, urlHash, priority };
    }

    /**
     * Pull the next eligible URL for a worker. Respects per-host
     * politeness: if the top-priority URL's host was fetched <1s ago,
     * we skip it and look at the next one. This is the Mercator
     * "back queue" behaviour, implemented with a single SQL query +
     * in-memory timestamp map.
     *
     * @param {string} workerId  for logging only
     * @param {number} politenessMs  per-host minimum gap
     * @returns {object|null}  frontier row, or null if nothing eligible
     */
    next(workerId = 'worker', politenessMs = DEFAULT_POLITENESS_MS) {
        const now = _now();
        // Fetch a small batch of candidates so we can skip hosts that
        // are still within their politeness window. 50 is arbitrary
        // but keeps the query fast even with 100k+ pending rows.
        const candidates = this.db.prepare(`
            SELECT * FROM frontier
            WHERE state = 'pending'
              AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
            ORDER BY priority DESC, id ASC
            LIMIT 50
        `).all(now);
        if (!candidates.length) return null;

        for (const row of candidates) {
            const last = _lastFetchByHost.get(row.host) || 0;
            if (now - last < politenessMs) continue;
            // Atomically claim the row. If another worker beat us to
            // it, changes=0 and we keep looking.
            const claim = this.db.prepare(`
                UPDATE frontier
                SET state = 'fetching', updated_at = ?
                WHERE id = ? AND state = 'pending'
            `).run(now, row.id);
            if (claim.changes === 0) continue;
            _lastFetchByHost.set(row.host, now);
            return row;
        }
        return null;
    }

    /**
     * Mark a URL as successfully fetched. Updates content_hash,
     * change_rate (EMA), and schedules the next recrawl based on the
     * observed change rate.
     *
     * @param {string} urlHash
     * @param {{status: number, body?: Buffer, contentType?: string}} result
     */
    complete(urlHash, result) {
        const now = _now();
        const row = this.db.prepare('SELECT * FROM frontier WHERE url_hash = ?').get(urlHash);
        if (!row) return;
        const newHash = _hashBody(result.body);
        const changed = row.content_hash && newHash && row.content_hash !== newHash ? 1 : 0;
        // EMA with alpha=0.1: smooth over the last ~10 fetches.
        const oldRate = Number.isFinite(row.change_rate) ? row.change_rate : 0;
        const changeRate = 0.9 * oldRate + 0.1 * changed;
        const interval = _recrawlInterval(changeRate);
        this.db.prepare(`
            UPDATE frontier
            SET state = 'done',
                last_fetched_at = ?,
                fetch_count = fetch_count + 1,
                last_status = ?,
                last_error = NULL,
                content_hash = ?,
                change_rate = ?,
                next_fetch_at = ?,
                updated_at = ?
            WHERE url_hash = ?
        `).run(now, result.status || 0, newHash, changeRate, now + interval, now, urlHash);
    }

    /**
     * Mark a URL as failed. If retryable and attempts remain, schedule
     * an exponential-backoff retry; otherwise mark permanently failed.
     *
     * @param {string} urlHash
     * @param {string} error
     * @param {boolean} retryable
     * @param {number} maxAttempts
     */
    fail(urlHash, error, retryable, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
        const now = _now();
        const row = this.db.prepare('SELECT * FROM frontier WHERE url_hash = ?').get(urlHash);
        if (!row) return;
        const attempts = (row.fail_count || 0) + 1;
        if (retryable && attempts < maxAttempts) {
            const backoff = _computeBackoff(attempts);
            this.db.prepare(`
                UPDATE frontier
                SET state = 'pending',
                    fail_count = ?,
                    last_error = ?,
                    next_fetch_at = ?,
                    updated_at = ?
                WHERE url_hash = ?
            `).run(attempts, error, now + backoff, now, urlHash);
            ConcurrentLog.fine('FRONTIER',
                `Retry ${attempts}/${maxAttempts} for ${row.url} in ${backoff}ms (${error})`);
        } else {
            this.db.prepare(`
                UPDATE frontier
                SET state = 'failed',
                    fail_count = ?,
                    last_error = ?,
                    updated_at = ?
                WHERE url_hash = ?
            `).run(attempts, error, now, urlHash);
        }
    }

    /**
     * Force a URL back to pending for immediate recrawl. Used by the
     * "recrawl now" button and by the RecrawlScheduler.
     */
    scheduleRecrawl(urlHash, priorityBoost = 0) {
        const now = _now();
        const row = this.db.prepare('SELECT * FROM frontier WHERE url_hash = ?').get(urlHash);
        if (!row) return false;
        const newPriority = (row.priority || 0) + priorityBoost;
        this.db.prepare(`
            UPDATE frontier
            SET state = 'pending', next_fetch_at = ?, priority = ?, updated_at = ?
            WHERE url_hash = ?
        `).run(now, newPriority, now, urlHash);
        return true;
    }

    /**
     * Global stats for the UI dashboard.
     */
    stats() {
        const byState = {};
        for (const r of this.db.prepare('SELECT state, COUNT(*) AS c FROM frontier GROUP BY state').all()) {
            byState[r.state] = r.c;
        }
        const topHosts = this.db.prepare(`
            SELECT host, COUNT(*) AS c FROM frontier
            WHERE state = 'pending'
            GROUP BY host ORDER BY c DESC LIMIT 10
        `).all();
        const dueNow = this.db.prepare(`
            SELECT COUNT(*) AS c FROM frontier
            WHERE state = 'pending' AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
        `).get(_now()).c;
        return {
            total: Object.values(byState).reduce((a, b) => a + b, 0),
            byState,
            dueNow,
            topHosts
        };
    }

    /**
     * Paginated queue listing for the UI.
     */
    list({ state = null, host = null, via = null, limit = 50, offset = 0 } = {}) {
        const where = [];
        const params = [];
        if (state) { where.push('state = ?'); params.push(state); }
        if (host) { where.push('host = ?'); params.push(host); }
        if (via) { where.push('discovered_via = ?'); params.push(via); }
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const rows = this.db.prepare(`
            SELECT id, url, url_hash, host, scheme, port, depth, priority,
                   state, discovered_via, referrer, discovered_at,
                   next_fetch_at, last_fetched_at, fetch_count, fail_count,
                   last_error, last_status, change_rate, updated_at
            FROM frontier
            ${whereSql}
            ORDER BY priority DESC, id ASC
            LIMIT ? OFFSET ?
        `).all(...params, limit, offset);
        const total = this.db.prepare(`SELECT COUNT(*) AS c FROM frontier ${whereSql}`).get(...params).c;
        return { rows, total, limit, offset };
    }

    /**
     * Remove a URL from the frontier. Does NOT delete the indexed
     * document — use urlStore.deleteUrl for that.
     */
    remove(urlHash) {
        return this.db.prepare('DELETE FROM frontier WHERE url_hash = ?').run(urlHash).changes;
    }

    /**
     * Reset stale 'fetching' rows back to 'pending'. Called by the
     * watchdog every 30s. A row is stale if it entered 'fetching'
     * more than `stallMs` ago and never came back.
     */
    recoverStaleFetching(stallMs = 90000) {
        const cutoff = _now() - stallMs;
        const recovered = this.db.prepare(`
            UPDATE frontier
            SET state = 'pending',
                fail_count = fail_count + 1,
                last_error = COALESCE(last_error, 'stalled_recovered'),
                next_fetch_at = ?,
                updated_at = ?
            WHERE state = 'fetching' AND updated_at < ?
        `).run(_now() + 5000, _now(), cutoff);
        if (recovered.changes > 0) {
            ConcurrentLog.warn('FRONTIER',
                `Recovered ${recovered.changes} stale fetching row(s) back to pending`);
        }
        return recovered.changes;
    }
}

let _frontier = null;
export function getFrontier() {
    if (!_frontier) _frontier = new Frontier();
    return _frontier;
}

// Exported for tests
export { _normaliseUrl, _recrawlInterval, _computeBackoff, PRIORITY };
