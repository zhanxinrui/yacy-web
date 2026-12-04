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
import { isCrawlBlocked } from './crawlControl.js';
import { isIpBlocked } from '../data/ipBlacklist.js';
import { isBlacklisted } from '../data/Blacklist.js';

// Priority bands by discovery source. Higher = crawled sooner.
const PRIORITY = {
    manual: 100,
    sitemap: 90,
    'site-probe': 85,  // our own root probe for a host we just discovered
    api: 85,
    'dir-bust': 70,
    'mdns': 70,          // the host advertised itself as speaking HTTP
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

// URLs refused by a deny list, counted rather than just dropped: a silent
// skip is indistinguishable from a bug ("I added the range, why is nothing
// happening?"), and the crawl stats are the only place the UI can surface
// that the rule took effect. Two counters because the two lists answer for
// different targets: an address range and a URL pattern can name the same
// host and a user removing one still seeing the count has to know which.
const _denyStats = { ipBlacklisted: 0, urlBlacklisted: 0 };

// How far ahead a candidate we are choosing not to fetch right now is
// pushed in time. next() reads a fixed window -- ORDER BY priority DESC,
// id ASC LIMIT SITE_CANDIDATE_WINDOW -- so a row that is skipped on every
// call holds a window slot on every call. Ten thousand URLs under one
// newly-added blacklist entry would therefore keep next() returning null
// while eligible rows sat one slot outside the window: the crawler looks
// idle, not blocked, and nothing in the stats says why.
//
// Pushing `next_fetch_at` forward takes the skipped row out of the time
// filter instead, so the window fills with work that can be done. The row
// stays 'pending' and only its eligibility time moves -- lifting a pause or
// deleting a rule makes it fetchable again with no repair step for the user
// to run, just up to this much later. resumeCrawl() re-arms the rows its
// own task owns, so a pause the operator ends by hand does not wait.
const CANDIDATE_DEFER_MS = 60000;

// ---- Site budgeting (the scheduling unit above the frontier) ----
//
// next() is a flat URL queue: ORDER BY priority DESC, id ASC. One
// link-harvest pass drops ~500 same-host URLs with consecutive ids,
// so they occupy the whole head of the candidate window and every
// worker piles onto that one site while everything else starves.
// Wide coverage and fast refresh are therefore not a tuning problem
// but a structural one, and the fix is a budget at the *site* level.
//
// These four numbers are the whole mechanism:
//   - a new host gets a small budget, so we find out whether it is
//     reachable and what it is about before spending on it;
//   - a host that survives its first budget graduates to the mature
//     budget;
//   - a host that ran out of budget is not dropped, it is *starved*,
//     and starvation buys it a priority boost capped at
//     STARVATION_BOOST so a big site can never win forever.
const SITE_BUDGET_NEW = 30;
const SITE_BUDGET_MATURE = 500;
const STARVATION_BOOST = 15;
const STARVATION_STEP = 3;      // boost gained per starved round
// Candidate window for next(). Larger than a single worker's needs on
// purpose: the per-site quota below rejects a good share of the window,
// and a window of 50 could not refill a slot once 50 rows of one busy
// site were rejected.
const SITE_CANDIDATE_WINDOW = 200;
// Starvation is written back to `sites` this rarely — it changes by at
// most one per round, so per-skip writes would be pure write
// amplification on the hot path.
const STARVE_FLUSH_EVERY = 5;

// ---- Frontier capacity ----
//
// Every discovery source feeds this table at once — LAN scan, sitemap,
// link harvest, JS extraction, directory busting — and it is consumed by
// a fixed pool of politeness-limited workers. Nothing reconciles the two
// sides, so a site that advertises a million URLs, or a bust that keeps
// finding new paths, queues a million rows and gets a few hundred fetches
// an hour. That is what grew this queue to 83 million pending rows / 28 GB
// and turned every launch into a multi-minute table scan.
//
// So cap it. Over the cap, the lowest-value pending rows are shed
// outright. Only `pending` rows are eligible — never `fetching`, `done` or
// `failed` — so this cannot cancel in-flight work or erase history. What
// gets dropped is by construction the tail of the queue that the crawler
// had no near-term plan to reach anyway, and anything that still matters
// is re-queued by the same discovery source that put it there.
//
// The check counts pending rows only once every PENDING_PROBE_EVERY
// enqueues. That count is a range scan of an index with millions of
// entries: acceptable once per interval, ruinous per URL. The cost of
// not knowing the exact number is bounded overshoot of at most
// PENDING_PROBE_EVERY rows, which the next shed absorbs.
const DEFAULT_MAX_PENDING_URLS = 2000000;
const PENDING_PROBE_EVERY = 20000;
// Smallest shed, and the most passes one probe will make. The batch
// stretches when the queue is far over the cap so that convergence takes
// a handful of statements instead of thousands — an 83M-row overshoot at
// the floor size would need 3,000 round trips, each re-walking the same
// index range.
const PENDING_SHED_BATCH = 100000;
const PENDING_SHED_MAX_PASSES = 32;

// Enqueues seen since the last real count. Reset by the probe itself.
let _pendingProbes = 0;

// Per-host budget state, cached so next() never queries `sites`. This
// is a cache, not the source of truth: `sites` holds the durable copy
// and rehydrates this map on a miss, so a restart costs one query per
// host actually served rather than a lost budget.
const _siteRound = new Map();
// Hosts we have already issued a root probe for. registerSite() runs
// from inside enqueue(), so without this the "probe new hosts" step
// would recurse through enqueue() -> registerSite() -> enqueue().
const _probeIssued = new Set();
// Monotonic quota round. Bumped by resetSiteBudgets(); a row whose
// quota_round_no is behind it has a stale pages_fetched and reads as 0.
let _currentRound = 0;

// Overridable by AutoDiscovery from yacy.conf so the operator can tune
// budgets without a code change. Defaults are the numbers above.
//
// maxPendingUrls is in the literal, not only in setExploreConfig()'s
// fallback, because those two are not the same thing. setExploreConfig
// runs when AutoDiscovery's first tick lands, and that tick sits 30s
// behind startup by design -- so a literal without the key leaves `cap`
// undefined for the whole boot window, `cap > 0` is false, and the queue
// is uncapped exactly while every discovery source is refilling it. A
// default that only exists on the path that eventually overwrites it
// is not a default.
let _exploreCfg = {
    siteBudgetNew: SITE_BUDGET_NEW,
    siteBudgetMature: SITE_BUDGET_MATURE,
    starvationBoost: STARVATION_BOOST,
    maxPendingUrls: DEFAULT_MAX_PENDING_URLS
};

// Hosts in these ranges are on our own network. Mirrors isPrivateHost()
// in HTTPLoader.js — the politeness rule keys off the same definition
// the SSRF guard uses, so a host we are willing to crawl at 100 ms is
// exactly a host we are willing to crawl at all.
const LOCAL_HOST_RE = /^(?:localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1$|\[?::1\]?$|fc00?:|fd[0-9a-f]{2}:)/i;

function _isLocalHost(host) {
    if (!host) return false;
    return LOCAL_HOST_RE.test(host);
}

/**
 * Effective-priority boost earned by a host that kept getting skipped
 * for quota. Capped, and it only ever *adds* — a starved host rises to
 * the top of its band, it never outranks an explicit manual submit.
 */
function _starvationBoost(host) {
    const st = _siteRound.get(host);
    if (!st || !st.starved) return 0;
    return Math.min(_exploreCfg.starvationBoost, st.starved * STARVATION_STEP);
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
     *          referrer?: string, nextFetchAt?: number, crawlId?: number}} [opts]
     * @returns {{inserted: boolean, urlHash: string, priority: number}}
     */
    enqueue(url, opts = {}) {
        const norm = _normaliseUrl(url);
        if (!norm) return { inserted: false, urlHash: null, priority: 0 };
        // Make room before claiming a site: the shed has to run before the
        // INSERT, or the very first rows over the cap survive the probe
        // and only get culled on the next pass.
        this._enforcePendingCap();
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

        // Deny list, before anything else touches the database. A denied
        // address must never reach the frontier at all: once a row is
        // there it competes for a worker slot, a site budget and a
        // politeness slot, and every one of those is work we would be
        // spending on a host the operator has ruled out.
        //
        // Checked on the literal host only. A hostname is NOT resolved
        // here — see inspectHost() in data/ipBlacklist.js for why that
        // trade is worth making — and names are covered by the URL-regex
        // table instead.
        if (isIpBlocked(host)) {
            _denyStats.ipBlacklisted++;
            return {
                inserted: false,
                urlHash: null,
                priority: 0,
                reason: 'ip_blacklisted',
                host
            };
        }
        // The URL-pattern list, on the normalised URL, immediately after.
        // This is the half that covers what the CIDR list structurally
        // cannot: hostnames. Refusing to resolve a domain at enqueue time
        // is only safe because a name can still be ruled out here, so the
        // two checks are one feature and not two.
        //
        // Cheap now that isBlacklisted() serves precompiled patterns from
        // a cache and short-circuits on an empty table; that change exists
        // to make this line possible, not the other way round.
        if (isBlacklisted(norm)) {
            _denyStats.urlBlacklisted++;
            return {
                inserted: false,
                urlHash: null,
                priority: 0,
                reason: 'url_blacklisted',
                host
            };
        }

        const via = opts.discoveredVia || 'manual';
        const basePriority = Number.isFinite(opts.priority)
            ? opts.priority
            : (PRIORITY[via] ?? PRIORITY.manual);
        // Depth penalty: each hop away from the seed costs 5 priority.
        // This is the Mercator "front queue" bias — shallow pages first.
        const depth = Number.isFinite(opts.depth) ? opts.depth : 0;
        const priority = Math.max(0, basePriority - depth * 5);

        const nextFetchAt = Number.isFinite(opts.nextFetchAt) ? opts.nextFetchAt : null;

        // Owning task. A crawl's seed and everything we later discover
        // on its behalf carry its id, which is what lets pause/stop hold
        // back exactly that task's rows in next(). Rows seeded by the
        // scheduler itself (LAN scan, sitemap, feed) stay NULL and are
        // never held back — they belong to no task to pause.
        const crawlId = Number.isFinite(opts.crawlId) && opts.crawlId > 0
            ? Math.floor(opts.crawlId)
            : null;

        // Any host we are about to queue a URL for becomes a *site* —
        // the unit the scheduler budgets. This is what turns a flat
        // URL queue into a crawl that can be wide as well as fast: the
        // cross-host link from page A to host B is no longer just
        // another row, it is a new site that gets its own budget and,
        // if it is brand new, its own root probe.
        if (host && !_siteRound.has(host)) {
            this.registerSite(host, { source: via, scheme, port });
        }

        const stmt = this.db.prepare(`
            INSERT INTO frontier(
                url, url_hash, host, scheme, port, depth, priority,
                state, discovered_via, referrer, discovered_at,
                next_fetch_at, crawl_id, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
            ON CONFLICT(url_hash) DO UPDATE SET
                priority = MAX(frontier.priority, excluded.priority),
                -- Only bump next_fetch_at if the row is still pending;
                -- done/failed rows are handled by the recrawl scheduler.
                next_fetch_at = CASE
                    WHEN frontier.state = 'pending' THEN COALESCE(excluded.next_fetch_at, frontier.next_fetch_at)
                    ELSE frontier.next_fetch_at
                END,
                -- Claim ownership if we do not have it yet, but never
                -- overwrite an existing owner: the same URL reached from
                -- two crawls belongs to whichever got there first, and
                -- re-pointing it would make one task's pause stop
                -- holding back rows the other task is still waiting on.
                crawl_id = COALESCE(frontier.crawl_id, excluded.crawl_id),
                updated_at = excluded.updated_at
        `);
        const info = stmt.run(
            norm, urlHash, host, scheme, port, depth, priority,
            via, opts.referrer || null, now, nextFetchAt, crawlId, now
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
        // Fetch a window of candidates so we can skip rows that are
        // still within their politeness window or over their site's
        // budget. The window is deliberately wider than one worker's
        // needs: budget rejections are expected, and a narrow window
        // would come back empty while eligible rows sat just outside it.
        const candidates = this.db.prepare(`
            SELECT * FROM frontier
            WHERE state = 'pending'
              AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
            ORDER BY priority DESC, id ASC
            LIMIT ?
        `).all(now, SITE_CANDIDATE_WINDOW);
        if (!candidates.length) return null;

        // Re-rank by *effective* priority: a site that has been
        // starving gets its boost applied here rather than in the SQL.
        // The alternative — joining `sites` into the ORDER BY — would
        // make this the most expensive query in the crawler against a
        // table that can hold millions of rows, and the boost is
        // capped and in-memory anyway. Stable on id, so a boosted site
        // does not reshuffle its own rows between two calls.
        const ranked = candidates
            .map((row) => ({ row, eff: (row.priority || 0) + _starvationBoost(row.host) }))
            .sort((a, b) => (b.eff - a.eff) || (a.row.id - b.row.id));

        for (const { row } of ranked) {
            // Pause / stop checkpoint. A row whose owning crawl is
            // parked is left exactly as it is — still 'pending' — so
            // resume picks it up again and a stop that is never resumed
            // costs nothing but a few bytes of queue.
            //
            // It is deliberately NOT marked failed: failed rows enter
            // Frontier.fail()'s exponential-backoff retry and we would
            // be spending three more attempts on hosts the operator
            // has explicitly parked. Unattributed rows (crawl_id IS
            // NULL) belong to no task and are never held back.
            if (row.crawl_id != null && isCrawlBlocked(row.crawl_id)) {
                this._deferCandidate(row.id, now);
                continue;
            }

            // Deny list, re-checked at claim time. enqueue() already
            // refuses denied addresses, but a rule added five minutes
            // into a crawl would only stop new discoveries — everything
            // already queued stays queued. Checking here is what makes
            // "add a range" take effect on work in flight, and it lands
            // in the same in-memory candidate loop as the pause check
            // above, so it costs one indexed query per candidate row and
            // no extra SELECT.
            //
            // Left as 'pending', same as the pause skip and for the same
            // reason: removing the rule must make the URL crawlable
            // again without the user re-adding anything. Marking it
            // failed or skipped would be permanent and would also feed
            // it to the retry logic. Only next_fetch_at moves, for the
            // window-starvation reason spelled out on CANDIDATE_DEFER_MS.
            // A refused row is a row we know we do not want for at least
            // as long as a row waiting on politeness, so leaving it
            // immediately eligible would let one broad blacklist entry
            // push the whole queue out of the candidate window.
            //
            // The URL-pattern list is re-checked in the same place for the
            // same reason. It cannot be left to enqueue(): a blacklist
            // entry added while a crawl is running has an entire backlog
            // behind it that was admitted before the rule existed, and the
            // operator's expectation after clicking "add" is that the
            // fetching stops, not that it stops for new discoveries only.
            //
            // The counters are per-process and monotonic, so they answer
            // "is this rule doing something" but not "how many are left"
            // -- a row deferred here is counted again the next time it
            // reaches the head of the window.
            if (isIpBlocked(row.host)) {
                _denyStats.ipBlacklisted++;
                this._deferCandidate(row.id, now);
                continue;
            }
            if (isBlacklisted(row.url)) {
                _denyStats.urlBlacklisted++;
                this._deferCandidate(row.id, now);
                continue;
            }

            const last = _lastFetchByHost.get(row.host) || 0;
            if (now - last < _politenessFor(row.host, politenessMs)) continue;
            // Per-site budget. Checked *before* the claim so a site
            // over budget costs us no write, and so a skipped row
            // records the starvation that earns it the boost above.
            if (!this._consumeSiteQuota(row.host)) {
                this._noteStarved(row.host);
                continue;
            }
            // Atomically claim the row. If another worker beat us to
            // it, changes=0 and we keep looking.
            const claim = this.db.prepare(`
                UPDATE frontier
                SET state = 'fetching', updated_at = ?
                WHERE id = ? AND state = 'pending'
            `).run(now, row.id);
            if (claim.changes === 0) {
                // Lost the race — give the quota slot back, otherwise
                // N workers racing on one row would burn N budgets.
                this._releaseSiteQuota(row.host);
                continue;
            }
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

    // ---- Site budgeting API -------------------------------------------

    /**
     * Apply operator overrides for the site budget / starvation tuning.
     * AutoDiscovery calls this from yacy.conf each tick so budgets can
     * be changed without a restart. Unset / non-numeric values keep the
     * built-in default rather than becoming NaN.
     */
    setExploreConfig(cfg = {}) {
        const num = (v, dflt) => {
            const n = parseInt(v, 10);
            return Number.isFinite(n) && n > 0 ? n : dflt;
        };
        _exploreCfg = {
            siteBudgetNew: num(cfg.siteBudgetNew, SITE_BUDGET_NEW),
            siteBudgetMature: num(cfg.siteBudgetMature, SITE_BUDGET_MATURE),
            starvationBoost: num(cfg.starvationBoost, STARVATION_BOOST),
            // Unlike the three above, 0 is a meaningful value here: it
            // disables the cap entirely for an operator who wants an
            // unbounded queue and accepts what that costs.
            maxPendingUrls: cfg.maxPendingUrls === undefined || cfg.maxPendingUrls === null || cfg.maxPendingUrls === ''
                ? DEFAULT_MAX_PENDING_URLS
                : Math.max(0, parseInt(cfg.maxPendingUrls, 10) || 0)
        };
        return { ..._exploreCfg };
    }

    /**
     * Keep the pending queue under `maxPendingUrls`, shedding the
     * lowest-priority rows when it is not.
     *
     * Sits on the enqueue path, so the cost model matters as much as the
     * policy: between probes this is one integer comparison, and the
     * COUNT itself happens once every PENDING_PROBE_EVERY calls.
     *
     * @returns {number} how many rows were shed by this call (0 normally)
     */
    _enforcePendingCap() {
        const cap = _exploreCfg.maxPendingUrls;
        if (!(cap > 0)) return 0;
        if (++_pendingProbes < PENDING_PROBE_EVERY) return 0;
        _pendingProbes = 0;

        let pending = 0;
        try {
            pending = this.db.prepare(
                "SELECT COUNT(*) AS n FROM frontier WHERE state = 'pending'"
            ).get().n;
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `Pending-cap count failed: ${e.message}`);
            return 0;
        }
        const before = pending;

        // ORDER BY priority DESC is deliberate, not a mistake: this is a
        // *reverse* walk of idx_frontier_state(state, priority DESC), so
        // "lowest priority first" costs a covering index scan that stops
        // at the LIMIT, with no sorter. Adding a `id` tiebreaker — which
        // would shed the oldest rows within a tie rather than the newest
        // — turns the last ORDER BY term into a sort: SQLite reports USE
        // TEMP B-TREE FOR LAST TERM OF ORDER BY and has to read every
        // pending row to choose the batch. priority already folds in
        // depth and discovery source, so rows inside a tie are near
        // interchangeable and an unspecified order costs nothing.
        let passes = 0;
        while (pending > cap && passes < PENDING_SHED_MAX_PASSES) {
            passes += 1;
            const remaining = PENDING_SHED_MAX_PASSES - passes + 1;
            // Three terms, and all three are load-bearing.
            //
            //   pending - cap          the batch may never exceed the
            //                         overshoot. `LIMIT ?` does not
            //                         error when the queue is smaller
            //                         than the limit, it just takes
            //                         everything there is, so a floor
            //                         without this ceiling empties a
            //                         1000-row queue that was only
            //                         600 over.
            //   PENDING_SHED_BATCH    ...but a pass that trims 20 rows
            //                         is a transaction that bought
            //                         nothing. Never smaller than a
            //                         real batch.
            //   / remaining           ...and the reason for the loop:
            //                         spreading the overshoot over
            //                         the passes that are left is what
            //                         makes it land *within* the
            //                         budget instead of stalling on
            //                         the last pass.
            const batch = Math.max(
                Math.min(PENDING_SHED_BATCH, pending - cap),
                Math.ceil((pending - cap) / remaining)
            );
            let removed = 0;
            try {
                removed = this.db.prepare(`
                    DELETE FROM frontier
                    WHERE id IN (
                        SELECT id FROM frontier
                        WHERE state = 'pending'
                        ORDER BY priority DESC
                        LIMIT ?
                    )
                `).run(batch).changes;
            } catch (e) {
                ConcurrentLog.warn('FRONTIER', `Pending-cap shed failed: ${e.message}`);
                break;
            }
            // Nothing left at this priority level: either the queue is
            // smaller than we counted, or another path drained it.
            if (removed === 0) break;
            pending -= removed;
        }

        if (pending > cap) {
            ConcurrentLog.warn('FRONTIER',
                `Pending queue still ${pending - cap} over cap after ${passes} shed pass(es); ` +
                'will retry on the next probe');
        }
        const shed = before - pending;
        if (shed > 0) {
            ConcurrentLog.warn('FRONTIER',
                `Pending queue was ${before} (cap ${cap}); shed ${shed} lowest-priority URL(s), ${pending} left`);
        }
        return shed;
    }

    /**
     * Register a host as a site, or refresh the row if we know it.
     *
     * A host we have never seen is a *new* site: it gets the small
     * first-round budget and an automatic root probe. That probe is the
     * piece Google-style discovery actually turns on — without it a
     * cross-host link only queues the single URL that happened to be
     * linked, and the rest of the new site is never discovered.
     *
     * @returns {{isNew: boolean, host: string|null}}
     */
    registerSite(host, meta = {}) {
        if (!host) return { isNew: false, host: null };
        const cached = _siteRound.get(host);
        if (cached) {
            // Touch last_seen lazily through the cache; the row itself
            // only needs refreshing occasionally, see _noteStarved.
            return { isNew: cached.isNew, host };
        }
        const now = _now();
        let existing = null;
        try {
            existing = this.db.prepare('SELECT * FROM sites WHERE host = ?').get(host);
        } catch (_) { /* table may predate migration */ }

        const isNew = !existing;
        const budget = isNew
            ? _exploreCfg.siteBudgetNew
            : (existing.page_budget || _exploreCfg.siteBudgetMature);

        // A row left behind by an older round carries a pages_fetched
        // that has already been accounted for. Read it as 0 so a
        // restart does not hand a site a pre-spent budget.
        //
        // The guard is on `existing` itself, not on roundFresh alone:
        // better-sqlite3 returns *undefined* (not null) for a host that
        // has no row, and for that case roundFresh is true via the
        // !existing branch — so `roundFresh ? existing.pages_fetched : 0`
        // dereferences undefined on the first host ever enqueued.
        const roundFresh = !existing || (existing.quota_round_no || 0) >= _currentRound;
        const used = (existing && roundFresh) ? (existing.pages_fetched || 0) : 0;
        const state = {
            isNew: isNew ? 1 : (existing.is_new ? 1 : 0),
            budget,
            used,
            starved: existing ? (existing.starved_count || 0) : 0,
            seen: now
        };
        _siteRound.set(host, state);

        if (isNew) {
            try {
                this.db.prepare(`
                    INSERT INTO sites(
                        host, scheme, port, source, status, first_seen, last_seen,
                        is_new, page_budget, pages_fetched, quota_round_no,
                        starved_count, updated_at
                    ) VALUES (?, ?, ?, ?, 'active', ?, ?, 1, ?, 0, ?, 0, ?)
                `).run(host, meta.scheme || null, meta.port || null,
                    meta.source || 'manual', now, now, budget, _currentRound, now);
            } catch (e) {
                ConcurrentLog.warn('FRONTIER', `registerSite insert failed for ${host}: ${e.message}`);
            }
        } else {
            try {
                this.db.prepare(`
                    UPDATE sites
                    SET last_seen = ?,
                        scheme = COALESCE(?, scheme),
                        port = COALESCE(?, port),
                        source = COALESCE(source, ?),
                        updated_at = ?
                    WHERE host = ?
                `).run(now, meta.scheme || null, meta.port || null,
                    meta.source || null, now, host);
            } catch (e) {
                ConcurrentLog.warn('FRONTIER', `registerSite update failed for ${host}: ${e.message}`);
            }
        }

        if (isNew && !_probeIssued.has(host)) {
            _probeIssued.add(host);
            this._enqueueSiteProbe(host, meta.scheme || null, meta.port || null);
        }
        return { isNew, host };
    }

    /**
     * Canonical root URL for a site row.
     *
     * `host` comes from URL.host, which already carries ":port" whenever
     * the port is not the scheme default -- so the port column may only
     * be appended when the host string does not have one. Without that
     * check a LAN host on 8080 becomes "http://box:8080:8080/", which
     * does not parse, normalises to null and is silently dropped: the
     * root probe of every non-default-port site was a no-op.
     */
    _siteRootUrl(host, scheme, port) {
        const useHttps = scheme === 'https' || Number(port) === 443;
        const hasPort = /:\d+$/.test(host);
        const p = hasPort
            ? ''
            : ((!port || (useHttps && Number(port) === 443) || (!useHttps && Number(port) === 80)) ? '' : `:${port}`);
        return `${useHttps ? 'https' : 'http'}://${host}${p}/`;
    }

    /**
     * Queue one root probe for a newly discovered host. Deliberately at
     * site-probe priority (85) rather than the discovery source's own
     * band: a host found by a lan-scan (45) would otherwise sit at the
     * very back of a queue full of link-harvest rows and we would not
     * learn what it is for a long time.
     */
    _enqueueSiteProbe(host, scheme, port) {
        try {
            this.enqueue(this._siteRootUrl(host, scheme, port), {
                discoveredVia: 'site-probe',
                depth: 0
            });
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `site probe failed for ${host}: ${e.message}`);
        }
    }

    /** Rehydrate the in-memory budget for a host, or adopt a default. */
    _siteState(host) {
        let st = _siteRound.get(host);
        if (!st) {
            st = {
                isNew: 1,
                budget: _exploreCfg.siteBudgetMature,
                used: 0,
                starved: 0,
                seen: _now()
            };
            _siteRound.set(host, st);
            try {
                const row = this.db.prepare(
                    'SELECT is_new, page_budget, pages_fetched, quota_round_no, starved_count FROM sites WHERE host = ?'
                ).get(host);
                if (row) {
                    st.isNew = row.is_new ? 1 : 0;
                    st.budget = row.page_budget || _exploreCfg.siteBudgetMature;
                    const fresh = (row.quota_round_no || 0) >= _currentRound;
                    st.used = fresh ? (row.pages_fetched || 0) : 0;
                    st.starved = row.starved_count || 0;
                }
            } catch (_) { /* keep the default */ }
        }
        return st;
    }

    /**
     * Push a candidate we are declining to fetch out of the eligible set
     * for a while, without changing its state. See CANDIDATE_DEFER_MS for
     * why this is load-bearing rather than a micro-optimisation.
     *
     * `state = 'pending'` is in the WHERE clause and not assumed: another
     * worker can claim the row between the candidate SELECT and here, and
     * overwriting a claimed row's next_fetch_at would move a fetch that is
     * already running.
     *
     * @param {number} id    frontier row id
     * @param {number} now   the timestamp this next() pass is working from
     */
    _deferCandidate(id, now) {
        if (!this._deferStmt) {
            this._deferStmt = this.db.prepare(
                "UPDATE frontier SET next_fetch_at = ?, updated_at = ? WHERE id = ? AND state = 'pending'"
            );
        }
        this._deferStmt.run(now + CANDIDATE_DEFER_MS, now, id);
    }

    /** Take one page of this site's budget for the current round. */
    _consumeSiteQuota(host) {
        const st = this._siteState(host);
        if (st.used >= st.budget) return false;
        st.used++;
        return true;
    }

    /** Hand a budget slot back after a lost claim race. */
    _releaseSiteQuota(host) {
        const st = _siteRound.get(host);
        if (st && st.used > 0) st.used--;
    }

    /**
     * Record that a site was passed over because it was over budget, and
     * periodically persist the running count. The count is what buys the
     * boost in _starvationBoost(), so it must survive a restart —
     * otherwise the scheduler would forget who it starved and start
     * from the same biggest site every round.
     */
    _noteStarved(host) {
        const st = this._siteState(host);
        st.starved++;
        if (st.starved % STARVE_FLUSH_EVERY !== 1) return;
        try {
            this.db.prepare('UPDATE sites SET starved_count = ?, updated_at = ? WHERE host = ?')
                .run(st.starved, _now(), host);
        } catch (_) { /* non-fatal: the boost still works in-memory */ }
    }

    /**
     * Called after a successful fetch. A site that has now served its
     * first-round budget graduates to the mature budget, and the
     * starvation it accumulated while tiny is forgiven.
     */
    noteSiteFetch(host) {
        if (!host) return;
        const st = this._siteState(host);
        const now = _now();
        if (!st.isNew) return;
        st.isNew = 0;
        st.budget = _exploreCfg.siteBudgetMature;
        st.starved = 0;
        try {
            this.db.prepare(`
                UPDATE sites
                SET is_new = 0, page_budget = ?, starved_count = 0,
                    last_crawl_at = ?, updated_at = ?
                WHERE host = ?
            `).run(st.budget, now, now, host);
        } catch (_) { /* non-fatal */ }
    }

    /**
     * Record the resolved peer address for a host. Called by the frontier
     * worker after a successful fetch. Only writes when the column is
     * currently NULL or the address actually changed, so a host behind a
     * round-robin DNS does not generate a write on every single fetch.
     */
    recordSiteIp(host, ip) {
        if (!host || !ip) return;
        try {
            this.db.prepare(
                'UPDATE sites SET host_ip = ?, updated_at = ? WHERE host = ? AND (host_ip IS NULL OR host_ip <> ?)'
            ).run(ip, _now(), host, ip);
        } catch (_) { /* non-fatal: column may be missing on a pre-migration DB */ }
    }

    /**
     * Start a new quota round: every site gets its budget back.
     *
     * Starved sites decay by one rather than being cleared — a site
     * starved once may simply have been busy that round, but one starved
     * for many rounds deserves the full boost.
     *
     * @returns {number} how many site rows were refreshed
     */
    resetSiteBudgets(roundNo) {
        const next = Number.isInteger(roundNo) ? roundNo : _currentRound + 1;
        if (next <= _currentRound) return 0;
        _currentRound = next;
        for (const st of _siteRound.values()) st.used = 0;
        try {
            const res = this.db.prepare(`
                UPDATE sites
                SET pages_fetched = 0,
                    quota_round_no = ?,
                    starved_count = CASE WHEN starved_count > 0 THEN starved_count - 1 ELSE 0 END,
                    is_new = CASE WHEN is_new = 1 THEN 0 ELSE is_new END,
                    page_budget = CASE WHEN is_new = 1 THEN ? ELSE page_budget END,
                    updated_at = ?
                WHERE quota_round_no < ?
            `).run(next, _exploreCfg.siteBudgetMature, _now(), next);
            ConcurrentLog.info('FRONTIER', `Site quota round ${next}: ${res.changes} sites refreshed`);
            return res.changes;
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `resetSiteBudgets failed: ${e.message}`);
            return 0;
        }
    }

    /** Current quota round number. */
    siteRound() { return _currentRound; }

    /**
     * Aggregate view for the dashboard. `throttled` is the important
     * one: it counts sites that are over budget right now, which looks
     * like a stall but is the mechanism working as intended.
     */
    siteStats() {
        const row = this.db.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
                   SUM(CASE WHEN is_new = 1 THEN 1 ELSE 0 END) AS isNew,
                   SUM(CASE WHEN starved_count > 0 THEN 1 ELSE 0 END) AS starved,
                   SUM(CASE WHEN page_budget > 0 AND pages_fetched >= page_budget THEN 1 ELSE 0 END) AS throttled
            FROM sites
        `).get() || {};
        let bySource = [];
        try {
            bySource = this.db.prepare(`
                SELECT COALESCE(source, 'unknown') AS source, COUNT(*) AS c
                FROM sites GROUP BY source ORDER BY c DESC
            `).all();
        } catch (_) { /* table may predate migration */ }
        return {
            total: row.total || 0,
            active: row.active || 0,
            isNew: row.isNew || 0,
            starved: row.starved || 0,
            throttled: row.throttled || 0,
            round: _currentRound,
            bySource
        };
    }

    /**
     * Paged site list for the UI, sorted so the sites most in need of
     * attention (starved, then newly seen) come first.
     */
    listSites({ limit = 100, offset = 0, sort = 'starved' } = {}) {
        const order = {
            starved: 'starved_count DESC, is_new ASC, last_seen DESC',
            recent: 'last_seen DESC',
            fetched: 'pages_fetched DESC',
            host: 'host ASC'
        }[sort] || 'starved_count DESC, is_new ASC, last_seen DESC';
        const lim = Math.max(1, Math.min(1000, parseInt(limit, 10) || 100));
        const off = Math.max(0, parseInt(offset, 10) || 0);
        try {
            return this.db.prepare(`SELECT * FROM sites ORDER BY ${order} LIMIT ? OFFSET ?`).all(lim, off);
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `listSites failed: ${e.message}`);
            return [];
        }
    }

    /** Clear a site's budget usage and starvation by hand. */
    resetSite(host) {
        if (!host) return false;
        const st = _siteRound.get(host);
        if (st) { st.used = 0; st.starved = 0; }
        try {
            this.db.prepare(
                'UPDATE sites SET pages_fetched = 0, starved_count = 0, quota_round_no = ?, updated_at = ? WHERE host = ?'
            ).run(_currentRound, _now(), host);
            return true;
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `resetSite failed for ${host}: ${e.message}`);
            return false;
        }
    }

    /**
     * Work on one site right now, by hand.
     *
     * "Crawl this site" is three different operations depending on what
     * the frontier already knows about the host, and the caller should
     * not have to work out which one applies:
     *
     *   1. A site that spent its round budget is throttled -- its
     *      pending URLs are not claimable at all, so "crawl it now"
     *      without unthrottling first would appear to do nothing.
     *   2. A site that has never been crawled has no row for its root.
     *      Enqueuing the root starts the crawl from the top, and is a
     *      harmless no-op when that root is already queued.
     *   3. A site that already finished has every URL in state 'done',
     *      and enqueue() deliberately will not resurrect a done row.
     *      recrawl() is the only thing that can hand them back.
     *
     * All three live in one method so a mid-way failure cannot leave a
     * site with a cleared budget and nothing queued to spend it on --
     * which is exactly the half-done state a three-request version of
     * this would produce every time the last call failed.
     *
     * Step 3 is uncapped by default. Re-arming is one indexed UPDATE,
     * and the site's own page_budget still decides how fast the workers
     * can drain the queue, so a row cap here would buy no safety while
     * leaving the back of a large site stuck in 'done' indefinitely.
     * A batch caller can still pass rearmLimit, because unlike one site
     * in a request, fifty of them share a single SQLite write lock and
     * one 200k-row host would otherwise hold the whole response open.
     *
     * @param {string} host
     * @param {{rearmLimit?: number}} [opts]
     * @returns {{host?: string, rootUrl?: string, budgetReset?: boolean,
     *            rootQueued?: boolean, rearmed?: number, matched?: number,
     *            capped?: boolean, error?: string}}
     */
    crawlSiteNow(host, opts = {}) {
        if (!host) return { error: 'host required' };
        let row = null;
        try {
            row = this.db.prepare('SELECT host, scheme, port FROM sites WHERE host = ?').get(host);
        } catch (e) {
            ConcurrentLog.warn('FRONTIER', `crawlSiteNow lookup failed for ${host}: ${e.message}`);
            return { error: `unknown site: ${host}` };
        }
        if (!row) return { error: `unknown site: ${host}` };

        const rootUrl = this._siteRootUrl(row.host, row.scheme, row.port);
        // manual (100) rather than site-probe (85): the user asked for
        // this site, so it belongs at the head of the queue.
        const queued = this.enqueue(rootUrl, { discoveredVia: 'manual' });
        const rearmLimit = Number(opts.rearmLimit);
        const rearmed = this.recrawl({
            scope: 'host',
            scopeValue: row.host,
            mode: 'all',
            ...(Number.isFinite(rearmLimit) && rearmLimit > 0 ? { limit: rearmLimit } : {})
        });

        return {
            host: row.host,
            rootUrl,
            budgetReset: this.resetSite(row.host),
            rootQueued: !!(queued && queued.inserted),
            urlHash: (queued && queued.urlHash) || null,
            matched: rearmed.matched || 0,
            rearmed: rearmed.changed || 0,
            capped: !!rearmed.capped
        };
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
     * Hand a claimed-but-unfetched row back to the queue.
     *
     * Exists because next() marks a row 'fetching' *before* the caller
     * does any work with it, so any code path that decides not to fetch
     * after claiming has to undo the claim. Without this the row sits in
     * 'fetching' until recoverStaleFetching() sweeps it 30 seconds
     * later — which is both a stall and, for a caller that just decided
     * the URL is off-limits, a lie in the queue counters.
     *
     * Deliberately does NOT touch fail_count: nothing was attempted, so
     * counting it as a failure would burn retry budget on a decision
     * that was made before the first byte went out.
     *
     * @param {string} urlHash
     * @param {{delayMs?: number, reason?: string}} [opts]
     * @returns {boolean} whether a row was actually released
     */
    release(urlHash, opts = {}) {
        const { delayMs = 0, reason = null } = opts;
        const now = _now();
        const info = this.db.prepare(`
            UPDATE frontier
            SET state = 'pending',
                next_fetch_at = ?,
                last_error = ?,
                updated_at = ?
            WHERE url_hash = ? AND state = 'fetching'
        `).run(delayMs ? now + delayMs : null, reason, now, urlHash);
        return info.changes > 0;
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
     *
     * Cached for 5s. The underlying queries scan the frontier table
     * (2M+ rows on a busy install) and cost ~1.6s per call. The UI polls
     * this endpoint every 15s on the crawl console; without a cache the
     * request queue saturates and the whole page becomes unresponsive.
     * A short TTL is acceptable because frontier totals move slowly
     * relative to the polling cadence -- the user sees a 5s-lagged
     * pending count, which is fine for a monitoring view.
     */
    stats({ extended = true } = {}) {
        const now = Date.now();
        // `now >= at` is not redundant. A clock that steps backwards (an NTP
        // correction after resume, a VM snapshot restore) makes now - at
        // negative, and a negative age is always under any TTL -- so the
        // naive guard would serve this snapshot forever instead of for 5s.
        //
        // The cache is split by shape. The cheap counters (group-by-state,
        // due-now) sit behind a short 5s window and are what the crawl
        // console actually renders on its 8s poll. The two heavy aggregates
        // -- per-host pending rollup and the conditional-GET rollup -- are
        // only ever read by the dedicated frontier deep-dive endpoint, so
        // they get their own longer `_extCache` window: a core-only caller
        // never pays for them, and an extended caller still gets a fresh
        // snapshot but at most once per that window instead of once per poll.
        // An extended snapshot is a superset of the core one, so it can answer
        // a core-only read; the reverse is not true. Only recompute when the
        // cached shape is missing what this caller asked for. Kept on one line
        // so the TTL/clock-skew guard stays a single readable clause.
        if (this._statsCache && now >= this._statsCache.at && (now - this._statsCache.at < 5000) && (!extended || this._statsCache.extended)) {
            return this._statsCache.data;
        }
        const byState = {};
        for (const r of this.db.prepare('SELECT state, COUNT(*) AS c FROM frontier GROUP BY state').all()) {
            byState[r.state] = r.c;
        }
        const dueNow = this.db.prepare(`
            SELECT COUNT(*) AS c FROM frontier
            WHERE state = 'pending' AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
        `).get(_now()).c;
        const pending = byState.pending || 0;
        const cap = _exploreCfg.maxPendingUrls;
        const core = {
            denyList: {
                ipBlacklisted: _denyStats.ipBlacklisted,
                urlBlacklisted: _denyStats.urlBlacklisted
            },
            total: Object.values(byState).reduce((a, b) => a + b, 0),
            byState,
            dueNow,
            // Queue depth against the ceiling _enforcePendingCap() holds.
            // Surfaced here because a queue that has grown past the cap is
            // the single most useful thing to see when a crawl looks like
            // it has stalled: the workers are not stuck, there is simply
            // more backlog than any crawl can drain.
            queueCap: cap > 0 ? cap : null,
            overCap: cap > 0 && pending > cap,
            enqueuesSinceProbe: _pendingProbes
        };
        if (!extended) {
            this._statsCache = { at: now, data: core, extended: false };
            return core;
        }
        // Extended aggregates. `topHosts` answers "which hosts dominate the
        // queue" and `conditionalGet` the recrawl-header efficiency; both
        // move slowly relative to a poll cycle, so a 30s window is invisible
        // to the user while keeping the 2M-row rollups off the hot path.
        const extFresh = this._extCache
            && now >= this._extCache.at
            && now - this._extCache.at < 30000;
        if (!extFresh) {
            const topHosts = this.db.prepare(`
                SELECT host, COUNT(*) AS c FROM frontier
                WHERE state = 'pending'
                GROUP BY host ORDER BY c DESC LIMIT 10
            `).all();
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
            this._extCache = {
                at: now,
                topHosts,
                conditionalGet: {
                    fetched: cache.fetched || 0,
                    withValidator: cache.withValidator || 0,
                    notModified: cache.notModified || 0
                }
            };
        }
        const result = {
            ...core,
            topHosts: this._extCache.topHosts,
            conditionalGet: this._extCache.conditionalGet
        };
        this._statsCache = { at: now, data: result, extended: true };
        return result;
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
