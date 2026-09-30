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
import { hashUrl, canonicalizeUrl } from '../db/urlStore.js';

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
// This is the *floor* for a public host; the real gap is adaptive — see
// _politenessFor() below.
const DEFAULT_POLITENESS_MS = 500;
// A LAN host answers in single-digit milliseconds and is explicitly
// ours to scan, so the polite thing is to get out of its way entirely.
const POLITENESS_LAN_MS = 100;
const POLITENESS_MIN_MS = 50;
const POLITENESS_MAX_MS = 10000;
// Politeness is proportional to how slow the origin actually is. A host
// answering in 250 ms gets the base gap; one taking 1 s (usually a soft
// rate limiter) gets 4×; a 20 ms host can take half.
const LATENCY_REFERENCE_MS = 250;
const LATENCY_FACTOR_MIN = 0.5;
const LATENCY_FACTOR_MAX = 4;
// Latency EMA smoothing, same alpha as change_rate.
const LATENCY_EMA_ALPHA = 0.3;
// Cool-off after an explicit "back off" signal (429 / 503).
const PENALTY_BASE_MS = 2000;
const PENALTY_MAX_MS = 60000;

// Retry policy: exponential backoff capped at 60s. Same shape as the
// legacy CrawlSwitchboard._computeBackoff so behaviour is consistent.
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 60000;
const DEFAULT_MAX_ATTEMPTS = 3;

// In-memory per-host scheduling state. This is the ONLY state we
// keep outside SQLite — losing it on restart just means we might hit
// a host twice in quick succession once, which is harmless.
const _lastFetchByHost = new Map();
const _hostState = new Map();

// Hosts in these ranges are on our own network. Mirrors isPrivateHost()
// in HTTPLoader.js — the politeness rule keys off the same definition
// the SSRF guard uses, so a host we are willing to crawl at 100 ms is
// exactly a host we are willing to crawl at all.
const LOCAL_HOST_RE = /^(?:localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1$|\[?::1\]?$|fc00?:|fd[0-9a-f]{2}:)/i;

function _isLocalHost(host) {
    if (!host) return false;
    return LOCAL_HOST_RE.test(host);
}

function _now() { return Date.now(); }

/**
 * Current politeness gap for a host, in ms. Three inputs, in priority
 * order:
 *
 *   1. Cool-off — a recent 429/503 outranks everything and decays
 *      geometrically until it expires.
 *   2. Scope — LAN hosts get POLITENESS_LAN_MS, public hosts get the
 *      caller's base gap.
 *   3. Observed latency — the gap scales with how slow the origin has
 *      been answering, so a struggling host is never hammered.
 */
function _politenessFor(host, baseMs = DEFAULT_POLITENESS_MS) {
    const rec = _hostState.get(host);
    const now = _now();
    if (rec && rec.penaltyUntil > now) {
        // Deliberately NOT clamped to POLITENESS_MAX_MS. That ceiling
        // exists to stop *our own* latency heuristic from being
        // unbounded; here we are relaying an explicit instruction from
        // the origin (Retry-After, or our own bounded geometric
        // backoff) and must not shorten it. Truncating a Retry-After
        // to 10s would have us hammering a host that asked for 30.
        return Math.max(0, rec.penaltyUntil - now);
    }
    const base = _isLocalHost(host) ? Math.min(POLITENESS_LAN_MS, baseMs) : baseMs;
    if (!rec || !(rec.latencyEma > 0)) {
        return Math.max(POLITENESS_MIN_MS, base);
    }
    const factor = Math.min(LATENCY_FACTOR_MAX, Math.max(LATENCY_FACTOR_MIN, rec.latencyEma / LATENCY_REFERENCE_MS));
    return Math.min(POLITENESS_MAX_MS, Math.max(POLITENESS_MIN_MS, Math.round(base * factor)));
}

/**
 * Fold one completed fetch back into the host's scheduling state. Called
 * by the worker after every request so the politeness gap tracks the
 * host's real behaviour instead of a fixed constant.
 *
 * @param {string} host
 * @param {{responseTime?: number, status?: number, error?: string, retryAfterMs?: number}} result
 */
