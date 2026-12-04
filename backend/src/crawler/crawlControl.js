// src/crawler/crawlControl.js
//
// Per-crawl pause / stop state, in memory.
//
// Why this is not just a `crawls.status` column:
//
// Pause and stop are asked for from the UI and have to take effect
// within a second or two, on a frontier that can hold tens of millions
// of rows. Frontier.next() is called once per fetch attempt by each of
// the ~16 workers, so the control state is read there — on the hottest
// path in the crawler. A Set lookup is free; the same question answered
// with a JOIN against `crawls` on every candidate row is not.
//
// The DB remains the source of truth for the status bit the UI shows.
// This module is the fast read-side cache of it, and every writer in
// CrawlSwitchboard updates both in the same call. `reconcile()` rebuilds
// the cache from the DB on boot, so a pause that survived a restart
// stays in force instead of silently resuming.
//
// No dependencies on purpose: CrawlSwitchboard, Frontier and
// FrontierWorker all need this, and FrontierWorker is already imported
// by CrawlSwitchboard. A shared leaf module is the only shape that
// avoids an import cycle between them.

/** @type {Set<number>} crawl ids the workers must not hand out */
const _blocked = new Set();

/**
 * The statuses that mean "an operator deliberately parked this task".
 *
 * Only these block. `finished` / `failed` / `stalled` are outcomes, not
 * decisions: a finished task has no pending rows to hold back anyway,
 * and blocking the leftovers of a failed or stalled one would strand
 * them behind a status the user never chose — with `restart` as the only
 * way out, which reads as a bug rather than a design. Those are handled
 * by `retry-failed` and `resume-stuck`, which re-arm rows explicitly.
 */
const BLOCKING_STATUS = new Set(['paused', 'stopped', 'cancelled']);

/**
 * True when `status` is a control state that should hold the workers.
 * @param {string|null|undefined} status
 */
export function isBlockingStatus(status) {
    return BLOCKING_STATUS.has(String(status || ''));
}

function _id(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Refuse to hand out any frontier row belonging to this crawl. Its
 * pending rows stay 'pending' — deliberately not 'failed', because
 * failed rows enter the exponential-backoff retry path and we would be
 * re-requesting hosts the operator has explicitly parked.
 */
export function blockCrawl(id) {
    const n = _id(id);
    if (n !== null) _blocked.add(n);
    return n;
}

/** Let the crawl's rows be handed out again (resume / restart). */
export function unblockCrawl(id) {
    const n = _id(id);
    if (n !== null) _blocked.delete(n);
    return n;
}

export function isCrawlBlocked(id) {
    const n = _id(id);
    return n !== null && _blocked.has(n);
}

export function blockedCrawls() {
    return Array.from(_blocked);
}

/**
 * Drop every block. Used when the engine is started from a known-clean
 * state — a global "start all" means the operator wants traffic again,
 * and leaving stale ids here would keep those crawls permanently frozen
 * with no way to see why from the UI.
 */
export function clearBlockedCrawls() {
    _blocked.clear();
}

/**
 * Rebuild the cache from the DB. Called once on engine start: a crawl
 * that was paused before the process went down is still paused, and its
 * frontier rows must not start moving again just because the in-memory
 * Set came up empty.
 *
 * @param {import('better-sqlite3').Database} db
 * @returns {{blocked: number[], byStatus: Record<string, number>}}
 */
export function reconcile(db) {
    _blocked.clear();
    const byStatus = {};
    if (!db) return { blocked: [], byStatus };
    let rows = [];
    try {
        rows = db.prepare(`SELECT id, status FROM crawls`).all();
    } catch (_) {
        // A brand-new database may not have the table yet. Nothing to
        // reconcile, and the next boot will pick it up.
        return { blocked: [], byStatus };
    }
    for (const row of rows) {
        byStatus[row.status] = (byStatus[row.status] || 0) + 1;
        if (isBlockingStatus(row.status)) _blocked.add(row.id);
        else _blocked.delete(row.id);
    }
    return { blocked: Array.from(_blocked), byStatus };
}