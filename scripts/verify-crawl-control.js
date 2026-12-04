// scripts/verify-crawl-control.js
//
// Verifies that pause / stop / restart are real controls instead of status
// writes. Three properties, in the order they can break:
//
//   1. the decision is stored somewhere the fetch loop reads (crawlControl's
//      in-memory set, consulted by Frontier.next()), and survives a restart
//      (reconcile() rebuilds it from crawls.status on engine start);
//   2. the completion check does not overwrite a decision the operator made
//      a few milliseconds earlier;
//   3. stop and delete mean different things — stop keeps the queue so
//      restart has something to run, delete drops it.
//
// Each is asserted twice: once as a STRUCTURAL invariant over the production
// source, once as BEHAVIOUR against the real modules and a throwaway
// database. The structural half exists because the behaviour half cannot see
// a regression in a code path this script does not reach (the legacy
// crawl-queue worker, the API status codes); the behavioural half exists
// because a string can be present and the logic still be wrong.
//
// Any change to these files must be mirrored here, or the assertions stop
// guarding real behaviour:
//   backend/src/crawler/crawlControl.js
//   backend/src/crawler/Frontier.js
//   backend/src/crawler/FrontierWorker.js
//   backend/src/crawler/CrawlSwitchboard.js
//   backend/src/api/apiRoutes.js
//   backend/src/db/database.js  (frontier.crawl_id)
//
// Usage:  node scripts/verify-crawl-control.js

'use strict';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { relaunchUnderBindingRuntime } from './native-binding-support.js';

// Sections 4 and 5 open the real database, so this process has to run on the
// ABI the shipped binding was built for. Placed before any import:
// better-sqlite3 resolves its addon inside `new Database()`, not at import.
relaunchUnderBindingRuntime(import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, expected, actual) {
    if (cond) {
        passed++;
    } else {
        failed++;
        failures.push({ name, expected, actual });
    }
}

function eq(name, actual, expected) {
    ok(name, actual === expected, expected, actual);
}

function section(title) {
    console.log(`\n=== ${title} ===`);
}