function _observeHost(host, result = {}) {
    if (!host) return;
    const now = _now();
    let rec = _hostState.get(host);
    if (!rec) {
        rec = { latencyEma: 0, penaltyUntil: 0, penaltyCount: 0, fetches: 0 };
        _hostState.set(host, rec);
    }
    rec.fetches++;

    const rt = Number(result.responseTime);
    if (Number.isFinite(rt) && rt >= 0) {
        rec.latencyEma = rec.latencyEma > 0
            ? (1 - LATENCY_EMA_ALPHA) * rec.latencyEma + LATENCY_EMA_ALPHA * rt
            : rt;
    }

    // An explicit "you are going too fast" signal. Retry-After wins when
    // the server bothers to send one.
    const throttled = result.status === 429 || result.status === 503 || /429|too many requests|rate limit/i.test(result.error || '');
    if (throttled) {
        rec.penaltyCount = Math.min(10, rec.penaltyCount + 1);
        const backoff = Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0
            ? result.retryAfterMs
            : Math.min(PENALTY_MAX_MS, PENALTY_BASE_MS * Math.pow(2, rec.penaltyCount - 1));
        rec.penaltyUntil = now + backoff;
    } else if (result.status && result.status < 400) {
        // A clean fetch halves the cool-off: the host is happy again.
        rec.penaltyCount = 0;
        rec.penaltyUntil = 0;
    }
}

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
 * Normalise a URL for frontier storage. This only decides what goes in
 * the `url` column -- strip the fragment, let the URL parser drop
 * default ports. It deliberately does NOT lowercase the host or touch
 * query parameters, because the *hash* is computed from this string by
 * hashUrl(), which runs canonicalizeUrl() over it anyway; doing the same
 * work twice would only give us two places to keep in sync.
 *
 * So the dedup rules live in exactly one place, shared with the index:
 * `url` may carry utm_* and mixed-case hosts, but two URLs collide on
 * url_hash if and only if canonicalizeUrl() says they are the same page.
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

// How much a finished row is worth keeping when two rows turn out to be
// the same page. A page we actually fetched beats one that failed,
// which beats one we skipped on purpose, so 'done' wins. This is the
// same "never discard a real fetch" rule recrawl() follows -- a dedup
// pass must not quietly turn a crawled page back into a scheduled one.
const STATE_RANK = { done: 3, failed: 2, skipped: 1 };

