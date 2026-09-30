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
import { parseCron, nextRunAt, describeCron, cronError } from './CronSchedule.js';

const TICK_MS = 60 * 1000;  // 1 minute

const SCOPES = new Set(['all-stale', 'host', 'crawl']);
const MODES = new Set(['stale', 'all']);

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

/**
 * Fire every schedule whose next_run_at has passed, advancing its
 * next_run_at *before* doing the work.
 *
 * Advancing first is the whole trick. A bulk recrawl over a large frontier
 * can easily outlast the 60s tick, and if the timestamp were written after
 * the work the following tick would still see the schedule as due and fire
 * it a second time -- two overlapping runs fighting over the same rows.
 * Booking the slot up front makes a slow run miss its next window instead,
 * which is the failure mode we want.
 */
function _runDueSchedules() {
    const db = getDB();
    const now = _now();
    const due = db.prepare(`
        SELECT * FROM recrawl_schedules
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC
    `).all(now);
    const results = [];
    for (const row of due) {
        const next = nextRunAt(row.cron_expr, now);
        db.prepare('UPDATE recrawl_schedules SET next_run_at = ? WHERE id = ?').run(next, row.id);
        let outcome;
        try {
            const r = getFrontier().recrawl({
                scope: row.scope_type,
                scopeValue: row.scope_value,
                mode: row.recrawl_mode,
                priorityBoost: row.priority_boost,
                limit: row.max_rows
            });
            outcome = { id: row.id, name: row.name, changed: r.changed, matched: r.matched, capped: r.capped, error: r.error };
            db.prepare(`
                UPDATE recrawl_schedules
                SET last_run_at = ?, last_run_count = ?, last_run_error = NULL
                WHERE id = ?
            `).run(now, r.changed, row.id);
        } catch (e) {
            outcome = { id: row.id, name: row.name, changed: 0, error: e.message };
            db.prepare(`
                UPDATE recrawl_schedules SET last_run_at = ?, last_run_error = ? WHERE id = ?
            `).run(now, e.message, row.id);
        }
        results.push(outcome);
        ConcurrentLog.config('RECRAWL',
            `Schedule "${row.name}" (${row.cron_expr}) queued ${outcome.changed} URL(s)` +
            (outcome.error ? ` -- error: ${outcome.error}` : ''));
    }
    return results;
}

/**
 * Give every schedule a starting next_run_at. Rows written before this
 * shipped have a NULL there, and NULL never matches the due query -- a
 * schedule that silently never fires is worse than one that fails loudly.
 */
function _backfillScheduleTimers() {
    const db = getDB();
    const now = _now();
    const rows = db.prepare('SELECT id, cron_expr FROM recrawl_schedules WHERE next_run_at IS NULL').all();
    for (const r of rows) {
        db.prepare('UPDATE recrawl_schedules SET next_run_at = ? WHERE id = ?')
            .run(nextRunAt(r.cron_expr, now), r.id);
    }
    return rows.length;
}

const _SCHEDULE_COLUMNS = `id, name, cron_expr, scope_type, scope_value, recrawl_mode,
    priority_boost, max_rows, enabled, next_run_at, last_run_at,
    last_run_count, last_run_error, created_at, updated_at`;

const _listStmt = () => getDB().prepare(
    `SELECT ${_SCHEDULE_COLUMNS} FROM recrawl_schedules ORDER BY id ASC`
);

const _oneStmt = () => getDB().prepare(
    `SELECT ${_SCHEDULE_COLUMNS} FROM recrawl_schedules WHERE id = ?`
);

/** All schedules, with a human-readable rendering of the cron expression. */
export function listSchedules() {
    return _listStmt().all().map(r => ({ ...r, description: describeCron(r.cron_expr) }));
}

export function getSchedule(id) {
    const row = _oneStmt().get(id);
    return row ? { ...row, description: describeCron(row.cron_expr) } : null;
}

function _validate(input, existing = null) {
    const name = String(input.name ?? existing?.name ?? '').trim();
    if (!name) throw new Error('name is required');
    const cronExpr = String(input.cronExpr ?? input.cron_expr ?? existing?.cron_expr ?? '').trim();
    const bad = cronError(cronExpr);
    if (bad) throw new Error(`invalid cron expression: ${bad}`);
    const scope = input.scope ?? existing?.scope_type ?? 'all-stale';
    if (!SCOPES.has(scope)) throw new Error(`scope must be one of ${[...SCOPES].join(', ')}`);
    const mode = input.mode ?? existing?.recrawl_mode ?? 'stale';
    if (!MODES.has(mode)) throw new Error(`mode must be one of ${[...MODES].join(', ')}`);
    const scopeValue = input.scopeValue !== undefined
        ? input.scopeValue
        : (input.scope_value !== undefined ? input.scope_value : (existing?.scope_value ?? null));
    // A host or crawl scope with nothing to scope to would silently match
    // every host instead of none: "no host filter" and "this one host"
    // become the same query once the filter is dropped.
    if (scope === 'host' && !scopeValue) throw new Error('scope "host" needs a host');
    if (scope === 'crawl' && !scopeValue) throw new Error('scope "crawl" needs a crawl id');
    // maxRows: 0 means uncapped, so an absent value has to be distinguished
    // from a real 0. Number(null) and Number('') are both 0, which would let
    // a JSON body of {"maxRows": null} quietly turn into "recrawl everything".
    const rawMax = input.maxRows ?? input.max_rows;
    const maxRows = (rawMax !== undefined && rawMax !== null && rawMax !== '' && Number.isFinite(Number(rawMax)))
        ? Math.max(0, Math.floor(Number(rawMax)))
        : (existing?.max_rows ?? 2000);
    const rawBoost = input.priorityBoost ?? input.priority_boost;
    const priorityBoost = (rawBoost !== undefined && rawBoost !== null && rawBoost !== '' && Number.isFinite(Number(rawBoost)))
        ? Number(rawBoost)
        : (existing?.priority_boost ?? 20);
    return { name, cronExpr, scope, mode, scopeValue, maxRows, priorityBoost };
}

