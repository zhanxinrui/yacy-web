// src/api/recrawlRoutes.js
// Bulk-refresh and refresh-schedule endpoints.
//
// Split out of apiRoutes.js rather than appended to it for one concrete
// reason: this file has no top-level dependencies on Solr, the peer
// manager, the MCP server or the AI tooling, so a test can mount it on a
// bare Express app and drive the real handlers. Inlining these routes in
// the 1600-line apiRoutes.js would leave them only reachable by booting
// the entire application, which is not a test -- it is a smoke check.

import { getFrontier } from '../crawler/Frontier.js';
import {
    listSchedules, createSchedule, updateSchedule, deleteSchedule,
    previewSchedule, runScheduleNow
} from '../crawler/RecrawlScheduler.js';
import { cronError, describeCron, nextRunAt } from '../crawler/CronSchedule.js';
import { eventLog } from '../db/database.js';

// ============================================================
// Recrawl API — bulk refresh + cron schedules
//
// This is the operator-facing half of the "the index is stale, refresh it"
// story. A single URL has /api/frontier/:urlHash/recrawl; here we go from
// one host to the whole frontier, and we can repeat the same thing on a
// schedule instead of by hand.
// ============================================================

// Validation failures raised by the scheduler are the caller's fault, not a
// server fault: they are plain `new Error('...')` with a message we chose,
// listed below. Anything whose message does not match falls through to 500
// rather than being reported as a 400 the client has no way to fix -- a
// TypeError from a null deref must not masquerade as "your cron is wrong".
const CLIENT_ERROR_PATTERNS = [
    /^name is required/,
    /^invalid cron/,
    /^scope /,          // 'scope must be one of ...' and 'scope "host" needs ...'
    /^mode must/,
    /^host scope/,
    /^crawl scope/
];
function _clientError(e) {
    const msg = (e && e.message) || 'internal error';
    if (CLIENT_ERROR_PATTERNS.some(re => re.test(msg))) {
        return { status: 400, body: { error: msg } };
    }
    return { status: 500, body: { error: msg } };
}

/** A query/page limit that survives a nonsense value instead of becoming NaN. */
function _intParam(raw, fallback, min, max) {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(n, max));
}