// Pick the row that survives a merge. Exported for tests.
export function _pickWinner(members, canonicalHash) {
    // 1. A row that already carries the canonical hash, if the group has
    //    one: every future enqueue of this page will collide on it, so
    //    keeping it means the re-key step below never has to run.
    const alreadyCanonical = members.find(m => m.url_hash === canonicalHash);
    if (alreadyCanonical) return alreadyCanonical;
    // 2. Otherwise the most recently fetched row, so what survives
    //    carries the freshest etag / change_rate and the next scheduled
    //    recrawl is computed from the newest data. Ties break on
    //    priority and then on the lower id, so the outcome does not
    //    depend on scan order.
    return members.slice().sort((a, b) =>
        (b.last_fetched_at || 0) - (a.last_fetched_at || 0)
        || (b.priority || 0) - (a.priority || 0)
        || a.id - b.id
    )[0];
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
     * politeness: if the top-priority URL's host was fetched too
     * recently, we skip it and look at the next one. This is the
     * Mercator "back queue" behaviour, implemented with a single SQL
     * query + in-memory host state.
     *
     * The gap is not a constant — see _politenessFor(). A LAN host that
     * answers in 5 ms gets ~100 ms between requests; a public host that
     * has been taking 2 s gets seconds; a host that just answered 429 is
     * skipped entirely until its cool-off expires.
     *
     * The returned row carries `last_modified_header` / `etag` so the
     * worker can issue a conditional GET.
     *
     * @param {string} workerId  for logging only
     * @param {number} politenessMs  base gap for public hosts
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
            if (now - last < _politenessFor(row.host, politenessMs)) continue;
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
     * Report a completed fetch back into the per-host scheduling state so
     * the next politeness decision for this host reflects reality.
     */
    observeHost(host, result) {
        _observeHost(host, result);
    }

    /**
     * Live politeness snapshot for the dashboard. Shows the current gap
     * for the busiest pending hosts so a crawl that "feels slow" can be
     * diagnosed without reading logs.
     */
    politenessSnapshot(limit = 10) {
        const hosts = this.db.prepare(`
            SELECT host, COUNT(*) AS c FROM frontier
            WHERE state = 'pending'
            GROUP BY host ORDER BY c DESC LIMIT ?
        `).all(limit);
        return hosts.map(h => {
            const rec = _hostState.get(h.host);
            return {
                host: h.host,
                pending: h.c,
                local: _isLocalHost(h.host),
                latencyEmaMs: rec ? Math.round(rec.latencyEma) : null,
                gapMs: _politenessFor(h.host),
                coolingDown: rec ? rec.penaltyUntil > _now() : false
            };
        });
    }

    /**
     * Mark a URL as successfully fetched. Updates content_hash,
     * change_rate (EMA), and schedules the next recrawl based on the
     * observed change rate.
     *
     * A 304 (`result.notModified`) carries no body, so there is nothing
     * to hash: we keep the previous content_hash, count the fetch as
     * "no change", and refresh the HTTP validators. This is what makes
     * recrawls of stable pages nearly free.
     *
     * @param {string} urlHash
     * @param {{status: number, body?: Buffer, contentType?: string,
     *          notModified?: boolean, headers?: object}} result
     */
    complete(urlHash, result) {
        const now = _now();
        const row = this.db.prepare('SELECT * FROM frontier WHERE url_hash = ?').get(urlHash);
        if (!row) return;
        const notModified = result.notModified === true;
        // 304 → no body → keep the hash we already have. A full 200 →
        // hash the fresh body as usual.
        const newHash = notModified ? (row.content_hash || null) : _hashBody(result.body);
        const changed = (!notModified && row.content_hash && newHash && row.content_hash !== newHash) ? 1 : 0;
        // EMA with alpha=0.1: smooth over the last ~10 fetches.
        const oldRate = Number.isFinite(row.change_rate) ? row.change_rate : 0;
        const changeRate = 0.9 * oldRate + 0.1 * changed;
        const interval = _recrawlInterval(changeRate);
        // Replay the *exact* header values next time. A 304 never
        // carries fresh validators, so we keep what we had; a 200 that
        // has dropped them replaces them with NULL so we stop sending a
        // validator the origin no longer recognises.
        const headers = result.headers || {};
        const lastModifiedHeader = notModified
            ? (row.last_modified_header || null)
            : (headers['last-modified'] || null);
        const etag = notModified
            ? (row.etag || null)
            : (headers['etag'] || null);
        this.db.prepare(`
            UPDATE frontier
            SET state = 'done',
                last_fetched_at = ?,
                fetch_count = fetch_count + 1,
                last_status = ?,
                last_error = NULL,
                content_hash = ?,
                change_rate = ?,
                last_modified_header = ?,
                etag = ?,
                not_modified_count = not_modified_count + ?,
                next_fetch_at = ?,
                updated_at = ?
            WHERE url_hash = ?
        `).run(
            now, result.status || 0, newHash, changeRate,
            lastModifiedHeader, etag, notModified ? 1 : 0,
            now + interval, now, urlHash
        );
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
     * Resolve a 'crawl' scope to the host its base_url points at. The
     * frontier is a global queue with no crawl_id column -- that is
     * deliberate, a URL is a URL no matter which crawl found it -- so
     * "re-run this crawl" means "re-refresh the site this crawl started
     * from", which is the part a user actually expects.
     */
    hostsForCrawl(crawlId) {
        const row = this.db.prepare('SELECT base_url FROM crawls WHERE id = ?').get(crawlId);
        if (!row) return [];
        try {
            return [new URL(row.base_url).host];
        } catch (_) {
            return [];
        }
    }

    /**
     * Bulk-recrawl a slice of the frontier: "go refresh these URLs now".
     *
     * This is the engine behind both the manual recrawl API and the cron
     * schedules, and it is an UPDATE rather than a re-enqueue loop on
     * purpose. url_hash is UNIQUE, so a URL that two overlapping
     * schedules both target is still one row and one fetch -- the
     * "duplicates must not be counted twice" rule is enforced by the
     * schema instead of by a dedup pass we would have to keep writing
     * correctly.
     *
     * Scope picks the host filter (or none, for the whole frontier):
     *   - 'all-stale' : every host
     *   - 'host'      : one host, matched literally (with/without port)
     *   - 'crawl'     : the host of a past crawl's base_url
     *
     * `mode` decides whether staleness matters at all. 'stale' honours
     * next_fetch_at, so a page fetched an hour ago is left alone; 'all'
     * forces a refetch regardless, which is what a nightly "make sure this
     * site is current" schedule actually asks for.
     *
     * Rows already pending or in flight are never touched: re-arming a
     * pending row would double-count it against the queue, and resetting
     * a fetching row would have two workers download the same page.
     *
     * @param {{scope?: string, scopeValue?: string|number|null,
     *          mode?: string, priorityBoost?: number, limit?: number,
     *          dryRun?: boolean}} opts
     * @returns {{matched:number, changed:number, hosts:Array<{host:string,rows:number}>,
     *            limit:number, capped:boolean}}
     */
    recrawl(opts = {}) {
        const now = _now();
        const scope = opts.scope || 'all-stale';
        const mode = opts.mode === 'all' ? 'all' : 'stale';
        // A limit of 0 means "no cap", matching the documented meaning of the
        // recrawl_schedules.max_rows column. Treating it as a literal LIMIT 0
        // would silently turn an uncapped nightly refresh into a job that
        // queues nothing at all -- the most expensive-looking schedule in the
        // list doing literally no work. SQLite spells "no limit" as -1.
        const rawLimit = Number(opts.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : -1;
        // Reported back as 0, the same "uncapped" spelling the schedule table
        // uses, rather than leaking the SQL -1.
        const reportedLimit = limit < 0 ? 0 : limit;
        const boost = Number.isFinite(opts.priorityBoost) ? opts.priorityBoost : 20;

        let hosts = null;   // null = no host filter
        if (scope === 'host') {
            if (!opts.scopeValue) {
                return { matched: 0, changed: 0, hosts: [], limit: reportedLimit, uncapped: limit < 0, capped: false, error: 'host scope needs a host' };
            }
            hosts = [String(opts.scopeValue)];
        } else if (scope === 'crawl') {
            hosts = this.hostsForCrawl(Number(opts.scopeValue));
            if (!hosts.length) {
                return { matched: 0, changed: 0, hosts: [], limit: reportedLimit, uncapped: limit < 0, capped: false, error: 'crawl not found' };
            }
        }

        const where = ["state IN ('done','failed','skipped')"];
        const params = [];
        if (hosts && hosts.length) {
            where.push(`host IN (${hosts.map(() => '?').join(',')})`);
            params.push(...hosts);
        }
        if (mode === 'stale') {
            where.push('(next_fetch_at IS NULL OR next_fetch_at <= ?)');
            params.push(now);
        }
        const whereSql = where.join(' AND ');

        // Preview first: the user asked to refresh "the stale URLs", and
        // "how many is that" has to be answerable before committing 50k
        // rows to the queue. A bounded preview keeps that cheap even on a
        // frontier of millions.
        const perHost = this.db.prepare(`
            SELECT host, COUNT(*) AS rows FROM frontier
            WHERE ${whereSql}
            GROUP BY host ORDER BY rows DESC LIMIT 10
        `).all(...params);
        const matched = this.db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE ${whereSql}`).get(...params).c;
        if (opts.dryRun) {
            return { matched, changed: 0, hosts: perHost, limit: reportedLimit, uncapped: limit < 0, capped: false, preview: true };
        }

        // LIMIT guards one run from re-arming the entire frontier at once:
        // an "all-stale" schedule on a big deployment is meant to feed the
        // workers over hours, not to bury them under a single UPDATE. The
        // subquery picks the highest-priority rows so a capped run still
        // does the most valuable work first.
        const target = this.db.prepare(`
            SELECT id FROM frontier
            WHERE ${whereSql}
            ORDER BY priority DESC, last_fetched_at ASC
            LIMIT ?
        `).all(...params, limit);
        if (!target.length) {
            return { matched, changed: 0, hosts: perHost, limit: reportedLimit, uncapped: limit < 0, capped: false };
        }

        const ids = target.map(r => r.id);
        // Chunked because an uncapped run can hold far more ids than SQLite
        // will accept as bound parameters (the limit is 32766 on modern
        // builds, 999 on older ones) -- a single id IN (...) list would throw
        // "too many SQL variables" on exactly the large frontier an uncapped
        // schedule exists to handle.
        const CHUNK = 500;
        let changed = 0;
        for (let i = 0; i < ids.length; i += CHUNK) {
            const slice = ids.slice(i, i + CHUNK);
            changed += this.db.prepare(`
                UPDATE frontier
                SET state = 'pending',
                    priority = priority + ?,
                    next_fetch_at = ?,
                    updated_at = ?
                WHERE id IN (${slice.map(() => '?').join(',')})
            `).run(boost, now, now, ...slice).changes;
        }

        return {
            matched,
            changed,
            hosts: perHost,
            limit: reportedLimit,
            uncapped: limit < 0,
            capped: matched > changed
        };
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
        // Conditional-GET effectiveness. `withValidator` is how many
        // finished URLs we could have sent a conditional request for;
        // `notModified` is how many actually came back 304. A high ratio
        // means recrawls are costing headers instead of megabytes.
        const cache = this.db.prepare(`
            SELECT
                COUNT(*) AS fetched,
                SUM(CASE WHEN last_modified_header IS NOT NULL OR etag IS NOT NULL THEN 1 ELSE 0 END) AS withValidator,
                SUM(COALESCE(not_modified_count, 0)) AS notModified
            FROM frontier WHERE last_fetched_at IS NOT NULL
        `).get();
        return {
            total: Object.values(byState).reduce((a, b) => a + b, 0),
            byState,
            dueNow,
            topHosts,
            conditionalGet: {
                fetched: cache.fetched || 0,
                withValidator: cache.withValidator || 0,
                notModified: cache.notModified || 0
            }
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
                   last_error, last_status, change_rate, updated_at,
                   last_modified_header, etag, not_modified_count
            FROM frontier
            ${whereSql}
            ORDER BY priority DESC, id ASC
            LIMIT ? OFFSET ?
        `).all(...params, limit, offset);
        const total = this.db.prepare(`SELECT COUNT(*) AS c FROM frontier ${whereSql}`).get(...params).c;
        return { rows, total, limit, offset };
    }

    /**
     * Per-host row counts, for the "which sites do I want to refresh?"
     * picker. Counts are split by whether the row is currently refreshable
     * (done/failed/skipped) because that is the only set recrawl() can
     * act on -- showing a host as having 9000 URLs when only 3 of them can
     * be re-armed would make the preview number a lie.
     */
    hosts({ limit = 200, search = null } = {}) {
        const params = [];
        let where = '';
        if (search) { where = 'WHERE host LIKE ?'; params.push(`%${search}%`); }
        return this.db.prepare(`
            SELECT host,
                   COUNT(*) AS total,
                   SUM(CASE WHEN state IN ('done','failed','skipped') THEN 1 ELSE 0 END) AS refreshable,
                   SUM(CASE WHEN state = 'done' AND (next_fetch_at IS NULL OR next_fetch_at <= ?) THEN 1 ELSE 0 END) AS stale,
                   MAX(last_fetched_at) AS lastFetchedAt
            FROM frontier
            ${where}
            GROUP BY host
            ORDER BY total DESC, host ASC
            LIMIT ?
        `).all(Date.now(), ...params, limit);
    }

    /**
     * Collapse frontier rows that describe the same page.
     *
     * The UNIQUE index on url_hash already stops a *new* duplicate from
     * being inserted, because enqueue() hashes the canonical form. What
     * it cannot repair is rows written before canonicalisation existed:
     * those carry a raw-URL hash, so `https://Example.com/p`,
     * `https://example.com/p/` and `https://example.com/p?utm_source=news`
     * became three separate rows and are still three separate fetches --
     * one page holding three slots in the crawl budget, which is the
     * "it only crawls a little bit" complaint in its purest form. This
     * is the frontier-side twin of urlStore.dedupAll().
     *
     * Pending and in-flight rows are never candidates, so a group is
     * only merged once every one of its members has finished. Two
     * workers downloading the same page is a worse outcome than a
     * duplicate row, which is why there is no "probably safe" variant.
     *
     * `limit` bounds how many finished rows one pass looks at, the same
     * way it bounds recrawl(): this is a tool you re-run while the
     * crawler keeps working, not a stop-the-world rewrite. Pass 0 for no
     * cap, and read `capped` to find out whether any work remains.
     *
     * @param {{limit?: number, host?: string|null, dryRun?: boolean}} [opts]
     */
    dedupe({ limit = 20000, host = null, dryRun = false } = {}) {
        // 0 is the documented "no cap" spelling, the same one max_rows
        // and recrawl() use -- and it is not the same thing as an absent
        // value: a missing limit means "one bounded pass", while an
        // explicit null means "I really do want all of it". Number(null)
        // and Number('') are also 0, so those two have to be recognised
        // by identity or a sloppy {"limit": null} body would silently
        // turn a bounded cleanup into a full-table scan. Anything
        // non-numeric falls back to the default rather than to uncapped.
        const n = Number(limit);
        const explicitUncapped = limit === 0 || limit === null || limit === '';
        const rowLimit = explicitUncapped ? -1
            : (Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 20000);
        const reportedLimit = rowLimit < 0 ? 0 : rowLimit;

        const where = ["state IN ('done','failed','skipped')"];
        const params = [];
        if (host) { where.push('host = ?'); params.push(String(host)); }

        // Re-hash on the fly instead of grouping by the stored url_hash.
        // That column is exactly what is stale about these rows -- they
        // are duplicates *because* their hash predates canonicalisation
        // -- so grouping by it would drop each one into its own bucket
        // and cheerfully report that there is nothing to clean.
        const rows = this.db.prepare(`
            SELECT id, url, url_hash, host, state, depth, priority,
                   fail_count, fetch_count, discovered_at, next_fetch_at,
                   last_fetched_at, last_error, last_status, change_rate,
                   etag, last_modified_header, not_modified_count
            FROM frontier
            WHERE ${where.join(' AND ')}
            ORDER BY id ASC
            LIMIT ?
        `).all(...params, rowLimit);

        const buckets = new Map();
        for (const r of rows) {
            const key = hashUrl(r.url);
            const bucket = buckets.get(key);
            if (bucket) bucket.push(r);
            else buckets.set(key, [r]);
        }

        // Largest group first: it has the most to gain, and in a preview
        // it is the one worth showing at the top.
        const groups = [...buckets.entries()]
            .filter(([, members]) => members.length > 1)
            .sort((a, b) => b[1].length - a[1].length);

        // Plan every merge before touching the database, so a dry run and
        // a real run are literally the same decisions and cannot drift
        // apart as these rules get edited.
        const plan = [];
        let duplicates = 0;
        let conflicts = 0;
        for (const [canonicalHash, members] of groups) {
            const winner = _pickWinner(members, canonicalHash);
            const losers = members.filter(m => m.id !== winner.id);
            // A row the scan skipped -- pending or in flight -- can still
            // own the canonical hash. Re-keying the winner into it would
            // violate the UNIQUE index and abort the whole transaction,
            // taking every other planned merge down with it.
            const rekey = winner.url_hash !== canonicalHash;
            if (rekey && this.db.prepare(
                'SELECT id FROM frontier WHERE url_hash = ? AND id <> ?'
            ).get(canonicalHash, winner.id)) {
                conflicts++;
                continue;
            }
            duplicates += losers.length;
            plan.push({ winner, losers, canonicalHash, rekey });
        }

        // Fold each loser's history onto the winner instead of discarding
        // it. `newest` decides the fields that describe one particular
        // fetch (etag, status, change rate): taking them from the most
        // recent row keeps the conditional-GET path working, and falling
        // back to any non-null value means losing a merge does not cost
        // us the validator that would have saved the next download.
        const foldOnto = (winner, losers) => {
            const all = losers.concat(winner);
            const newest = all.reduce((best, r) =>
                (r.last_fetched_at || 0) > (best.last_fetched_at || 0) ? r : best, winner);
            const nonNull = (col) => {
                const v = newest[col];
                if (v !== null && v !== undefined) return v;
                for (const r of all) if (r[col] !== null && r[col] !== undefined) return r[col];
                return null;
            };
            // Reduced rather than spread, because a group can be as
            // large as `limit` and Math.min(...vals) would blow the
            // argument limit on exactly the uncapped pass meant to handle
            // the big mess.
            const pick = (col, better) => all.reduce((acc, r) => {
                const v = r[col];
                if (v === null || v === undefined) return acc;
                return (acc === null || better(v, acc)) ? v : acc;
            }, null);
            const min = (a, b) => a < b;
            const max = (a, b) => a > b;
            return {
                // Highest-value state wins rather than "whatever the
                // winner had", so folding a stale 'skipped' row into a
                // 'done' one cannot downgrade a page we already have.
                state: all.reduce((best, r) =>
                    (STATE_RANK[r.state] || 0) > (STATE_RANK[best] || 0) ? r.state : best, winner.state),
                // Two discoveries of one page should not average into a
                // less interesting one, so priority takes the high side.
                priority: pick('priority', max) ?? 0,
                // ...but the shallowest and the earliest-queued copies
                // are the ones that deserve the slot, and they are the
                // ones whose schedule has been waiting longest.
                depth: pick('depth', min) ?? 0,
                discovered_at: pick('discovered_at', min),
                next_fetch_at: pick('next_fetch_at', min),
                last_fetched_at: pick('last_fetched_at', max),
                fetch_count: pick('fetch_count', max) ?? 0,
                fail_count: pick('fail_count', max) ?? 0,
                change_rate: nonNull('change_rate'),
                last_status: nonNull('last_status'),
                last_error: nonNull('last_error'),
                etag: nonNull('etag'),
                last_modified_header: nonNull('last_modified_header'),
                // MAX, never the sum: this counts conditional GETs that
                // really did save a download, and adding two rows'
                // totals for one page would report savings that never
                // happened.
                not_modified_count: pick('not_modified_count', max) ?? 0
            };
        };

        const summary = {
            scanned: rows.length,
            groups: plan.length,
            duplicates,
            rehashed: plan.filter(p => p.rekey).length,
            conflicts,
            hosts: [...new Set(plan.map(p => p.winner.host))].slice(0, 10),
            limit: reportedLimit,
            uncapped: rowLimit < 0,
            // A pass can only speak about the rows it read, so a scan that
            // stopped at the limit may be hiding more duplicates behind
            // it. Reporting "nothing left" here would make a capped run
            // indistinguishable from a finished one.
            capped: rowLimit > 0 && rows.length >= rowLimit,
            preview: !!dryRun,
            removed: 0
        };
        if (dryRun) {
            return { ...summary, samples: this._dedupeSamples(plan) };
        }

        let removed = 0;
        const tx = this.db.transaction(() => {
            for (const p of plan) {
                const m = foldOnto(p.winner, p.losers);
                if (p.rekey) {
                    this.db.prepare('UPDATE frontier SET url_hash = ? WHERE id = ?')
                        .run(p.canonicalHash, p.winner.id);
                }
                this.db.prepare(`
                    UPDATE frontier SET
                        state = ?, priority = ?, depth = ?, discovered_at = ?,
                        next_fetch_at = ?, last_fetched_at = ?,
                        fetch_count = ?, fail_count = ?, change_rate = ?,
                        last_status = ?, last_error = ?, etag = ?,
                        last_modified_header = ?, not_modified_count = ?,
                        updated_at = ?
                    WHERE id = ?
                `).run(m.state, m.priority, m.depth, m.discovered_at,
                    m.next_fetch_at, m.last_fetched_at, m.fetch_count,
                    m.fail_count, m.change_rate, m.last_status, m.last_error,
                    m.etag, m.last_modified_header, m.not_modified_count,
                    _now(), p.winner.id);

                const loserIds = p.losers.map(l => l.id);
                // Chunked for the same reason recrawl() chunks its
                // UPDATE: SQLite caps bound parameters per statement, and
                // one uncapped pass can hold more ids than that.
                for (let i = 0; i < loserIds.length; i += 500) {
                    const slice = loserIds.slice(i, i + 500);
                    removed += this.db.prepare(
                        `DELETE FROM frontier WHERE id IN (${slice.map(() => '?').join(',')})`
                    ).run(...slice).changes;
                }
            }
        });
        tx();
        if (removed > 0) {
            ConcurrentLog.info('FRONTIER',
                `Dedupe removed ${removed} duplicate row(s) across ${plan.length} group(s)`);
        }
        return { ...summary, removed, samples: this._dedupeSamples(plan) };
    }

    /** A few example merges for the UI, so a preview shows real URLs. */
    _dedupeSamples(plan) {
        return plan.slice(0, 5).map(p => ({
            canonicalUrl: canonicalizeUrl(p.winner.url),
            canonicalHash: p.canonicalHash,
            kept: p.winner.url,
            removed: p.losers.length,
            rows: p.losers.map(l => ({ id: l.id, url: l.url, state: l.state }))
        }));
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
export {
    _normaliseUrl, _recrawlInterval, _computeBackoff, _politenessFor,
    _observeHost, _isLocalHost, PRIORITY
};
