// src/crawler/RecrawlScheduler.js
// Continuous freshness scheduler — Google's "ever-fresh crawl queue".
//
// Runs every minute. Finds frontier rows whose next_fetch_at is in
// the past and flips them back to 'pending' so the workers pick them
// up. The interval is driven by change_rate (EMA of content-hash
// changes):
//   - change_rate >= 0.7  → recrawl every 1h
//   - 0.3 <= change_rate < 0.7 → every 6h
//   - 0 < change_rate < 0.3 → every 24h
//   - change_rate == 0 (never changed) → every 7d
//
// Also handles the "never crawled" case: rows that are still in
// state='pending' but have never been fetched get a small priority
// boost so they don't starve behind the recrawl queue.
import { getDB } from '../db/database.js';
import { getFrontier } from './Frontier.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { getServerSwitch } from '../core/serverSwitch.js';

const TICK_MS = 60 * 1000;  // 1 minute

let _timer = null;

function _now() { return Date.now(); }

/**
 * Flip due recrawl rows back to pending. Returns the number of rows
 * rescheduled.
 */
function _rescheduleDueRecrawls() {
    const db = getDB();
    const now = _now();
    // Rows that are 'done' and whose next_fetch_at has elapsed.
    // We bump priority slightly so recrawls don't starve behind
    // brand-new discoveries.
    const res = db.prepare(`
        UPDATE frontier
        SET state = 'pending',
            priority = priority + 5,
            updated_at = ?
        WHERE state = 'done'
          AND next_fetch_at IS NOT NULL
          AND next_fetch_at <= ?
    `).run(now, now);
    return res.changes;
}

/**
 * Boost priority of never-fetched pending rows so they don't starve.
 * This is a no-op if the frontier is small, but matters when the
 * queue has 100k+ rows and new discoveries keep landing on top.
 */
function _boostNeverFetched() {
    const db = getDB();
    const res = db.prepare(`
        UPDATE frontier
        SET priority = priority + 1,
            updated_at = ?
        WHERE state = 'pending'
          AND last_fetched_at IS NULL
          AND priority < 100
        LIMIT 1000
    `).run(_now());
    return res.changes;
}

/**
 * Archive old, stable rows to keep the frontier table small.
 * A row is archivable if:
 *   - state = 'done'
 *   - change_rate < 0.1 (content never changes)
 *   - last_fetched_at > 30 days ago
 * We don't actually delete them — we just set state='skipped' so
 * they stop showing up in the active queue. The indexed document
 * stays in urls/citations.
 */
function _archiveStableRows() {
    const db = getDB();
    const cutoff = _now() - 30 * 24 * 60 * 60 * 1000;
    const res = db.prepare(`
        UPDATE frontier
        SET state = 'skipped',
            updated_at = ?
        WHERE state = 'done'
          AND change_rate < 0.1
          AND last_fetched_at < ?
    `).run(_now(), cutoff);
    return res.changes;
}

async function _tick() {
    try {
        const sb = getServerSwitch();
        if (sb.getConfig('recrawl.enabled', 'true') !== 'true') return;

        const rescheduled = _rescheduleDueRecrawls();
        const boosted = _boostNeverFetched();
        const archived = _archiveStableRows();

        if (rescheduled || boosted || archived) {
            ConcurrentLog.fine('RECRAWL',
                `tick: rescheduled=${rescheduled} boosted=${boosted} archived=${archived}`);
        }
    } catch (e) {
        ConcurrentLog.warn('RECRAWL', `tick failed: ${e.message}`);
    }
}

export function startRecrawlScheduler() {
    if (_timer) return;
    _timer = setInterval(_tick, TICK_MS);
    ConcurrentLog.config('RECRAWL', `Recrawl scheduler started (every ${TICK_MS / 1000}s)`);
}

export function stopRecrawlScheduler() {
    if (_timer) {
        clearInterval(_timer);
        _timer = null;
    }
}

// Exported for tests
export { _rescheduleDueRecrawls, _boostNeverFetched, _archiveStableRows };