export function registerRecrawlRoutes(app) {

    // GET /api/recrawl/hosts — per-host counts for the site picker
    //   Query: limit?, search?
    app.get('/api/recrawl/hosts', async (req, res) => {
        try {
            const limit = _intParam(req.query.limit, 200, 1, 1000);
            res.json({ hosts: getFrontier().hosts({ limit, search: req.query.search || null }) });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/recrawl/run — refresh a set of URLs now
    //   Body: { scope?, scopeValue?, mode?, priorityBoost?, limit?, dryRun? }
    //     scope      'all-stale' (default) | 'host' | 'crawl'
    //     mode       'stale' (default, only what is due) | 'all' (everything)
    //     limit      max URLs to re-arm this run; 0 / omitted = uncapped
    //     dryRun     count and report, change nothing
    //
    // Repeating the same call is safe and is NOT an error: rows that are
    // already pending are skipped, so a second call matches nothing rather
    // than queueing everything twice. "Duplicates must not be counted" is
    // enforced by the url_hash UNIQUE constraint, not by this handler.
    app.post('/api/recrawl/run', async (req, res) => {
        try {
            const body = req.body || {};
            const scope = body.scope || 'all-stale';
            const mode = body.mode === 'all' ? 'all' : 'stale';
            const result = getFrontier().recrawl({
                scope,
                scopeValue: body.scopeValue ?? body.scope_value ?? null,
                mode,
                priorityBoost: Number.isFinite(Number(body.priorityBoost)) ? Number(body.priorityBoost) : 20,
                limit: body.limit,
                dryRun: body.dryRun === true
            });
            // recrawl() reports an unusable scope in-band (it is a normal
            // outcome, not an exception), so it becomes a 400 here rather
            // than a 200 carrying an error string.
            if (result.error) return res.status(400).json({ error: result.error, ...result });
            eventLog('recrawl.run',
                `${result.preview ? 'Preview' : 'Recrawl'}: scope=${scope} mode=${mode} ` +
                `matched=${result.matched} changed=${result.changed}${result.capped ? ' (capped)' : ''}`);
            res.json({ success: true, ...result });
        } catch (e) {
            const err = _clientError(e);
            res.status(err.status).json(err.body);
        }
    });

    // POST /api/recrawl/dedupe — collapse frontier rows that are the same
    //   page. Body: { host?, limit?, dryRun? }
    //     host     only look at one host
    //     limit    max finished rows to scan this pass; 0 = uncapped,
    //              omitted = one bounded pass (20000 rows)
    //     dryRun   report what would be merged, change nothing
    //
    // The other half of the story recrawl() tells. Re-arming a URL only
    // helps if the queue is not already holding three copies of one page,
    // because every copy is a crawl slot and a fetch. The UNIQUE index on
    // url_hash stops new copies; rows enqueued before canonicalisation
    // existed are still there, and they are why a site can look far
    // bigger than it was crawled. Running this twice reports zero the
    // second time -- after the first pass the duplicates are one row.
    app.post('/api/recrawl/dedupe', async (req, res) => {
        try {
            const body = req.body || {};
            const dryRun = body.dryRun === true;
            const result = getFrontier().dedupe({
                host: body.host || null,
                limit: body.limit,
                dryRun
            });
            eventLog('recrawl.dedupe',
                `${dryRun ? 'Preview' : 'Dedupe'}: scanned=${result.scanned} ` +
                `groups=${result.groups} removed=${result.removed} ` +
                `rehashed=${result.rehashed}${result.capped ? ' (capped)' : ''}`);
            res.json({ success: true, ...result });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // GET /api/recrawl/schedules — all configured refresh schedules
    app.get('/api/recrawl/schedules', async (req, res) => {
        try {
            res.json({ schedules: listSchedules() });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/recrawl/schedules — create a schedule (or replace one of the
    //   same name; the name is UNIQUE so this is an upsert, not a duplicate).
    //   Body: { name, cronExpr, scope?, scopeValue?, mode?, priorityBoost?,
    //           maxRows?, enabled? }
    app.post('/api/recrawl/schedules', async (req, res) => {
        try {
            const s = createSchedule(req.body || {});
            eventLog('recrawl.schedule', `Schedule saved: ${s.name} [${s.cron_expr}] ${s.description}`);
            res.json({ success: true, schedule: s });
        } catch (e) {
            const err = _clientError(e);
            res.status(err.status).json(err.body);
        }
    });

    // PUT /api/recrawl/schedules/:id — edit a schedule
    app.put('/api/recrawl/schedules/:id', async (req, res) => {
        try {
            const s = updateSchedule(Number(req.params.id), req.body || {});
            if (!s) return res.status(404).json({ error: 'schedule not found' });
            eventLog('recrawl.schedule', `Schedule updated: ${s.name} [${s.cron_expr}] ${s.description}`);
            res.json({ success: true, schedule: s });
        } catch (e) {
            const err = _clientError(e);
            res.status(err.status).json(err.body);
        }
    });

    // DELETE /api/recrawl/schedules/:id
    app.delete('/api/recrawl/schedules/:id', async (req, res) => {
        try {
            const n = deleteSchedule(Number(req.params.id));
            if (!n) return res.status(404).json({ error: 'schedule not found' });
            eventLog('recrawl.schedule', `Schedule deleted: #${req.params.id}`);
            res.json({ success: true, deleted: n });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // GET /api/recrawl/schedules/:id/preview — how many URLs would this
    //   schedule touch right now? Read-only, so it is safe to call on every
    //   keystroke in the schedule editor.
    app.get('/api/recrawl/schedules/:id/preview', async (req, res) => {
        try {
            const p = previewSchedule(Number(req.params.id));
            if (!p) return res.status(404).json({ error: 'schedule not found' });
            res.json(p);
        } catch (e) {
            const err = _clientError(e);
            res.status(err.status).json(err.body);
        }
    });

    // POST /api/recrawl/schedules/:id/run — run it right now, ignoring the
    //   cron clock. Useful for "refresh now, and keep doing this nightly".
    app.post('/api/recrawl/schedules/:id/run', async (req, res) => {
        try {
            const r = runScheduleNow(Number(req.params.id));
            if (!r) return res.status(404).json({ error: 'schedule not found' });
            eventLog('recrawl.schedule', `Schedule "${r.name}" run manually: ${r.changed} URL(s)`);
            res.json({ success: true, ...r });
        } catch (e) {
            const err = _clientError(e);
            res.status(err.status).json(err.body);
        }
    });

    // GET /api/recrawl/cron/validate?expr=... — helper for the schedule
    //   editor: is this expression legal, what does it mean, when does it
    //   next fire. Never throws, so the UI can call it while typing.
    app.get('/api/recrawl/cron/validate', async (req, res) => {
        try {
            const expr = (req.query.expr || '').toString().trim();
            if (!expr) return res.json({ valid: false, error: 'expression required' });
            const err = cronError(expr);
            if (err) return res.json({ valid: false, error: err, expr });
            const next = nextRunAt(expr, Date.now());
            res.json({
                valid: true,
                expr,
                description: describeCron(expr),
                nextRunAt: next,
                nextRunAtIso: next ? new Date(next).toISOString() : null
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
}