function src(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/**
 * `has` / `hasnt` assert on the production source text. The needle is a
 * literal substring, not a regex, so a refactor that rewords a comment is
 * visible here as a failure — which is intended. These needles quote the
 * code that carries the invariant, and a reader of the diff should have to
 * look at this script.
 */
function has(name, file, needle) {
    ok(name, src(file).includes(needle), 'present', 'missing');
}

/** The same assertion against an already-extracted slice, not a whole file. */
function hasIn(name, text, needle) {
    ok(name, (text || '').includes(needle), 'present', 'missing');
}

function hasntIn(name, text, needle) {
    ok(name, !(text || '').includes(needle), 'absent', 'present');
}

/**
 * Extract one method body from a class source, by name. Used instead of
 * whole-file greps so that "stopCrawl does not DELETE" cannot be satisfied
 * by a DELETE that belongs to deleteCrawl.
 */
function methodBody(file, name) {
    const text = src(file);
    // `async` is part of the pattern: the legacy worker is declared
    // `async _worker(...)` and a name-only match silently returned null,
    // which every `hasntIn` below would have passed.
    const start = text.search(new RegExp(`^ {4}(?:async\\s+)?${name}\\(`, 'm'));
    if (start < 0) return null;
    const rest = text.slice(start);
    // Methods in these files are all closed by a line that is exactly four
    // spaces and a brace; nothing nested is written that way.
    const end = rest.indexOf('\n    }');
    return end < 0 ? rest : rest.slice(0, end);
}

const CTRLF = 'backend/src/crawler/crawlControl.js';
const FRONTF = 'backend/src/crawler/Frontier.js';
const WORKF = 'backend/src/crawler/FrontierWorker.js';
const MGRF = 'backend/src/crawler/CrawlSwitchboard.js';
const APIF = 'backend/src/api/apiRoutes.js';
const DBF = 'backend/src/db/database.js';

// ============================================================
// Section 1: the control state itself
// ============================================================
section('crawlControl — which statuses hold the workers');

const {
    blockCrawl, unblockCrawl, isCrawlBlocked, blockedCrawls,
    clearBlockedCrawls, isBlockingStatus, reconcile
} = await import('../backend/src/crawler/crawlControl.js');

// Only three statuses block, and they are the three an operator chooses.
// `finished` / `failed` / `stalled` must NOT block: they are outcomes, and
// holding their leftover rows behind a status nobody picked would strand
// work with `restart` as the only exit — which reads as a bug.
eq('paused blocks', isBlockingStatus('paused'), true);
eq('stopped blocks', isBlockingStatus('stopped'), true);
eq('cancelled blocks', isBlockingStatus('cancelled'), true);
eq('running does not block', isBlockingStatus('running'), false);
eq('queued does not block', isBlockingStatus('queued'), false);
eq('finished does not block', isBlockingStatus('finished'), false);
eq('failed does not block', isBlockingStatus('failed'), false);
eq('stalled does not block', isBlockingStatus('stalled'), false);
eq('null does not block', isBlockingStatus(null), false);
eq('undefined does not block', isBlockingStatus(undefined), false);
eq('an empty string does not block', isBlockingStatus(''), false);

// The set is keyed by positive integer id. A NaN id reaching here would
// make isCrawlBlocked(NaN) answer for a crawl that does not exist, and
// `crawls.id` is never <= 0, so anything else is refused rather than stored.
eq('blockCrawl accepts a numeric string', blockCrawl('4101'), 4101);
eq('a stringified id blocks', isCrawlBlocked('4101'), true);
eq('blockCrawl rejects zero', blockCrawl(0), null);
eq('blockCrawl rejects a negative id', blockCrawl(-7), null);
eq('blockCrawl rejects garbage', blockCrawl('abc'), null);
eq('blockCrawl rejects null', blockCrawl(null), null);
eq('garbage never blocks', isCrawlBlocked('abc'), false);
eq('unblock returns the id', unblockCrawl(4101), 4101);
eq('after unblock it stops blocking', isCrawlBlocked(4101), false);
blockCrawl(4102);
blockCrawl(4103);
eq('blockedCrawls lists both', blockedCrawls().sort((a, b) => a - b).join(','), '4102,4103');
clearBlockedCrawls();
eq('clear empties the set', blockedCrawls().length, 0);

// ============================================================
// Section 2: reconcile — a pause must survive a process restart
// ============================================================
section('crawlControl — reconcile() rebuilds the cache from the DB');

/** Stub db: reconcile only ever calls db.prepare(...).all(). */
function stubDb(rows, { throwOnPrepare = false } = {}) {
    return {
        prepare() {
            if (throwOnPrepare) throw new Error('no such table: crawls');
            return { all: () => rows };
        }
    };
}

{
    clearBlockedCrawls();
    const r = reconcile(stubDb([
        { id: 1, status: 'paused' },
        { id: 2, status: 'running' },
        { id: 3, status: 'stopped' },
        { id: 4, status: 'cancelled' },
        { id: 5, status: 'finished' },
        { id: 6, status: 'failed' },
        { id: 7, status: 'stalled' }
    ]));
    eq('reconcile holds exactly the parked ids', r.blocked.join(','), '1,3,4');
    eq('it counts every status it saw', r.byStatus.running, 1);
    eq('and the finished rows too', r.byStatus.finished, 1);
    eq('a paused crawl is blocked after reconcile', isCrawlBlocked(1), true);
    eq('a stalled crawl is not', isCrawlBlocked(7), false);
}

// reconcile() must also UN-block. The set is process memory; a crawl that
// was stopped, the process restarted, and the operator pressed resume before
// this ran would otherwise stay frozen with no entry in the UI saying so.
{
    clearBlockedCrawls();
    blockCrawl(2);
    blockCrawl(9);
    const r = reconcile(stubDb([
        { id: 2, status: 'running' },
        { id: 9, status: 'paused' }
    ]));
    eq('a running row drops its stale block', isCrawlBlocked(2), false);
    eq('a parked row keeps one', isCrawlBlocked(9), true);
    eq('and the report matches', r.blocked.join(','), '9');
}

// A brand-new database has no crawls table yet. This runs inside
// CrawlManager.start(), so throwing here would take the crawler down at boot.
{
    const r = reconcile(stubDb([], { throwOnPrepare: true }));
    eq('a missing table is not fatal', r.blocked.length, 0);
    eq('and reports no statuses', Object.keys(r.byStatus).length, 0);
    eq('reconcile tolerates a null db', reconcile(null).blocked.length, 0);
}

// ============================================================
// Section 3: structural invariants on the hot path
// ============================================================
section('structure — the fetch loop consults the control state');

has('the frontier imports the predicate', FRONTF,
    `import { isCrawlBlocked } from './crawlControl.js';`);
has('next() holds a parked crawl before claiming it', FRONTF,
    'if (row.crawl_id != null && isCrawlBlocked(row.crawl_id)) {');
// Paused rows stay 'pending'. Writing 'failed' would push them into
// Frontier.fail()'s exponential backoff, spending retry budget on hosts the
// operator parked, and would leave them 'failed' after a resume. Scoped to
// next() because the rest of the file legitimately writes that state.
const NEXT_BODY = methodBody(FRONTF, 'next');
ok('Frontier.next() is locatable for slicing', NEXT_BODY !== null, 'a body', 'null');
hasntIn('a parked row is never marked failed', NEXT_BODY, "'failed'");
hasIn('a parked row is deferred instead', NEXT_BODY,
    'this._deferCandidate(row.id, now);');

// Unattributed rows (crawl_id IS NULL) belong to no task — LAN-scan roots,
// sitemap seeds — and must never be held back by some other crawl's pause.
has('unattributed rows are exempted by the null test', FRONTF,
    'row.crawl_id != null && isCrawlBlocked');

// The claim-time deny re-check lives in the same loop as the pause skip. If
// it were only in enqueue(), a range added mid-crawl would keep fetching
// everything already queued, which is the opposite of why it was added.
has('addresses are re-checked at claim time', FRONTF, 'if (isIpBlocked(row.host)) {');
has('and URL patterns too', FRONTF, 'if (isBlacklisted(row.url)) {');

has('the worker pool keeps its own last-line check', WORKF,
    'if (isIpBlocked(task.host)) {');
has('and releases rather than fails the row', WORKF,
    "this.frontier.release(task.url_hash, { reason: 'ip_blacklisted' });");

section('structure — status writes and block calls stay paired');

has('engine start re-holds what the operator parked', MGRF,
    'const { blocked } = reconcileCrawlControl(getDB());');
has('_checkCrawlComplete reads the current status', MGRF,
    'const parked = cur && isBlockingStatus(cur.status);');
has('_checkCrawlComplete keeps a parked status', MGRF,
    "const status = parked ? cur.status : (remaining === 0 ? 'finished' : 'running');");
// The bug this pins: the completion check used to write
// `status = running|finished` unconditionally, a few milliseconds after the
// user pressed pause, so the task flipped straight back to 'running'.
hasntIn('_checkCrawlComplete writes status unconditionally',
    methodBody(MGRF, '_checkCrawlComplete'),
    "const status = remaining === 0 ? 'finished' : 'running';");

// Legacy crawl-queue loop. It does not fetch today — the FrontierWorker pool
// does — but the two must agree if it is ever revived, and the checkpoint is
// placed before the task is taken, not after the fetch.
{
    const body = methodBody(MGRF, '_worker') || '';
    has('the legacy worker has a control checkpoint', MGRF,
        "if (!ctrl || ctrl.status === 'paused' || ctrl.status === 'stopped') return;");
    const checkpoint = body.indexOf("SELECT status FROM crawls WHERE id = ?");
    const claim = body.indexOf("SELECT * FROM crawl_queue");
    ok('the checkpoint runs before the task is taken',
        checkpoint >= 0 && claim >= 0 && checkpoint < claim,
        'checkpoint < claim', `checkpoint=${checkpoint} claim=${claim}`);
}

section('structure — stop keeps the queue, delete drops it');

{
    const stop = methodBody(MGRF, 'stopCrawl') || '';
    const del = methodBody(MGRF, 'deleteCrawl') || '';
    const restart = methodBody(MGRF, 'restartCrawl') || '';
    const pause = methodBody(MGRF, 'pauseCrawl') || '';
    const resume = methodBody(MGRF, 'resumeCrawl') || '';

    // Every slice below is an `includes` / `not includes` pair, and a slice
    // that came back empty would pass all the `not includes` ones silently.
    // The extraction is asserted first so that a renamed or re-indented
    // method fails here instead of turning the section green.
    eq('all five control methods are locatable by name',
        [stop, del, restart, pause, resume].filter(Boolean).length, 5);
    eq('the completion check is locatable too',
        methodBody(MGRF, '_checkCrawlComplete') !== null, true);

    hasIn('stop sets the stopped status', stop, "SET status = 'stopped'");
    hasIn('stop holds the workers', stop, 'blockCrawl(crawl.id)');
    hasIn('stop puts in-flight rows back to pending', stop, "SET status = 'pending'");
    hasntIn('stop does not delete the queue', stop, 'DELETE FROM');
    hasntIn('stop does not touch the frontier', stop, 'frontier');

    hasIn('delete drops the crawl_queue rows', del, 'DELETE FROM crawl_queue WHERE crawl_id = ?');
    hasIn('delete drops the frontier rows', del, 'DELETE FROM frontier WHERE crawl_id = ?');
    hasIn('delete drops the task row', del, 'DELETE FROM crawls WHERE id = ?');
    hasIn('delete releases the block', del, 'unblockCrawl(crawl.id)');

    hasIn('pause parks the task', pause, "SET status = 'paused'");
    hasIn('pause holds the workers', pause, 'blockCrawl(crawl.id)');
    hasIn('resume clears the status', resume, "SET status = 'running'");
    hasIn('resume releases the block', resume, 'unblockCrawl(crawl.id)');
    // next() defers a parked crawl's rows so one stopped task cannot hold the
    // candidate window open. Without this re-arm a resumed crawl would sit
    // idle for up to CANDIDATE_DEFER_MS while the UI said 'running'.
    hasIn('resume re-arms its own queued rows', resume,
        "AND state = 'pending' AND next_fetch_at > ?");

    hasIn('restart re-arms finished rows', restart, "AND state IN ('done', 'skipped', 'failed')");
    hasIn('restart releases in-flight rows', restart, "AND status = 'fetching'");
    hasIn('restart releases the block', restart, 'unblockCrawl(crawl.id)');
    hasIn('restart only retries failures when asked', restart, 'if (retryFailed) {');
}

section('structure — the control API reports real status codes');

{
    const api = src(APIF);
    const routes = [
        "app.post('/api/crawl/:id/pause'",
        "app.post('/api/crawl/:id/resume'",
        "app.post('/api/crawl/:id/stop'",
        "app.post('/api/crawl/:id/restart'",
        "app.delete('/api/crawl/:id'",
        "app.get('/api/crawl/control'",
        "app.post('/api/crawl/control/start'",
        "app.post('/api/crawl/control/stop'"
    ];
    for (const r of routes) has(`registered ${r}`, APIF, r);

    // Express matches within a method in registration order. With
    // `/api/crawl/:id` declared first, a GET of /api/crawl/control reaches it
    // with id='control', parseInt gives NaN, and the caller is told the task
    // does not exist — a 404 that points at the wrong thing entirely.
    const controlAt = api.indexOf("app.get('/api/crawl/control'");
    const byIdAt = api.indexOf("app.get('/api/crawl/:id'");
    ok('/api/crawl/control is declared before /api/crawl/:id',
        controlAt >= 0 && byIdAt >= 0 && controlAt < byIdAt,
        'control first', `control=${controlAt} byId=${byIdAt}`);

    // Every per-crawl control route must map { ok: false } onto 404. They
    // used to UPDATE ... WHERE id = ? against a row that might not exist and
    // answer { success: true } regardless, so a stale UI tab got a green
    // check for a task that had been deleted in another one.
    for (const m of ['pause', 'resume', 'stop', 'restart']) {
        const at = api.indexOf(`app.post('/api/crawl/:id/${m}'`);
        const body = api.slice(at, at + 600);
        ok(`POST /:id/${m} answers 404 when the task is gone`,
            body.includes("res.status(404).json({ error: r.error })"),
            '404 on !ok', 'missing');
    }
    const delAt = api.indexOf("app.delete('/api/crawl/:id'");
    ok('DELETE /:id answers 404 when the task is gone',
        api.slice(delAt, delAt + 600).includes("res.status(404).json({ error: r.error })"),
        '404 on !ok', 'missing');
}

section('structure — frontier rows carry their owning crawl');

has('frontier has a crawl_id column', DBF, 'crawl_id INTEGER');
// Without this the pause checkpoint in next() has nothing to test: rows
// would be anonymous and a per-crawl hold would be unimplementable.
has('the frontier delete on task removal is keyed by it', MGRF,
    'DELETE FROM frontier WHERE crawl_id = ?');

// A rule about the schema file rather than about this feature, and the
// reason it is written as a loop: SCHEMA is executed BEFORE _migrate, so an
// index over a column _migrate adds is built against a column that does not
// exist yet on any install that already has the table. `CREATE TABLE IF NOT
// EXISTS` is a no-op there. The exec then aborts where it stands, every
// statement after it is skipped, and _migrate — the thing that would have
// added the column — is never reached at all, because getDB() caches its
// handle before the migration runs. Section 6 walks that path for real.
{
    const text = src(DBF);
    const open = text.indexOf('const SCHEMA = `');
    const body = text.indexOf('`', open + 15);
    const close = body < 0 ? -1 : text.indexOf('`', body + 1);
    const schema = close < 0 ? null : text.slice(body + 1, close);
    ok('the SCHEMA script is locatable for slicing', schema !== null, 'a body', 'null');
    const alter = /ALTER TABLE (\w+) ADD COLUMN (\w+)/g;
    let m;
    let seen = 0;
    while ((m = alter.exec(text))) {
        seen++;
        hasntIn(`SCHEMA declares no index over ${m[1]}.${m[2]}`, schema,
            `ON ${m[1]}(${m[2]}`);
    }
    // A regex that matches nothing makes the loop above assert nothing, and
    // the absence of assertions is not a pass.
    ok('the migration really does add columns to check', seen > 0, 'some ALTERs', seen);
}

// ============================================================
// Section 4: behaviour against a throwaway database
// ============================================================
section('CrawlManager — pause / stop / restart / delete on real rows');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yacy-crawl-control-'));
const sbStub = {
    indexDir: tmpDir,
    getConfig: (k, d) => d,
    getBoolean: (k, d) => d,
    getInt: (_k, d) => d,
    getLong: (_k, d) => d,
    getFloat: (_k, d) => d,
    setConfig: () => {},
    removeConfig: () => {},
    on: () => {}
};
const { setServerSwitch } = await import('../backend/src/core/serverSwitch.js');
setServerSwitch(sbStub);
const { getDB } = await import('../backend/src/db/database.js');
const db = getDB();

const manager = (await import('../backend/src/crawler/CrawlSwitchboard.js')).getCrawlManager();

const NOW = Date.now();
function addQueueRow(crawlId, url, status) {
    db.prepare(`
        INSERT INTO crawl_queue(crawl_id, url, url_hash, depth, status, attempts,
            discovered_at, updated_at)
        VALUES (?, ?, ?, 0, ?, 0, ?, ?)
    `).run(crawlId, url, `q-${Buffer.from(url).toString('hex')}`, status, NOW, NOW);
}
function addFrontierRow(crawlId, url, state, nextFetchAt) {
    db.prepare(`
        INSERT INTO frontier(url, url_hash, host, state, priority, discovered_at,
            next_fetch_at, crawl_id, updated_at)
        VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)
    `).run(url, `f-${Buffer.from(url).toString('hex')}`,
        new URL(url).host, state, NOW, nextFetchAt, crawlId, NOW);
}
const countRows = (table, crawlId) =>
    db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE crawl_id = ?`).get(crawlId).c;
const statusOf = (id) => db.prepare('SELECT status FROM crawls WHERE id = ?').get(id)?.status;

/**
 * A task plus a known amount of work of its own.
 *
 * createCrawl() seeds one crawl_queue row and one frontier row for the base
 * URL, so the row counts are read back instead of assumed. "Stop kept my two
 * rows" written against a literal two is wrong on both sides of the
 * comparison the moment the seed is counted too.
 */
function newTask(name, base) {
    const id = manager.createCrawl({
        name, baseUrl: base, depth: 1, maxPages: 20, maxPagesPerHost: 5,
        initiator: 'verify'
    });
    addQueueRow(id, `${base}a`, 'fetching');
    addQueueRow(id, `${base}b`, 'pending');
    addFrontierRow(id, `${base}a`, 'pending', null);
    addFrontierRow(id, `${base}b`, 'pending', null);
    addFrontierRow(id, `${base}c`, 'done', null);
    return { id, q: countRows('crawl_queue', id), f: countRows('frontier', id) };
}

/** Rows of this task that restartCrawl() is defined to re-arm. */
const armable = (id) => db.prepare(
    `SELECT COUNT(*) AS c FROM frontier WHERE crawl_id = ?
     AND state IN ('done', 'skipped', 'failed')`).get(id).c;
const pendingRows = (id) => db.prepare(
    `SELECT COUNT(*) AS c FROM frontier WHERE crawl_id = ? AND state = 'pending'`).get(id).c;

// ---- 4a. pause ----
{
    const { id, q, f } = newTask('cc-pause', 'http://pause.invalid.test/');
    eq('a new task starts queued', statusOf(id), 'queued');
    const r = manager.pauseCrawl(id);
    eq('pause reports ok', r.ok, true);
    eq('pause writes paused', statusOf(id), 'paused');
    eq('pause holds the workers', isCrawlBlocked(id), true);
    eq('pause keeps every queue row', countRows('crawl_queue', id), q);
    eq('pause keeps every frontier row', countRows('frontier', id), f);

    // The restart-survival path, end to end: reconcile() is what
    // CrawlManager.start() calls, and it has to read this task back as held.
    clearBlockedCrawls();
    eq('forgetting the block is observable', isCrawlBlocked(id), false);
    const rec = reconcile(getDB());
    ok('reconcile re-holds a paused task from the real DB',
        rec.blocked.includes(id), 'in blocked', JSON.stringify(rec.blocked));
}

// ---- 4b. resume re-arms its own deferred rows ----
{
    const { id } = newTask('cc-resume', 'http://resume.invalid.test/');
    manager.pauseCrawl(id);
    // Simulate what next() did to this crawl's rows while it was parked.
    const deferred = pendingRows(id);
    db.prepare(`UPDATE frontier SET next_fetch_at = ? WHERE crawl_id = ? AND state = 'pending'`)
        .run(Date.now() + 60000, id);
    const r = manager.resumeCrawl(id);
    eq('resume writes running', statusOf(id), 'running');
    eq('resume releases the block', isCrawlBlocked(id), false);
    eq('resume re-arms exactly the rows that were parked', r.rearmed, deferred);
    ok('and the whole task was parked', deferred > 0, 'some rows', deferred);
    eq('and they are eligible now', db.prepare(
        `SELECT COUNT(*) AS c FROM frontier WHERE crawl_id = ? AND state = 'pending'
         AND (next_fetch_at IS NULL OR next_fetch_at <= ?)`).get(id, Date.now()).c, deferred);
}

// ---- 4c. stop: parked, but nothing is lost ----
{
    const { id, q, f } = newTask('cc-stop', 'http://stop.invalid.test/');
    const r = manager.stopCrawl(id);
    eq('stop writes stopped', statusOf(id), 'stopped');
    eq('stop holds the workers', isCrawlBlocked(id), true);
    eq('stop releases the in-flight row', r.released, 1);
    eq('so nothing is left claiming to be fetching', db.prepare(
        `SELECT COUNT(*) AS c FROM crawl_queue WHERE crawl_id = ? AND status = 'fetching'`)
        .get(id).c, 0);
    eq('stop keeps every queue row', countRows('crawl_queue', id), q);
    eq('stop keeps every frontier row', countRows('frontier', id), f);

    // Stop is not delete: a later restart has the same work to run.
    const before = armable(id);
    const rs = manager.restartCrawl(id);
    eq('restart unblocks', isCrawlBlocked(id), false);
    eq('restart returns the task to running', statusOf(id), 'running');
    eq('restart re-arms every finished row of this task', rs.rearmed, before);
    ok('and there was a finished row to re-arm', before > 0, 'some rows', before);
    eq('restart without the flag leaves failures alone', rs.retried, 0);
    eq('after restart the queue is whole again', countRows('frontier', id), f);

    // stopCrawl against a task that is not there. _requireCrawl() exists for
    // this: the old code UPDATEd zero rows and reported success.
    const missing = manager.stopCrawl(999999);
    eq('stop on a missing task says not_found', missing.ok, false);
    eq('and names the reason', missing.error, 'not_found');
    eq('a non-numeric id is not_found too', manager.pauseCrawl('abc').ok, false);
    eq('and a zero id as well', manager.restartCrawl(0).ok, false);
}

// ---- 4d. delete drops the rows and the block ----
{
    const { id } = newTask('cc-delete', 'http://delete.invalid.test/');
    manager.stopCrawl(id);
    eq('stopped task is blocked', isCrawlBlocked(id), true);
    const r = manager.deleteCrawl(id);
    eq('delete reports ok', r.ok, true);
    eq('delete removes the frontier rows', countRows('frontier', id), 0);
    eq('delete removes the queue rows', countRows('crawl_queue', id), 0);
    eq('delete removes the task row', statusOf(id), undefined);
    // A stopped task's block lives only in memory. If delete left it behind,
    // the id would be held forever with nothing in the UI to point at.
    eq('delete releases the block', isCrawlBlocked(id), false);
    eq('deleting twice says not_found', manager.deleteCrawl(id).ok, false);
}

// ============================================================
// Section 5: the pause checkpoint actually holds a row
// ============================================================
section('Frontier.next() — a parked crawl yields nothing');

const { getFrontier } = await import('../backend/src/crawler/Frontier.js');
const frontier = getFrontier();

{
    const held = manager.createCrawl({
        name: 'cc-held', baseUrl: 'http://held.invalid.test/', depth: 1,
        maxPages: 5, initiator: 'verify'
    });
    const free = manager.createCrawl({
        name: 'cc-free', baseUrl: 'http://free.invalid.test/', depth: 1,
        maxPages: 5, initiator: 'verify'
    });
    // The candidate window is the whole frontier ordered by priority, and
    // sections 4a-4d left their own rows in it. Emptied here so that "which
    // row came back" has exactly one cause: the control state, not whatever
    // an earlier sub-test parked. Done after createCrawl, which seeds a row
    // of its own for each of the two tasks above.
    db.prepare('DELETE FROM frontier').run();
    eq('the window is empty to start', frontier.next('verify-worker', 0), null);

    // Higher priority than the unheld task, so the only reason it is not
    // returned is the hold. Without that inversion a pass here could mean
    // the ordering decided it, not the checkpoint.
    const HELD = 'http://held.invalid.test/index.html';
    const FREE = 'http://free.invalid.test/index.html';
    const r1 = frontier.enqueue(HELD, { crawlId: held, priority: 900 });
    const r2 = frontier.enqueue(FREE, { crawlId: free, priority: 10 });
    eq('the parked task\'s url is enqueued', r1.inserted, true);
    eq('and the running one too', r2.inserted, true);

    const rowOf = (url, col) =>
        db.prepare(`SELECT ${col} AS v FROM frontier WHERE url = ?`).get(url).v;

    manager.pauseCrawl(held);
    const task = frontier.next('verify-worker', 0);
    eq('next() skips the higher-priority parked row', task?.url, FREE);
    eq('the parked row is still pending', rowOf(HELD, 'state'), 'pending');
    // Deferred, not left immediately eligible: a parked crawl would
    // otherwise be re-read on every one of the ~16 workers' next pass and
    // hold the candidate window open for work nobody wants done yet.
    ok('the parked row is pushed out of the window',
        rowOf(HELD, 'next_fetch_at') > Date.now(),
        'next_fetch_at in the future', rowOf(HELD, 'next_fetch_at'));

    manager.resumeCrawl(held);
    // resumeCrawl re-arms this crawl's own rows, so there is no need to wait
    // out the defer window to get work back.
    eq('after resume its row is claimable',
        frontier.next('verify-worker', 0)?.url, HELD);

    // ---- the deny list at claim time, on work already queued ----
    const { addCidr, removeCidr, ruleHits } = await import('../backend/src/data/ipBlacklist.js');
    const DENIED = 'http://8.15.213.9/page';
    eq('an undenied address queues', frontier.enqueue(DENIED, { priority: 950 }).inserted, true);
    const rule = addCidr('8.15.213.0/24', { description: 'verify-crawl-control' });
    eq('the rule was created', rule.created, true);
    // This row is already in the frontier and outranks everything else, so
    // the only way it is not returned is the re-check inside next(). Both
    // other rows are 'fetching' by now, which makes the refusal exact:
    // nothing else could have been handed out instead.
    eq('a rule added mid-crawl refuses what is already queued',
        frontier.next('verify-worker', 0), null);
    eq('and the denied row is left pending', rowOf(DENIED, 'state'), 'pending');
    // The per-rule counter is what lets the UI say "this row has fired N
    // times"; a global total cannot answer that about a specific range. It
    // is asserted as growth, not as a number: enqueue of an address also
    // seeds a host-root row, so one denied URL can legitimately be refused
    // more than once.
    const hitsWithRule = ruleHits()[String(rule.id)] || 0;
    ok('the claim-time refusal is counted against that rule',
        hitsWithRule > 0, 'at least one hit', hitsWithRule);

    const { invalidateBlacklistCache } = await import('../backend/src/data/Blacklist.js');
    invalidateBlacklistCache();
    removeCidr('8.15.213.0/24');
    eq('and a deleted rule stops accumulating hits', ruleHits()[String(rule.id)], undefined);
    // Refusing a row defers it, so it stays un-claimable for one
    // CANDIDATE_DEFER_MS even after the rule is gone — the row was never
    // failed, only held back. Time is moved forward rather than waited out.
    db.prepare(`UPDATE frontier SET next_fetch_at = ? WHERE host = '8.15.213.9'`)
        .run(Date.now() - 1);
    eq('removing the rule makes it crawlable again',
        frontier.next('verify-worker', 0)?.url, DENIED);

    // An unattributed row belongs to no task and is never held back by
    // somebody else's pause. Both tasks above are parked now, so the only
    // thing next() could possibly return is this row.
    manager.pauseCrawl(free);
    manager.pauseCrawl(held);
    const UNATTR = 'http://unattributed.invalid.test/x';
    frontier.enqueue(UNATTR, { priority: 990 });
    eq('a crawl_id NULL row is still served',
        frontier.next('verify-worker', 0)?.url, UNATTR);
    manager.resumeCrawl(free);
    manager.resumeCrawl(held);
}

// ============================================================
// Section 6: the upgrade path, on an install that already has a frontier
// ============================================================
section('upgrade — an existing database gains crawl_id and still boots');

{
    // Simulated by taking the column back off the throwaway database the
    // sections above built. That leaves a frontier table written by an older
    // version of this program with every neighbouring table intact, which is
    // the state a real peer's index is in on the first boot after a schema
    // change — and it is the state a fresh tmp dir can never show, which is
    // why this feature's own tests all passed while the upgrade was broken.
    db.exec('DROP INDEX IF EXISTS idx_frontier_crawl');
    db.exec('ALTER TABLE frontier DROP COLUMN crawl_id');
    const oldShape = db.prepare('PRAGMA table_info(frontier)')
        .all().map(c => c.name).includes('crawl_id');
    // Asserted, because a DROP COLUMN that silently failed (a SQLite too old
    // for it, an index still holding the column) would leave this section
    // testing a brand new install and calling it a pass.
    eq('the table really is the old shape now', oldShape, false);

    // getDB() caches its handle for the life of the process, so the only way
    // back through the boot path is to close it first, exactly as a restart
    // would.
    const { closeDB } = await import('../backend/src/db/database.js');
    closeDB();
    let upgraded = null;
    let bootError = null;
    try {
        upgraded = getDB();
    } catch (e) {
        bootError = e.message;
    }
    // The failure this exists to catch: on the broken ordering this is
    // `no such column: crawl_id`, thrown out of getDB() on boot, with a
    // half-built schema and no migration ever attempted.
    ok('booting an existing install does not throw', bootError === null, 'no error', bootError);
    if (!upgraded) {
        ok('and there is a database to assert against', false, 'a handle', 'null');
    } else {
        const cols = upgraded.prepare('PRAGMA table_info(frontier)').all().map(c => c.name);
        ok('the migration adds the column to the existing table',
            cols.includes('crawl_id'), 'crawl_id', cols.join(','));
        const idx = upgraded.prepare('PRAGMA index_list(frontier)').all().map(i => i.name);
        ok('and the index the pause filter is queried through',
            idx.includes('idx_frontier_crawl'), 'idx_frontier_crawl', idx.join(','));
        // `sites` is declared after the frontier indexes, so an exec that
        // aborted where the index stood leaves it missing. This is the
        // difference between "boot threw" and "boot quietly built half a
        // database", and only the second one is hard to notice.
        eq('every statement after the frontier indexes still ran',
            upgraded.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
                AND name = 'sites'`).all().length, 1);
        // What the crawler actually does with the column, on the upgraded
        // table rather than on a freshly created one.
        upgraded.prepare(`
            INSERT INTO frontier(url, url_hash, host, state, priority,
                discovered_at, next_fetch_at, crawl_id, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run('http://upgrade.invalid.test/', 'u-upgrade', 'upgrade.invalid.test',
            'pending', 1, Date.now(), Date.now(), 42, Date.now());
        eq('a frontier row can be written with an owner',
            upgraded.prepare(`SELECT crawl_id FROM frontier WHERE url_hash = 'u-upgrade'`)
                .get().crawl_id, 42);
        eq('and read back through the pause filter',
            upgraded.prepare(`SELECT url FROM frontier
                WHERE crawl_id = 42 AND state = 'pending'`).get().url,
            'http://upgrade.invalid.test/');
    }
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-crawl-control: ${passed} passed, ${failed} failed`);
if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) {
        console.log(`  ✗ ${f.name}`);
        console.log(`    expected: ${JSON.stringify(f.expected)}`);
        console.log(`    actual:   ${JSON.stringify(f.actual)}`);
    }
    process.exit(1);
} else {
    console.log('All assertions passed.');
    fs.rmSync(tmpDir, { recursive: true, force: true });
}
