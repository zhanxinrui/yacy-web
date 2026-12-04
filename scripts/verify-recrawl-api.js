// HTTP-level verification for the recrawl endpoints.
//
// Mounts the real registerRecrawlRoutes() on a bare Express app and drives
// it over a real socket, so what is under test is the wiring a browser or
// the frontend service will actually hit: method/path matching, status
// codes, body parsing and the 400-vs-500 split. The handlers themselves are
// covered by verify-recrawl-schedules.js against a real database; this file
// exists because "the route is registered" and "the route returns 200" are
// different claims.
//
// No supertest dependency: Node's built-in fetch plus an ephemeral port is
// enough, and adding a test framework to a project that has none is a worse
// trade than 20 lines of boilerplate.
//
// Usage:  node scripts/verify-recrawl-api.js

'use strict';

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createRequire } from 'module';
import { relaunchUnderBindingRuntime } from './native-binding-support.js';

// This file opens a real database, so it needs the real binding -- and
// build/Release holds exactly one, installed for the ABI the app runs on.
// Re-exec under Electron when `node` is not that runtime. Safe to place
// here: better-sqlite3 resolves its addon inside `new Database()`, not at
// import time, so nothing has touched the binding yet.
relaunchUnderBindingRuntime(import.meta.url);

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, expected, actual) {
    if (cond) passed++;
    else { failed++; failures.push({ name, expected, actual }); }
}
function eq(name, actual, expected) { ok(name, actual === expected, expected, actual); }

// ---- point the backend at a throwaway index dir ------------------------
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yacy-recrawl-api-'));
const { setServerSwitch } = await import('../backend/src/core/serverSwitch.js');
setServerSwitch({
    indexDir: tmpDir,
    getConfig: (_k, d) => d,
    getBoolean: (_k, d) => d,
    getInt: (_k, d) => d,
    getLong: (_k, d) => d,
    getFloat: (_k, d) => d,
    setConfig: () => {},
    removeConfig: () => {},
    on: () => {}
});

// express lives in backend/node_modules, and this script sits at the repo
// root, so bare 'express' would not resolve from here. Resolve it relative
// to backend/package.json instead of hardcoding a path into node_modules.
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const express = backendRequire('express');
const { getDB } = await import('../backend/src/db/database.js');
const { registerRecrawlRoutes } = await import('../backend/src/api/recrawlRoutes.js');

const db = getDB();
const NOW = Date.now();
const HOUR = 3600 * 1000;

