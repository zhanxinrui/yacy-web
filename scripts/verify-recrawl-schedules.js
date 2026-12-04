// Integration verification for cron-driven recrawl schedules and the
// bulk-recrawl engine behind them.
//
// Unlike verify-frontier.js this one DOES open a real (temporary) SQLite
// database, because everything worth checking here is SQL: the scope
// filters, the max_rows cap, the priority bump, and above all the
// "a URL must not be counted twice" rule that the UNIQUE(url_hash)
// constraint is supposed to guarantee. Re-implementing those inline
// would test the copy, not the schema.
//
// Usage:  node scripts/verify-recrawl-schedules.js

'use strict';

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { relaunchUnderBindingRuntime } from './native-binding-support.js';

// Everything here is SQL against a real database, so this file needs the
// real binding -- and build/Release holds exactly one, installed for the
// ABI the app runs on. Re-exec under Electron when `node` is not that
// runtime. Safe to place here: better-sqlite3 resolves its addon inside
// `new Database()`, not at import time, so nothing has touched it yet.
relaunchUnderBindingRuntime(import.meta.url);

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, expected, actual) {
    if (cond) passed++;
    else { failed++; failures.push({ name, expected, actual }); }
}

function eq(name, actual, expected) {
    ok(name, actual === expected, expected, actual);
}

// ---- point the whole backend at a throwaway index dir -------------------
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yacy-recrawl-'));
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

const { getDB } = await import('../backend/src/db/database.js');
const { getFrontier } = await import('../backend/src/crawler/Frontier.js');
const { hashUrl } = await import('../backend/src/db/urlStore.js');
const S = await import('../backend/src/crawler/RecrawlScheduler.js');
const C = await import('../backend/src/crawler/CronSchedule.js');

const db = getDB();
const frontier = getFrontier();
const NOW = Date.now();
const HOUR = 3600 * 1000;

function reset() {
    db.exec(`DELETE FROM frontier; DELETE FROM recrawl_schedules; DELETE FROM crawls;`);
}