/**
 * Create a schedule. The name is UNIQUE, so re-creating the same one
 * updates it in place rather than leaving two jobs that fire in lockstep
 * for the rest of time.
 */
export function createSchedule(input) {
    const db = getDB();
    const v = _validate(input);
    const now = _now();
    const enabled = input.enabled === undefined ? 1 : (input.enabled ? 1 : 0);
    const next = enabled ? nextRunAt(v.cronExpr, now) : null;
    db.prepare(`
        INSERT INTO recrawl_schedules(
            name, cron_expr, scope_type, scope_value, recrawl_mode,
            priority_boost, max_rows, enabled, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
            cron_expr = excluded.cron_expr,
            scope_type = excluded.scope_type,
            scope_value = excluded.scope_value,
            recrawl_mode = excluded.recrawl_mode,
            priority_boost = excluded.priority_boost,
            max_rows = excluded.max_rows,
            enabled = excluded.enabled,
            next_run_at = excluded.next_run_at,
            updated_at = excluded.updated_at
    `).run(
        v.name, parseCron(v.cronExpr).expr, v.scope, v.scopeValue, v.mode,
        v.priorityBoost, v.maxRows, enabled, next, now, now
    );
    return getSchedule(db.prepare('SELECT id FROM recrawl_schedules WHERE name = ?').get(v.name).id);
}

export function updateSchedule(id, patch) {
    const db = getDB();
    const existing = db.prepare('SELECT * FROM recrawl_schedules WHERE id = ?').get(id);
    if (!existing) return null;
    const v = _validate(patch, existing);
    const now = _now();
    // Any edit that can change when the job fires has to recompute the
    // timer, otherwise the next run keeps using the old expression.
    const enabled = patch.enabled === undefined ? existing.enabled : (patch.enabled ? 1 : 0);
    const next = enabled ? nextRunAt(v.cronExpr, now) : null;
    db.prepare(`
        UPDATE recrawl_schedules
        SET name = ?, cron_expr = ?, scope_type = ?, scope_value = ?,
            recrawl_mode = ?, priority_boost = ?, max_rows = ?, enabled = ?,
            next_run_at = ?, updated_at = ?
        WHERE id = ?
    `).run(
        v.name, parseCron(v.cronExpr).expr, v.scope, v.scopeValue, v.mode,
        v.priorityBoost, v.maxRows, enabled, next, now, id
    );
    return getSchedule(id);
}

export function deleteSchedule(id) {
    return getDB().prepare('DELETE FROM recrawl_schedules WHERE id = ?').run(id).changes;
}

/** How many URLs a schedule would touch right now, without touching them. */
export function previewSchedule(id) {
    const row = getDB().prepare('SELECT * FROM recrawl_schedules WHERE id = ?').get(id);
    if (!row) return null;
    return {
        ...getFrontier().recrawl({
            scope: row.scope_type,
            scopeValue: row.scope_value,
            mode: row.recrawl_mode,
            priorityBoost: row.priority_boost,
            limit: row.max_rows,
            dryRun: true
        }),
        nextRunAt: row.next_run_at,
        description: describeCron(row.cron_expr)
    };
}

/** Fire a schedule immediately, the same way the tick would. */
export function runScheduleNow(id) {
    const db = getDB();
    const row = db.prepare('SELECT * FROM recrawl_schedules WHERE id = ?').get(id);
    if (!row) return null;
    const now = _now();
    const r = getFrontier().recrawl({
        scope: row.scope_type,
        scopeValue: row.scope_value,
        mode: row.recrawl_mode,
        priorityBoost: row.priority_boost,
        limit: row.max_rows
    });
    db.prepare(`
        UPDATE recrawl_schedules
        SET last_run_at = ?, last_run_count = ?, last_run_error = ?,
            next_run_at = COALESCE(?, next_run_at)
        WHERE id = ?
    `).run(now, r.changed, r.error || null, nextRunAt(row.cron_expr, now), id);
    return { ...r, id: row.id, name: row.name };
}

async function _tick() {
    try {
        const sb = getServerSwitch();
        if (sb.getConfig('recrawl.enabled', 'true') !== 'true') return;

        const rescheduled = _rescheduleDueRecrawls();
        const boosted = _boostNeverFetched();
        const archived = _archiveStableRows();
        _backfillScheduleTimers();
        const fired = _runDueSchedules();

        if (rescheduled || boosted || archived) {
            ConcurrentLog.fine('RECRAWL',
                `tick: rescheduled=${rescheduled} boosted=${boosted} archived=${archived}`);
        }
        if (fired.length) {
            ConcurrentLog.config('RECRAWL',
                `tick: ${fired.length} schedule(s) fired, ${fired.reduce((a, s) => a + (s.changed || 0), 0)} URL(s) requeued`);
        }
    } catch (e) {
        ConcurrentLog.warn('RECRAWL', `tick failed: ${e.message}`);
    }
}

export function startRecrawlScheduler() {
    if (_timer) return;
    try {
        // Fire one tick immediately so a process that was down overnight
        // catches up on what it missed, instead of waiting a full minute
        // and then skipping every schedule whose time has already passed.
        _tick();
    } catch (e) {
        ConcurrentLog.warn('RECRAWL', `startup tick failed: ${e.message}`);
    }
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
export {
    _rescheduleDueRecrawls, _boostNeverFetched, _archiveStableRows,
    _runDueSchedules, _backfillScheduleTimers
};