const app = express();
app.use(express.json());
registerRecrawlRoutes(app);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, url, body) {
    const res = await fetch(base + url, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    let json = null;
    try { json = await res.json(); } catch (_) { /* non-JSON body */ }
    return { status: res.status, body: json };
}

function reset() {
    db.exec(`DELETE FROM frontier; DELETE FROM recrawl_schedules; DELETE FROM crawls;`);
}
function seed(url, host, { state = 'done', priority = 10, nextFetchAt = null } = {}) {
    const norm = new URL(url).toString();
    db.prepare(`
        INSERT INTO frontier(url, url_hash, host, priority, state,
                             discovered_at, next_fetch_at, last_fetched_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(norm, norm, host, priority, state, NOW, nextFetchAt, NOW, NOW);
    return norm;
}
const stateOf = (h) => db.prepare('SELECT state FROM frontier WHERE url_hash = ?').get(h).state;

/**
 * A row inserted the way enqueue() did before canonicalisation existed: the
 * stored url_hash is a hash of the raw URL, so two spellings of one page sit
 * in the table side by side. seed() above cannot express this -- it stores the
 * URL itself as the hash, which is never a real hash and never collides.
 */
function seedLegacy(url, host, { state = 'done' } = {}) {
    const norm = new URL(url).toString();
    const rawHash = crypto.createHash('sha256').update(norm).digest('base64').slice(0, 22);
    db.prepare(`
        INSERT INTO frontier(url, url_hash, host, priority, state,
                             discovered_at, last_fetched_at, updated_at)
        VALUES (?, ?, ?, 10, ?, ?, ?, ?)
    `).run(norm, rawHash, host, state, NOW, NOW, NOW);
    return norm;
}
const countAll = () => db.prepare('SELECT COUNT(*) AS c FROM frontier').get().c;

// ============================================================
// routes exist and answer
// ============================================================
console.log('\n=== Route surface ===');

reset();
seed('https://api.example/1', 'api.example', { nextFetchAt: NOW - HOUR });
seed('https://api.example/2', 'api.example', { nextFetchAt: NOW + HOUR });

let r = await call('GET', '/api/recrawl/hosts');
eq('GET /hosts is 200', r.status, 200);
eq('GET /hosts finds the seeded host', r.body.hosts[0].host, 'api.example');
eq('GET /hosts counts every row', r.body.hosts[0].total, 2);
eq('GET /hosts separates refreshable from the rest', r.body.hosts[0].refreshable, 2);
eq('GET /hosts counts only elapsed rows as stale', r.body.hosts[0].stale, 1);

r = await call('GET', '/api/recrawl/hosts?search=nope.example');
eq('GET /hosts?search filters', r.body.hosts.length, 0);
r = await call('GET', '/api/recrawl/hosts?limit=notanumber');
eq('a garbage limit falls back instead of erroring', r.status, 200);

// The frontier router already owns /api/frontier/:urlHash/recrawl. A bulk
// endpoint at a different path must not shadow it, and vice versa -- these
// two used to sit in the same file, so the collision was one rename away.
r = await call('POST', '/api/frontier/recrawl', {});
ok('the old single-URL path is not a bulk endpoint', r.status !== 200 || r.body.changed === undefined, 'not the bulk handler', r.body);

// ============================================================
// POST /api/recrawl/run
// ============================================================
console.log('\n=== POST /api/recrawl/run ===');

r = await call('POST', '/api/recrawl/run', { scope: 'host', scopeValue: 'api.example' });
eq('run is 200', r.status, 200);
eq('run reports success', r.body.success, true);
eq('run re-armed the stale row', r.body.changed, 1);
eq('the row is now pending', stateOf('https://api.example/1'), 'pending');
eq('the fresh row is untouched', stateOf('https://api.example/2'), 'done');

// The headline user requirement: calling it twice must not count twice.
const firstRun = r.body;
r = await call('POST', '/api/recrawl/run', { scope: 'host', scopeValue: 'api.example' });
eq('a repeat run matches nothing', r.body.matched, 0);
eq('a repeat run changes nothing', r.body.changed, 0);
eq('a repeat run did not re-boost the priority',
    db.prepare('SELECT priority AS p FROM frontier WHERE url_hash=?').get('https://api.example/1').p, 30);
ok('first run really did change one', firstRun.changed === 1, true, firstRun.changed);

r = await call('POST', '/api/recrawl/run', { scope: 'host', scopeValue: 'api.example', dryRun: true });
eq('dryRun is 200', r.status, 200);
eq('dryRun is flagged in the payload', r.body.preview, true);
eq('dryRun changes nothing', r.body.changed, 0);

r = await call('POST', '/api/recrawl/run', { scope: 'host' });
eq('a host scope with no host is a 400, not a 500', r.status, 400);
ok('and the body names the problem', r.body.error.includes('host'), true, r.body.error);

r = await call('POST', '/api/recrawl/run', { scope: 'crawl', scopeValue: 424242 });
eq('an unknown crawl is a 400', r.status, 400);

r = await call('POST', '/api/recrawl/run', { scope: 'crawl' });
eq('a crawl scope with no id is a 400', r.status, 400);

// mode:'all' is the "nightly full refresh" and must ignore next_fetch_at.
reset();
seed('https://api.example/fresh', 'api.example', { nextFetchAt: NOW + 100 * HOUR });
r = await call('POST', '/api/recrawl/run', { scope: 'host', scopeValue: 'api.example', mode: 'all' });
eq('mode "all" ignores the future next_fetch_at', r.body.changed, 1);
r = await call('POST', '/api/recrawl/run', { scope: 'host', scopeValue: 'api.example', mode: 'all' });
eq('mode "all" is still idempotent', r.body.changed, 0);

// snake_case bodies are what a raw curl user tends to send.
reset();
seed('https://api.example/snake', 'api.example', { nextFetchAt: NOW - HOUR });
r = await call('POST', '/api/recrawl/run', { scope: 'host', scope_value: 'api.example' });
eq('scope_value is accepted as well as scopeValue', r.body.changed, 1);

// An empty body is the documented default: all-stale.
reset();
seed('https://api.example/default', 'api.example', { nextFetchAt: NOW - HOUR });
r = await call('POST', '/api/recrawl/run', {});
eq('an empty body defaults to all-stale', r.body.changed, 1);
eq('and says so', r.status, 200);

// ============================================================
// POST /api/recrawl/dedupe
// ============================================================
console.log('\n=== POST /api/recrawl/dedupe ===');

// A preview has to be safe to call from a list page: it reports the merge
// without touching the queue, and it ships the sample URLs the panel shows.
reset();
seedLegacy('https://api.example/p', 'api.example');
seedLegacy('https://api.example/p?utm_source=news', 'api.example');
r = await call('POST', '/api/recrawl/dedupe', { dryRun: true });
eq('dedupe preview is 200', r.status, 200);
eq('dedupe reports success', r.body.success, true);
eq('preview counts the group', r.body.groups, 1);
eq('preview counts the spare row', r.body.duplicates, 1);
eq('preview is flagged', r.body.preview, true);
eq('preview removed nothing', r.body.removed, 0);
eq('preview left the table alone', countAll(), 2);
ok('preview names the host', r.body.hosts.includes('api.example'), true, r.body.hosts);
ok('preview ships a sample for the UI', r.body.samples[0].rows.length === 1, true, r.body.samples[0]);

r = await call('POST', '/api/recrawl/dedupe', {});
eq('the real run is 200', r.status, 200);
eq('it removed the spare row', r.body.removed, 1);
eq('the table really shrank', countAll(), 1);
eq('preview flag is off', r.body.preview, false);

r = await call('POST', '/api/recrawl/dedupe', {});
eq('a repeat pass removes nothing', r.body.removed, 0);
eq('and finds no group', r.body.groups, 0);
eq('the row count is stable', countAll(), 1);

// host scoping over the wire
reset();
seedLegacy('https://api.example/p', 'api.example');
seedLegacy('https://api.example/p?utm_source=news', 'api.example');
seedLegacy('https://other.example/p', 'other.example');
seedLegacy('https://other.example/p?utm_source=news', 'other.example');
r = await call('POST', '/api/recrawl/dedupe', { host: 'api.example' });
eq('a host-scoped run only touches that host', r.body.removed, 1);
eq('and leaves the other one intact', countAll(), 3);

// limit plumbing: the body is passed through untouched, so the endpoint must
// still answer 200 for values it cannot use rather than failing the request.
for (const [limit, uncapped, reported] of [
    [undefined, false, 20000],
    ['notanumber', false, 20000],
    [0, true, 0],
    [2, false, 2]
]) {
    r = await call('POST', '/api/recrawl/dedupe', { limit });
    eq(`limit ${JSON.stringify(limit)} is 200`, r.status, 200);
    eq(`  ...uncapped=${uncapped}`, r.body.uncapped, uncapped);
    eq(`  ...reported as ${reported}`, r.body.limit, reported);
}

r = await call('POST', '/api/recrawl/dedupe', { limit: 1 });
eq('a capped pass says so', r.body.capped, true);

// Nothing to clean is a quiet 200, not an error.
reset();
r = await call('POST', '/api/recrawl/dedupe', {});
eq('an empty table is a 200 with no groups', r.body.groups, 0);

// ============================================================
// schedule CRUD over HTTP
// ============================================================
console.log('\n=== Schedule endpoints ===');

reset();
r = await call('POST', '/api/recrawl/schedules', { name: 'nightly', cronExpr: '30 3 * * *' });
eq('POST /schedules is 200', r.status, 200);
eq('the schedule comes back', r.body.schedule.name, 'nightly');
ok('with a computed next run', r.body.schedule.next_run_at > NOW, true, r.body.schedule.next_run_at);
ok('and a human description', r.body.schedule.description.includes('3:30'), true, r.body.schedule.description);
const id = r.body.schedule.id;

r = await call('GET', '/api/recrawl/schedules');
eq('GET /schedules lists it', r.body.schedules.length, 1);

// Re-posting the same name must update, never duplicate.
r = await call('POST', '/api/recrawl/schedules', { name: 'nightly', cronExpr: '0 4 * * *' });
eq('re-posting does not duplicate', (await call('GET', '/api/recrawl/schedules')).body.schedules.length, 1);
eq('re-posting updates the expression', r.body.schedule.cron_expr, '0 4 * * *');

r = await call('PUT', `/api/recrawl/schedules/${id}`, { cronExpr: '0 5 * * 1-5', priorityBoost: 40 });
eq('PUT is 200', r.status, 200);
eq('PUT applies the boost', r.body.schedule.priority_boost, 40);
eq('PUT keeps the name', r.body.schedule.name, 'nightly');

r = await call('PUT', '/api/recrawl/schedules/999999', { cronExpr: '0 5 * * *' });
eq('PUT on a missing row is a 404', r.status, 404);

// Validation must be 400 with the reason, never a 500.
const badBodies = [
    [{ cronExpr: '0 3 * * *' }, 'name is required'],
    [{ name: 'x', cronExpr: 'nope' }, 'invalid cron'],
    [{ name: 'x', cronExpr: '0 3 * * *', scope: 'nope' }, 'scope must'],
    [{ name: 'x', cronExpr: '0 3 * * *', mode: 'nope' }, 'mode must'],
    [{ name: 'x', cronExpr: '0 3 * * *', scope: 'host' }, 'scope "host" needs']
];
for (const [body, msg] of badBodies) {
    r = await call('POST', '/api/recrawl/schedules', body);
    ok(`POST rejects "${msg}" with 400`, r.status === 400, 400, r.status);
    ok(`  ...and says why (${msg})`, (r.body.error || '').includes(msg), msg, r.body.error);
}
eq('no bad schedule reached the table', (await call('GET', '/api/recrawl/schedules')).body.schedules.length, 1);

// preview: read-only, safe to poll while editing.
reset();
seed('https://api.example/p1', 'api.example', { nextFetchAt: NOW - HOUR });
seed('https://api.example/p2', 'api.example', { nextFetchAt: NOW - HOUR });
const pv = await call('POST', '/api/recrawl/schedules', { name: 'preview-me', cronExpr: '0 3 * * *', scope: 'host', scopeValue: 'api.example' });
r = await call('GET', `/api/recrawl/schedules/${pv.body.schedule.id}/preview`);
eq('GET preview is 200', r.status, 200);
eq('preview counts the rows', r.body.matched, 2);
eq('preview changes nothing', r.body.changed, 0);
eq('preview is flagged', r.body.preview, true);
eq('preview left the rows alone', stateOf('https://api.example/p1'), 'done');
r = await call('GET', '/api/recrawl/schedules/999999/preview');
eq('preview on a missing row is a 404', r.status, 404);

// run now
r = await call('POST', `/api/recrawl/schedules/${pv.body.schedule.id}/run`);
eq('POST run is 200', r.status, 200);
eq('run queued the rows', r.body.changed, 2);
eq('the rows are pending', stateOf('https://api.example/p1'), 'pending');
r = await call('POST', `/api/recrawl/schedules/${pv.body.schedule.id}/run`);
eq('running twice does not double-count', r.body.changed, 0);
r = await call('POST', '/api/recrawl/schedules/999999/run');
eq('run on a missing row is a 404', r.status, 404);

r = await call('DELETE', `/api/recrawl/schedules/${pv.body.schedule.id}`);
eq('DELETE is 200', r.status, 200);
eq('DELETE reports the row count', r.body.deleted, 1);
eq('the schedule is gone', (await call('GET', '/api/recrawl/schedules')).body.schedules.length, 0);
r = await call('DELETE', `/api/recrawl/schedules/${pv.body.schedule.id}`);
eq('DELETE again is a 404', r.status, 404);

// ============================================================
// cron validation helper
// ============================================================
console.log('\n=== GET /api/recrawl/cron/validate ===');

r = await call('GET', '/api/recrawl/cron/validate?expr=' + encodeURIComponent('30 3 * * *'));
eq('a good expression is valid', r.body.valid, true);
ok('with a description', r.body.description.includes('3:30'), true, r.body.description);
ok('and a next fire time', r.body.nextRunAt > Date.now(), true, r.body.nextRunAt);
ok('rendered as ISO too', typeof r.body.nextRunAtIso === 'string', true, r.body.nextRunAtIso);

r = await call('GET', '/api/recrawl/cron/validate?expr=' + encodeURIComponent('61 * * * *'));
eq('a bad expression is invalid', r.body.valid, false);
ok('with the parser error', (r.body.error || '').includes('out of range'), true, r.body.error);
eq('and no next fire time', r.body.nextRunAt, undefined);

r = await call('GET', '/api/recrawl/cron/validate');
eq('an empty expression is invalid', r.body.valid, false);

// It must never 500: the editor calls this on every keystroke, including
// while the user is halfway through typing "0 3 * * *".
for (const partial of ['0', '0 3', '0 3 *', '0 3 * *', '@', '*/', '0 3 * * xyz', '0 3 * * * *']) {
    r = await call('GET', '/api/recrawl/cron/validate?expr=' + encodeURIComponent(partial));
    ok(`"${partial}" answers 200 without throwing`, r.status === 200, 200, r.status);
}

// ============================================================
await new Promise((resolve) => server.close(resolve));
db.close?.();
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) {
        console.log(`  ✗ ${f.name}\n      expected: ${JSON.stringify(f.expected)}\n      actual:   ${JSON.stringify(f.actual)}`);
    }
    process.exit(1);
}
console.log('All assertions passed.');