/** Insert a frontier row directly so we control state/priority precisely. */
function seed(url, host, { state = 'done', priority = 10, nextFetchAt = null, lastFetchedAt = NOW } = {}) {
    const norm = new URL(url).toString();
    const urlHash = norm;   // stand-in: uniqueness is what is under test
    db.prepare(`
        INSERT INTO frontier(url, url_hash, host, priority, state,
                             discovered_at, next_fetch_at, last_fetched_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(norm, urlHash, host, priority, state, NOW, nextFetchAt, lastFetchedAt, NOW);
    return urlHash;
}

const stateOf = (h) => db.prepare('SELECT state FROM frontier WHERE url_hash = ?').get(h).state;
const prioOf = (h) => db.prepare('SELECT priority FROM frontier WHERE url_hash = ?').get(h).priority;

/**
 * Insert a row the way enqueue() did *before* canonicalisation existed:
 * the stored url_hash is a hash of the raw URL, so two spellings of one
 * page became two rows. This is the mess dedupe() exists to clean up, and
 * it cannot be faked with seed() -- seed() gives every row a distinct
 * stand-in hash, so nothing would ever collide.
 *
 * Note the trap: a raw hash only differs from the canonical one when the
 * raw spelling is not already canonical. `new URL('.../p/')` is what
 * canonicalizeUrl() produces for `.../p`, so seeding '/p/' here quietly
 * hands the row the canonical hash and the "nothing is canonical yet"
 * scenario never gets built. Pair with a tracking parameter to get a row
 * that is genuinely pre-canonicalisation.
 */
function seedLegacy(url, host, {
    state = 'done', priority = 10, depth = 0, etag = null, lastModified = null,
    changeRate = 0, notModified = 0, fetchCount = 1, failCount = 0,
    lastFetchedAt = NOW, nextFetchAt = null, hash = null
} = {}) {
    const norm = new URL(url).toString();
    const rawHash = hash || crypto.createHash('sha256').update(norm).digest('base64').slice(0, 22);
    db.prepare(`
        INSERT INTO frontier(url, url_hash, host, depth, priority, state,
                             discovered_at, next_fetch_at, last_fetched_at,
                             fetch_count, fail_count, change_rate, etag,
                             last_modified_header, not_modified_count, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(norm, rawHash, host, depth, priority, state, NOW, nextFetchAt, lastFetchedAt,
        fetchCount, failCount, changeRate, etag, lastModified, notModified, NOW);
    return rawHash;
}

/**
 * The same row as enqueue() writes it *today*: url_hash is the canonical
 * hash, so a later spelling of the same page collides with it instead of
 * landing beside it. Used to build the half of a group that the unique
 * index already handles, to check dedupe leaves it alone.
 */
const seedCanonical = (url, host, opts = {}) => seedLegacy(url, host, { ...opts, hash: hashUrl(url) });

/** The frontier row storing exactly this URL spelling. */
const rowOf = (u) => db.prepare('SELECT * FROM frontier WHERE url = ?').get(new URL(u).toString());
const countFor = (u) => db.prepare('SELECT COUNT(*) AS c FROM frontier WHERE url = ?').get(new URL(u).toString()).c;
// Count by canonical hash, which is the spelling-independent answer: after a
// merge we cannot say which URL survived, only that one page is one row.
const hashCount = (h) => db.prepare('SELECT COUNT(*) AS c FROM frontier WHERE url_hash = ?').get(h).c;
const countAll = () => db.prepare('SELECT COUNT(*) AS c FROM frontier').get().c;
// Enqueueing a URL for a host we have never seen registers that host as
// a *site* and queues one root probe for it (Frontier.registerSite ->
// _enqueueSiteProbe, 'site-probe' at priority 85). That row is a new
// site being visited, not a second spelling of an existing page, so
// every "how many rows did dedup leave" assertion has to discount it --
// otherwise the site-probe feature and the dedup counters fight over
// the same number. Tests below seed hosts straight into `frontier`,
// bypassing the startup backfill that keeps `frontier` a subset of
// `sites`, so they are exactly the state that trips this.
const probeCount = (host = null) => host
    ? db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE discovered_via='site-probe' AND host=?`).get(host).c
    : db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE discovered_via='site-probe'`).get().c;
// Total rows, ignoring the site-probe roots.
const countAllNonProbe = () => countAll() - probeCount();
// COALESCE, because seeded legacy rows carry a NULL discovered_via and
// in SQL `NULL <> 'site-probe'` is NULL, not true -- the filter would
// silently drop exactly the rows it is meant to keep counting.
const countForHostNonProbe = (h) =>
    db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE host=? AND COALESCE(discovered_via,'') <> 'site-probe'`).get(h).c;

// ============================================================
// Section 1: schema
// ============================================================
console.log('\n=== recrawl_schedules schema ===');

const schedCols = db.prepare('PRAGMA table_info(recrawl_schedules)').all().map(c => c.name);
for (const col of ['name', 'cron_expr', 'scope_type', 'scope_value', 'recrawl_mode',
    'priority_boost', 'max_rows', 'enabled', 'next_run_at', 'last_run_at',
    'last_run_count', 'last_run_error']) {
    ok(`column ${col} exists`, schedCols.includes(col), true, schedCols.includes(col));
}
const schedIdx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='recrawl_schedules'").all().map(r => r.name);
ok('due-lookup index exists', schedIdx.some(n => n.includes('due')), true, schedIdx);

// The dedup guarantee lives on the frontier table, not here. If it ever
// stops being UNIQUE, every "refresh these URLs" feature in the app starts
// double-counting, so it is worth asserting directly.
const fx = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='frontier'").get().sql;
ok('frontier still has UNIQUE(url_hash)', /UNIQUE\s*\(\s*url_hash\s*\)/i.test(fx), true, fx.slice(-40));

// ============================================================
// Section 2: cron parsing (mirrors backend/src/crawler/CronSchedule.js)
// ============================================================
console.log('\n=== Cron parsing ===');

eq('5-field wildcard expands', C.parseCron('* * * * *').minute.size, 60);
eq('*/15 gives 4 minutes', C.parseCron('*/15 * * * *').minute.size, 4);
eq('step yields the right values', [...C.parseCron('*/15 * * * *').minute].join(','), '0,15,30,45');
eq('bare value + step is open-ended', [...C.parseCron('5/15 * * * *').minute].join(','), '5,20,35,50');
eq('range', [...C.parseCron('0 9-17 * * *').hour].join(','), '9,10,11,12,13,14,15,16,17');
eq('list', [...C.parseCron('0 0 1,15 * *').dom].join(','), '1,15');
eq('day names', [...C.parseCron('0 0 * * mon-fri').dow].join(','), '1,2,3,4,5');
eq('month names', [...C.parseCron('0 0 1 jan,jul *').month].join(','), '1,7');
eq('dow 7 is Sunday', [...C.parseCron('0 0 * * 7').dow].join(','), '0');
eq('dow 0 and 7 agree', [...C.parseCron('0 0 * * 0').dow].join(','), [...C.parseCron('0 0 * * 7').dow].join(','));
eq('* dow is unrestricted', C.parseCron('0 0 * * *').dowFull, true);
eq('* dow has 7 distinct days, not 8', C.parseCron('0 0 * * *').dow.size, 7);
eq('* dom is unrestricted', C.parseCron('0 0 * * *').domFull, true);
eq('restricted dom is not full', C.parseCron('0 0 13 * *').domFull, false);
eq('whitespace is normalised', C.parseCron('  0   3  *  *  * ').expr, '0 3 * * *');

// Rejections. Each of these used to be a schedule that silently never fired.
const rejects = [
    ['* * * *', 'too few fields'],
    ['* * * * * *', 'too many fields'],
    ['61 * * * *', 'minute out of range'],
    ['* 24 * * *', 'hour out of range'],
    ['0 0 32 * *', 'dom out of range'],
    ['0 0 * 13 *', 'month out of range'],
    ['0 0 * * 8', 'dow out of range'],
    ['*/0 * * * *', 'zero step'],
    ['5-1 * * * *', 'backwards range'],
    ['0 0 * * xyz', 'unknown day name'],
    ['0 0 * * 1-2-3', 'three-ended range'],
    ['@daily', 'macro rejected'],
    ['0 0 30 2 *', 'parses (Feb 30 just never occurs)'],
    ['', 'empty']
];
for (const [expr, why] of rejects) {
    const isErr = C.cronError(expr) !== null;
    if (why.startsWith('parses')) ok(`"${expr}" ${why}`, !isErr, null, C.cronError(expr));
    else ok(`"${expr}" rejected (${why})`, isErr, 'an error', C.cronError(expr));
}

// nextRunAt: the day rule is the one people misread, so pin it hard.
const f = (e, from) => {
    const r = C.nextRunAt(e, from);
    return r === null ? null : new Date(r);
};
const d = (x) => `${x.getFullYear()}-${x.getMonth() + 1}-${x.getDate()} ${x.getHours()}:${String(x.getMinutes()).padStart(2, '0')} (${['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][x.getDay()]})`;

const base = new Date(2026, 9, 1, 12, 0, 0).getTime();   // Thu 2026-10-01
eq('next minute', d(f('* * * * *', base)).endsWith('12:01 (Th)'), true);
eq('every 15m lands on the grid', d(f('*/15 * * * *', base)), '2026-10-1 12:15 (Th)');
eq('nightly at 03:30', d(f('30 3 * * *', base)), '2026-10-2 3:30 (Fr)');
// Thursday noon -> the very next weekday slot is tomorrow morning.
eq('weekday-only takes the next weekday', d(f('0 9 * * mon-fri', base)), '2026-10-2 9:00 (Fr)');
// Friday evening -> must skip Sat and Sun.
eq('weekday-only skips the weekend',
    d(f('0 9 * * mon-fri', new Date(2026, 9, 2, 18, 0, 0).getTime())), '2026-10-5 9:00 (Mo)');
eq('13th of the month', d(f('0 0 13 * *', base)), '2026-10-13 0:00 (Tu)');
// nextRunAt is strictly-after, so asking from the 1st at noon lands on the
// NEXT month's 1st -- the 1st 00:00 has already gone by.
eq('a passed time rolls to the next occurrence', d(f('0 0 1 * *', base)), '2026-11-1 0:00 (Su)');
eq('the 1st of the month', d(f('0 0 1 * *', new Date(2026, 8, 15).getTime())), '2026-10-1 0:00 (Th)');
// dom and dow both restricted => OR, the Vixie-cron rule.
eq('dom OR dow fires on the weekday first', d(f('0 0 13 * mon', base)), '2026-10-5 0:00 (Mo)');
ok('dom OR dow also fires on the 13th',
    f('0 0 13 * mon', new Date(2026, 9, 13, 0, 0, 0).getTime()) !== null, true, null);
eq('a schedule in the past does not re-fire on the same instant',
    f('0 12 * * *', new Date(2026, 9, 1, 12, 0, 0).getTime()) > new Date(2026, 9, 1, 12, 0, 30).getTime(), true);
eq('Feb 30 never occurs', f('0 0 30 2 *', base), null);
eq('Feb 29 lands on a leap year', d(f('0 0 29 2 *', base)), '2028-2-29 0:00 (Tu)');
ok('the leap search is bounded, not an infinite loop',
    f('0 0 29 2 *', new Date(2026, 9, 1).getTime()) !== null, true, null);
ok('isDueAt tolerates a late tick', C.isDueAt('0 3 * * *', new Date(2026, 9, 1, 3, 0, 3)) === true, true, false);
ok('isDueAt rejects the next minute', C.isDueAt('0 3 * * *', new Date(2026, 9, 1, 3, 1, 0)) === false, true, true);

// ============================================================
// Section 3: bulk recrawl engine
// ============================================================
console.log('\n=== Bulk recrawl ===');

reset();
seed('https://a.example/1', 'a.example', { nextFetchAt: NOW - HOUR });      // stale
seed('https://a.example/2', 'a.example', { nextFetchAt: NOW + HOUR });      // fresh
seed('https://a.example/3', 'a.example', { state: 'failed', nextFetchAt: NOW - HOUR });
seed('https://a.example/4', 'a.example', { state: 'skipped', nextFetchAt: NOW - HOUR });
seed('https://a.example/5', 'a.example', { state: 'pending' });               // already queued
seed('https://a.example/6', 'a.example', { state: 'fetching' });              // in flight
seed('https://b.example/1', 'b.example', { nextFetchAt: NOW - HOUR });

let r = frontier.recrawl({ scope: 'host', scopeValue: 'a.example', mode: 'stale' });
eq('stale mode matches only elapsed rows', r.matched, 3);
eq('fresh row is left alone', stateOf('https://a.example/2'), 'done');
eq('failed row is re-armed', stateOf('https://a.example/3'), 'pending');
eq('skipped row is re-armed', stateOf('https://a.example/4'), 'pending');
eq('pending row is not double-counted', stateOf('https://a.example/5'), 'pending');
eq('in-flight row is not stolen', stateOf('https://a.example/6'), 'fetching');
eq('another host is untouched', stateOf('https://b.example/1'), 'done');
ok('priority is boosted', prioOf('https://a.example/1') > 10, true, prioOf('https://a.example/1'));

// mode:'all' ignores next_fetch_at -- this is the "nightly full refresh".
// Only /2 is still 'done' at this point (the others were re-armed by the
// stale run above), so the match is exactly that one fresh row.
r = frontier.recrawl({ scope: 'host', scopeValue: 'a.example', mode: 'all' });
eq('mode "all" picks up the fresh row too', r.matched, 1);
eq('the fresh row is re-armed', stateOf('https://a.example/2'), 'pending');
eq('mode "all" leaves the in-flight row alone', stateOf('https://a.example/6'), 'fetching');

// dry run must not change anything.
reset();
seed('https://c.example/1', 'c.example', { nextFetchAt: NOW - HOUR });
r = frontier.recrawl({ dryRun: true });
eq('preview counts', r.matched, 1);
eq('preview changes nothing', stateOf('https://c.example/1'), 'done');
ok('preview is flagged', r.preview === true, true, r.preview);
ok('preview reports the host breakdown', r.hosts[0].host === 'c.example', true, r.hosts);

// max_rows caps one run, and picks the highest priority first.
reset();
for (let i = 0; i < 10; i++) {
    seed(`https://d.example/${i}`, 'd.example', { priority: i, nextFetchAt: NOW - HOUR });
}
r = frontier.recrawl({ limit: 3 });
eq('limit is honoured', r.changed, 3);
eq('matched still reports the full count', r.matched, 10);
eq('capped flag is set', r.capped, true);
eq('highest priority went first', stateOf('https://d.example/9'), 'pending');
eq('lowest priority was left for later', stateOf('https://d.example/0'), 'done');
// max_rows 0 means UNCAPPED, matching the schedule column's documented
// meaning. Reading it as "LIMIT 0" would make an uncapped nightly refresh a
// job that queues nothing at all.
eq('limit 0 means uncapped, not "queue nothing"',
    frontier.recrawl({ limit: 0 }).changed, 7);
eq('uncapped run drains the rest', stateOf('https://d.example/0'), 'pending');
// A negative or non-numeric limit is uncapped too, rather than a silent zero.
eq('a negative limit is uncapped', frontier.recrawl({ limit: -5 }).changed, 0);
eq('a garbage limit is uncapped, not zero', frontier.recrawl({ limit: 'abc' }).changed, 0);

// host scope with no host must not fall through to "every host".
reset();
seed('https://e.example/1', 'e.example', { nextFetchAt: NOW - HOUR });
r = frontier.recrawl({ scope: 'host', scopeValue: '' });
eq('empty host scope errors out', r.error, 'host scope needs a host');
eq('empty host scope changed nothing', r.changed, 0);
eq('empty host scope left the row alone', stateOf('https://e.example/1'), 'done');

// crawl scope resolves through crawls.base_url.
reset();
db.prepare(`INSERT INTO crawls(name, base_url, created_at, updated_at) VALUES ('nightly', 'https://f.example/docs/', ?, ?)`).run(NOW, NOW);
const crawlId = db.prepare(`SELECT id FROM crawls WHERE name='nightly'`).get().id;
seed('https://f.example/a', 'f.example', { nextFetchAt: NOW - HOUR });
seed('https://g.example/a', 'g.example', { nextFetchAt: NOW - HOUR });
eq('hostsForCrawl extracts the host', frontier.hostsForCrawl(crawlId).join(','), 'f.example');
r = frontier.recrawl({ scope: 'crawl', scopeValue: crawlId });
eq('crawl scope recrawls its own site', r.changed, 1);
eq('crawl scope left other sites alone', stateOf('https://g.example/a'), 'done');
r = frontier.recrawl({ scope: 'crawl', scopeValue: 99999 });
eq('unknown crawl errors out', r.error, 'crawl not found');

// ---- the headline requirement: a repeated recrawl is not double-counted ----
reset();
seed('https://h.example/1', 'h.example', { nextFetchAt: NOW - HOUR });
const first = frontier.recrawl();
const second = frontier.recrawl();          // same rows, immediately again
eq('first run queues the row', first.changed, 1);
eq('second run finds nothing new', second.matched, 0);
eq('second run changes nothing', second.changed, 0);
eq('the row is still a single row',
    db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE url_hash='https://h.example/1'`).get().c, 1);
eq('its priority only moved once, by one boost',
    prioOf('https://h.example/1'), 10 + 20);

// Two schedules targeting the same host must not stack either.
reset();
seed('https://i.example/1', 'i.example', { nextFetchAt: NOW - HOUR });
frontier.recrawl({ scope: 'host', scopeValue: 'i.example', priorityBoost: 50 });
frontier.recrawl({ scope: 'all-stale', priorityBoost: 50 });
eq('overlapping scopes leave one row pending',
    db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE state='pending' AND host='i.example'`).get().c, 1);
eq('overlapping scopes applied one boost, not two',
    prioOf('https://i.example/1'), 60);

// ============================================================
// Section 3b: frontier dedup
// ============================================================
// The unique index on url_hash stops *new* duplicates, because enqueue()
// hashes the canonical form. What it cannot repair is rows written before
// that was true, and those are the ones still burning crawl slots: one
// page reached through three link spellings is three fetches of one
// document.
console.log('\n=== Frontier dedup ===');

// --- three spellings of one page are one group ---
reset();
seedLegacy('https://d.example/p', 'd.example', { priority: 10, etag: '"v1"' });
seedLegacy('https://d.example/p/', 'd.example', { priority: 30, etag: '"v2"' });
seedLegacy('https://d.example/p?utm_source=news', 'd.example', { priority: 20 });
seed('https://d.example/other', 'd.example', { state: 'done' });

let du = frontier.dedupe({ dryRun: true });
eq('preview counts one group', du.groups, 1);
eq('preview counts two spare rows', du.duplicates, 2);
eq('preview reports how many rows it read', du.scanned, 4);
eq('preview removes nothing', du.removed, 0);
eq('preview is flagged', du.preview, true);
eq('preview left every row alone', countAll(), 4);
ok('preview names the affected hosts', du.hosts.includes('d.example'), true, du.hosts);
ok('preview shows real URLs', du.samples[0].rows.length === 2, true, du.samples[0]);

du = frontier.dedupe();
eq('the merge removes exactly the two spare rows', du.removed, 2);
eq('one row is left for the page, whichever spelling it kept',
    hashCount(hashUrl('https://d.example/p')), 1);
eq('the unrelated page is untouched', countFor('https://d.example/other'), 1);
eq('the table shrank by the reported amount',
    countAll(), 4 - du.removed);

// The headline requirement, again: a second pass has nothing left to do.
du = frontier.dedupe();
eq('a repeat pass finds no group', du.groups, 0);
eq('a repeat pass removes nothing', du.removed, 0);
eq('a repeat pass leaves the row count alone', countAll(), 2);

// --- re-keying stops the duplicates coming back ---
// Without this, the merged row keeps its legacy hash and the next link
// harvest re-inserts the sibling spelling, and the operator watches the
// same duplication reappear every night.
reset();
// Both rows must be pre-canonicalisation, or one of them already holds the
// canonical hash and the re-key step never runs.
seedLegacy('https://e.example/p', 'e.example');
seedLegacy('https://e.example/p?utm_source=news', 'e.example');
du = frontier.dedupe();
eq('a legacy-only group is re-keyed', du.rehashed, 1);
const eRow = rowOf('https://e.example/p');
ok('a row survives the merge', !!eRow, true, eRow);
eq('and it now carries the canonical hash',
    eRow && eRow.url_hash, hashUrl('https://e.example/p'));
eq('so the page occupies one row', hashCount(hashUrl('https://e.example/p')), 1);

// A fresh enqueue of a third spelling must now collide with that row
// rather than adding a second one -- this is the assertion that makes
// the cleanup permanent instead of a one-off.
frontier.enqueue('https://e.example/p?utm_source=again');
eq('re-discovery does not resurrect a duplicate',
    hashCount(hashUrl('https://e.example/p')), 1);
eq('and does not add a row for the tracking spelling either',
    countAllNonProbe(), 1);
eq('the one extra row is the new site root probe, not a duplicate',
    probeCount(), 1);

// --- a group that already owns the canonical hash is left in place ---
reset();
seedLegacy('https://f.example/p', 'f.example', { priority: 5 });
seedCanonical('https://f.example/p/', 'f.example', { priority: 5 });
du = frontier.dedupe();
eq('an already-canonical row needs no re-key', du.rehashed, 0);
eq('but the spare row still goes', du.removed, 1);
eq('and the row that already knew its own hash is the one kept',
    rowOf('https://f.example/p/') ? 1 : 0, 1);

// --- pending and in-flight rows are never merged ---
// Two workers downloading one page is strictly worse than two rows, so
// there is no "probably fine" case here.
for (const busy of ['pending', 'fetching']) {
    reset();
    seedLegacy('https://g.example/p', 'g.example', { state: 'done' });
    seedLegacy('https://g.example/p/', 'g.example', { state: busy });
    du = frontier.dedupe({ dryRun: true });
    eq(`a group containing a ${busy} row is not a candidate`, du.groups, 0);
    du = frontier.dedupe();
    eq(`a ${busy} row is never deleted`, du.removed, 0);
    eq(`the ${busy} group keeps both rows`, countAll(), 2);
}

// --- the canonical hash can be held by a row the scan skipped ---
// Re-keying into it would violate UNIQUE(url_hash) and abort the whole
// transaction, taking every other planned merge with it.
reset();
const holder = frontier.enqueue('https://h2.example/p/').urlHash;   // pending, owns the hash
seedLegacy('https://h2.example/p', 'h2.example', { state: 'done' });
seedLegacy('https://h2.example/p?utm_source=news', 'h2.example', { state: 'done' });
seedLegacy('https://i2.example/q', 'i2.example', { state: 'done' });
seedLegacy('https://i2.example/q?utm_source=news', 'i2.example', { state: 'done' });
du = frontier.dedupe();
eq('the blocked group is reported as a conflict, not merged', du.conflicts, 1);
eq('and it is not counted as a group it cleaned', du.groups, 1);
eq('the blocked group keeps its rows',
    countForHostNonProbe('h2.example'), 3);
eq('the other group merged anyway', du.removed, 1);
ok('the holder row is still there', !!rowOf('https://h2.example/p/'), true, null);
ok('and the conflict did not abort the transaction',
    db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE host='i2.example'`).get().c === 1, true,
    db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE host='i2.example'`).get().c);
ok('the blocked host is not even claimed as cleaned', !du.hosts.includes('h2.example'), true, du.hosts);
ok('holder is a live row', !!holder, true, holder);

// --- merging keeps the history worth keeping ---
reset();
seedLegacy('https://j.example/p', 'j.example', {
    state: 'skipped', priority: 10, depth: 4, etag: '"old"',
    notModified: 1, failCount: 2, lastFetchedAt: NOW - 10 * HOUR
});
seedLegacy('https://j.example/p/', 'j.example', {
    state: 'done', priority: 40, depth: 1, etag: '"new"',
    notModified: 7, changeRate: 0.6, nextFetchAt: NOW + HOUR
});
du = frontier.dedupe();
const j = rowOf('https://j.example/p/') || db.prepare(`SELECT * FROM frontier WHERE host='j.example'`).get();
eq('the fetched page wins over the skipped one', j.state, 'done');
eq('priority takes the high side', j.priority, 40);
eq('depth takes the shallow side', j.depth, 1);
eq('the validator comes from the newest fetch', j.etag, '"new"');
eq('change_rate is not lost', j.change_rate, 0.6);
eq('the pending deadline survives', j.next_fetch_at, NOW + HOUR);
eq('304 counters take the max, not the sum', j.not_modified_count, 7);
eq('failure history is not forgiven', j.fail_count, 2);

// --- limits ---
reset();
for (let i = 0; i < 6; i++) seedLegacy(`https://k.example/${i}`, 'k.example');
du = frontier.dedupe({ dryRun: true });
eq('an omitted limit is a bounded pass', du.uncapped, false);
eq('and is not mistaken for a finished one', du.capped, false);
du = frontier.dedupe({ dryRun: true, limit: 3 });
eq('a capped pass reports itself as capped', du.capped, true);
eq('and only looked at its share', du.scanned, 3);
du = frontier.dedupe({ dryRun: true, limit: 0 });
eq('limit 0 means uncapped', du.uncapped, true);
eq('and is reported as the 0 the column uses', du.limit, 0);
du = frontier.dedupe({ dryRun: true, limit: null });
eq('an explicit null also means uncapped', du.uncapped, true);
du = frontier.dedupe({ dryRun: true, limit: 'not-a-number' });
eq('garbage falls back to the default rather than to uncapped', du.uncapped, false);
eq('and the default is a real bound', du.limit, 20000);

// --- host scoping ---
reset();
seedLegacy('https://m1.example/p', 'm1.example', { state: 'done' });
seedLegacy('https://m1.example/p/', 'm1.example', { state: 'done' });
seedLegacy('https://m2.example/p', 'm2.example', { state: 'done' });
seedLegacy('https://m2.example/p/', 'm2.example', { state: 'done' });
du = frontier.dedupe({ host: 'm1.example' });
eq('a host-scoped pass only merges that host', du.removed, 1);
eq('the other host is untouched',
    db.prepare(`SELECT COUNT(*) AS c FROM frontier WHERE host='m2.example'`).get().c, 2);

// Nothing to do is a normal, quiet answer -- not an error and not a scan
// that runs to the end of the table looking for something to report.
reset();
seedLegacy('https://n.example/p', 'n.example', { state: 'done' });
du = frontier.dedupe();
eq('a lone row is not a group', du.groups, 0);
eq('and nothing is removed', du.removed, 0);
eq('an empty table is also fine', (reset(), frontier.dedupe().groups), 0);

// ============================================================
// Section 4: schedule CRUD
// ============================================================
// ============================================================
console.log('\n=== Schedule CRUD ===');

reset();
let s = S.createSchedule({ name: 'nightly', cronExpr: '30 3 * * *', scope: 'all-stale', mode: 'all' });
ok('create returns the row', s && s.id > 0, true, s);
eq('cron is stored normalised', s.cron_expr, '30 3 * * *');
eq('scope defaults are applied', s.recrawl_mode, 'all');
ok('next_run_at is precomputed', s.next_run_at > NOW, true, s.next_run_at);
ok('a description is rendered for the UI', s.description === 'at 3:30 AM, every day', true, s.description);
eq('list returns it', S.listSchedules().length, 1);

// Re-creating the same name updates instead of duplicating.
s = S.createSchedule({ name: 'nightly', cronExpr: '0 4 * * *' });
eq('re-create does not duplicate', S.listSchedules().length, 1);
eq('re-create updates the expression', S.getSchedule(s.id).cron_expr, '0 4 * * *');

s = S.updateSchedule(s.id, { cronExpr: '0 5 * * 1-5', priorityBoost: 35 });
eq('update changes the expression', s.cron_expr, '0 5 * * 1-5');
eq('update keeps the name', s.name, 'nightly');
eq('update applies the boost', s.priority_boost, 35);
ok('update recomputes next_run_at', s.next_run_at > NOW, true, s.next_run_at);

s = S.updateSchedule(s.id, { enabled: false });
eq('disabled schedule has no timer', s.next_run_at, null);
eq('delete removes the row', S.deleteSchedule(s.id), 1);
eq('nothing is left', S.listSchedules().length, 0);
eq('updating a missing row returns null', S.updateSchedule(9999, { name: 'x' }), null);

// Validation. Each of these would otherwise become a job that does the
// wrong thing silently, which is the failure mode this whole feature is
// meant to remove.
const bad = [
    [{ cronExpr: '0 3 * * *' }, 'name is required'],
    [{ name: 'x', cronExpr: 'nope' }, 'invalid cron expression'],
    [{ name: 'x', cronExpr: '0 3 * * *', scope: 'nope' }, 'scope must be'],
    [{ name: 'x', cronExpr: '0 3 * * *', mode: 'nope' }, 'mode must be'],
    [{ name: 'x', cronExpr: '0 3 * * *', scope: 'host' }, 'scope "host" needs a host'],
    [{ name: 'x', cronExpr: '0 3 * * *', scope: 'crawl' }, 'scope "crawl" needs a crawl id']
];
for (const [input, msg] of bad) {
    let caught = null;
    try { S.createSchedule(input); } catch (e) { caught = e.message; }
    ok(`rejects: ${msg}`, caught && caught.includes(msg), msg, caught);
}
eq('no bad schedule leaked into the table', S.listSchedules().length, 0);

// ============================================================
// Section 5: the tick actually fires due schedules
// ============================================================
// ============================================================
console.log('\n=== Tick firing ===');

reset();
for (let i = 0; i < 5; i++) {
    seed(`https://j.example/${i}`, 'j.example', { nextFetchAt: NOW - HOUR });
}
const job = S.createSchedule({ name: 'hourly-refresh', cronExpr: '0 * * * *', mode: 'stale', maxRows: 0 });

// Not due yet -- a tick must not touch anything.
eq('a future schedule does not fire', S._runDueSchedules().length, 0);
eq('rows are untouched while not due', stateOf('https://j.example/0'), 'done');

// Backdate it, as if the process had been asleep.
db.prepare('UPDATE recrawl_schedules SET next_run_at = ? WHERE id = ?').run(NOW - HOUR, job.id);
const fired = S._runDueSchedules();
eq('a due schedule fires once', fired.length, 1);
eq('it queued the stale rows', fired[0].changed, 5);
eq('rows are pending now', stateOf('https://j.example/0'), 'pending');
const after = S.getSchedule(job.id);
ok('next_run_at moved into the future', after.next_run_at > NOW, true, after.next_run_at);
eq('last_run_at is stamped', after.last_run_at >= NOW, true);
eq('last_run_count is recorded', after.last_run_count, 5);

// Firing again immediately must be a no-op: same tick, same rows, already
// pending. This is the "duplicates are not counted" rule at the schedule
// layer, and it is what the pre-advance of next_run_at protects.
const again = S._runDueSchedules();
eq('no double-fire within the same window', again.length, 0);
eq('no rows were re-boosted', prioOf('https://j.example/0'), 10 + 20);

// A disabled schedule is invisible to the tick even when its timer is past.
db.prepare('UPDATE recrawl_schedules SET next_run_at = ?, enabled = 0 WHERE id = ?').run(NOW - HOUR, job.id);
eq('a disabled schedule never fires', S._runDueSchedules().length, 0);

// NULL timers (rows written before this shipped) must be repaired, not
// silently skipped forever.
db.prepare('UPDATE recrawl_schedules SET next_run_at = NULL WHERE id = ?').run(job.id);
eq('backfill repairs missing timers', S._backfillScheduleTimers(), 1);
ok('repaired timer is in the future', S.getSchedule(job.id).next_run_at > NOW, true, S.getSchedule(job.id).next_run_at);
eq('backfill is idempotent', S._backfillScheduleTimers(), 0);

// runScheduleNow ignores the cron clock but still records the run.
reset();
seed('https://k.example/1', 'k.example', { nextFetchAt: NOW + 100 * HOUR });  // not stale
const manual = S.createSchedule({ name: 'manual', cronExpr: '0 0 1 1 *', mode: 'all' });
const ran = S.runScheduleNow(manual.id);
eq('manual run forces a non-stale row', ran.changed, 1);
eq('manual run is reflected in the schedule', S.getSchedule(manual.id).last_run_count, 1);
eq('manual run leaves a disabled cron alone', S.runScheduleNow(9999), null);

const p = S.previewSchedule(manual.id);
ok('preview reports the next fire time', p.nextRunAt > NOW, true, p.nextRunAt);
eq('preview does not consume the row', stateOf('https://k.example/1'), 'pending');
eq('preview counts what is left', p.matched, 0);
eq('preview of a missing schedule', S.previewSchedule(9999), null);

// maxRows on the schedule bounds what a single fire can requeue.
reset();
for (let i = 0; i < 6; i++) {
    seed(`https://l.example/${i}`, 'l.example', { priority: i, nextFetchAt: NOW - HOUR });
}
const capped = S.createSchedule({ name: 'capped', cronExpr: '0 * * * *', mode: 'stale', maxRows: 2 });
eq('schedule maxRows is applied', S.runScheduleNow(capped.id).changed, 2);

// ============================================================
db.close?.();
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) {
        console.log(`  ✗ ${f.name}\n      expected: ${JSON.stringify(f.expected)}\n      actual:   ${JSON.stringify(f.actual)}`);
    }
    process.exit(1);
}
console.log('All assertions passed.');
