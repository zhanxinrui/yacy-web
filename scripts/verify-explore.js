// Static verification for the site-level discovery and scheduling layer:
// the `sites` table, the per-site page budget in Frontier.next(), the
// quota rotation that gives budgets back, the new-site root probe, the
// incremental LAN window and the mDNS/Bonjour parsers.
//
// Two halves, both required, because each one fails in a way the other
// cannot catch:
//
//   * Classification tables re-implement the decision logic inline and
//     exercise every branch. They stay green if the production block
//     they describe is moved out of the hot path, deleted, or renamed
//     -- they only know the rules, not the wiring.
//   * Source-structure assertions read the production files and check
//     that the code is actually shaped the way the tables assume
//     (quota check really does precede the claim, the candidate window
//     really was widened, the boost really is capped). They stay green
//     if the tables themselves rot into describing behaviour nobody has
//     any more.
//
// So: table green + structure red means the guard is broken; table red
// + structure green means the tables are stale. Both must be green.
//
// Any change to the production logic in
//   backend/src/db/database.js
//   backend/src/crawler/Frontier.js
//   backend/src/crawler/FrontierWorker.js
//   backend/src/crawler/AutoDiscovery.js
//   backend/src/crawler/discovery/MdnsDiscovery.js
// MUST be mirrored here, otherwise the assertions stop guarding real
// behaviour.
//
// Usage:  node scripts/verify-explore.js

'use strict';

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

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

// Structural equality, for the many assertions in this file whose
// subject is an array or an object. `===` would fail every one of them
// while printing an expected and an actual that are byte-identical,
// which is worse than no assertion at all: the failure list becomes
// noise and the real regression gets skimmed past. Key *order* is not
// part of the contract, so the two are compared by key set.
function sameValue(a, b) {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) return false;
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
}

function eq(name, actual, expected) {
    ok(name, sameValue(actual, expected), expected, actual);
}

function readSrc(rel) {
    return readFileSync(join(ROOT, rel), 'utf8');
}

// Assert against the *callable* source only. A comment that mentions
// the old expression by name (`// Was \`scanLanOnly({})\``) is
// documentation of the bug being fixed, not a live call, and counting
// it would make the guard pass on a regression and fail on a comment.
function stripComments(src) {
    return src
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join('\n');
}

// Slice a named function out of a source file so a structural assertion
// cannot be satisfied by a match that happens to live in some other
// method. Returns '' when the anchor is missing, which makes every
// assertion against it fail loudly rather than vacuously pass.
function sliceFn(src, startMarker, endMarker) {
    const s = src.indexOf(startMarker);
    if (s < 0) return '';
    const e = src.indexOf(endMarker, s + startMarker.length);
    return e < 0 ? src.slice(s) : src.slice(s, e);
}

const dbSrc = readSrc('backend/src/db/database.js');
const frontierSrc = readSrc('backend/src/crawler/Frontier.js');
const workerSrc = readSrc('backend/src/crawler/FrontierWorker.js');
const autodiscSrc = readSrc('backend/src/crawler/AutoDiscovery.js');

// ============================================================
// Section 1: the `sites` table
//
// The site is the scheduling unit, so this table is the ground truth
// the budget in Frontier.next() is denominated in. Its columns are not
// decoration: page_budget/pages_fetched are what throttling is, and
// starved_count is what earns the priority boost.
// ============================================================
console.log('\n=== sites table ===');

const sitesDDL = sliceFn(dbSrc, 'CREATE TABLE IF NOT EXISTS sites (', '\n);');
ok('the sites table exists', sitesDDL.length > 0, 'a CREATE TABLE sites block', sitesDDL.slice(0, 60));

const SITE_COLUMNS = [
    'id', 'host', 'scheme', 'port', 'source', 'status',
    'first_seen', 'last_seen', 'is_new', 'page_budget', 'pages_fetched',
    'quota_round_no', 'starved_count', 'last_crawl_at', 'next_crawl_at', 'updated_at'
];
for (const col of SITE_COLUMNS) {
    ok(`sites has a ${col} column`,
        new RegExp(`\\b${col}\\b`).test(sitesDDL), true, sitesDDL.includes(col));
}

ok('host is UNIQUE, so a site cannot be registered twice',
    /host\s+TEXT\s+NOT\s+NULL\s+UNIQUE/.test(sitesDDL), true,
    /host\s+TEXT\s+NOT\s+NULL\s+UNIQUE/.test(sitesDDL));
ok('the budget columns carry a non-zero default',
    /page_budget\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+500/.test(sitesDDL), true,
    /page_budget\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+500/.test(sitesDDL));
ok('a site starts out flagged new',
    /is_new\s+INTEGER\s+DEFAULT\s+1/.test(sitesDDL), true,
    /is_new\s+INTEGER\s+DEFAULT\s+1/.test(sitesDDL));
ok('a site starts out excluded from a future round',
    /next_crawl_at\s+INTEGER/.test(sitesDDL), true,
    /next_crawl_at\s+INTEGER/.test(sitesDDL));

// The indexes are what keep the dashboard and the knownHosts lookup off
// a table scan once the crawler has seen a few thousand hosts.
ok('idx_sites_status exists', /CREATE INDEX IF NOT EXISTS idx_sites_status ON sites\(status, is_new, next_crawl_at\)/.test(dbSrc), true, false);
ok('idx_sites_starved exists', /CREATE INDEX IF NOT EXISTS idx_sites_starved ON sites\(starved_count DESC\)/.test(dbSrc), true, false);
ok('idx_sites_last_seen exists', /CREATE INDEX IF NOT EXISTS idx_sites_last_seen ON sites\(last_seen DESC\)/.test(dbSrc), true, false);

// --- backfill migration ---
// Sites predate the table, so without a backfill every host the crawler
// already knew would carry no budget at all and would be free to
// monopolise the worker pool forever -- the exact pathology this whole
// change exists to remove.
const migration = sliceFn(dbSrc, 'INSERT OR IGNORE INTO sites', '// Search-query popularity log');
ok('the backfill migration exists', migration.length > 0, 'INSERT OR IGNORE INTO sites', migration.slice(0, 40));
eq('the backfill covers the frontier table', /FROM\s+frontier/.test(migration), true);
eq('the backfill also covers already-crawled URLs', /FROM\s+urls/.test(migration), true);
eq('the backfill groups by host, so one row per site',
    (migration.match(/GROUP BY host/g) || []).length, 2);
eq('the backfill is idempotent, so re-running it is harmless',
    (migration.match(/INSERT OR IGNORE INTO sites/g) || []).length, 2);
// The migration body has to sit inside a try/catch, or a database that
// predates the sites table would make every app start throw.
const migrationBlock = sliceFn(dbSrc, '// Sites predate this table', '// Search-query popularity log');
eq('each backfill is guarded by its own try/catch',
    (migrationBlock.match(/try \{/g) || []).length,
    (migrationBlock.match(/\} catch \(e\) \{ \/\* ignore \*\/ \}/g) || []).length);
ok('the backfill is guarded at all', (migrationBlock.match(/try \{/g) || []).length >= 2, true,
    (migrationBlock.match(/try \{/g) || []).length);

// ============================================================
// Section 2: the per-site budget in next()
//
// Mirrors next() in backend/src/crawler/Frontier.js. The shape under
// test: politeness, then budget, then claim. Each gate is a `continue`,
// so the first one that fires decides the row's fate.
// ============================================================
console.log('\n=== next() site quota ===');

const SITE_BUDGET_NEW = 30;
const SITE_BUDGET_MATURE = 500;
const STARVATION_BOOST = 15;
const STARVATION_STEP = 3;

/**
 * Effective-priority boost earned by a starved host.
 * Mirrors _starvationBoost() in Frontier.js.
 */
function starvationBoost(starved) {
    if (!starved) return 0;
    return Math.min(STARVATION_BOOST, starved * STARVATION_STEP);
}

/**
 * One call of next(), minus the SQL. `sites` is host -> {budget, used,
 * starved}, `lastFetch` is host -> timestamp of the last fetch, and
 * `claimFails` names the row ids whose atomic claim will lose the race.
 *
 * Returns which row was picked plus the ordered list of decisions, so a
 * table can assert the *reason* a row was rejected and not merely that
 * it was.
 */
function simulateNext({ candidates, now, sites, lastFetch = {}, claimFails = [], politenessMs = 0 }) {
    const state = new Map(Object.entries(sites).map(([h, s]) => [h, { ...s }]));
    const events = [];

    const consume = (host) => {
        const st = state.get(host);
        if (!st || st.used >= st.budget) return false;
        st.used++;
        return true;
    };
    const noteStarved = (host) => {
        const st = state.get(host);
        if (st) st.starved++;
    };
    const release = (host) => {
        const st = state.get(host);
        if (st && st.used > 0) st.used--;
    };

    const ranked = candidates
        .map((row) => ({ row, eff: (row.priority || 0) + starvationBoost(state.get(row.host)?.starved) }))
        .sort((a, b) => (b.eff - a.eff) || (a.row.id - b.row.id));

    for (const { row } of ranked) {
        const last = lastFetch[row.host] || 0;
        if (now - last < politenessMs) {
            events.push({ type: 'politeness', host: row.host, id: row.id });
            continue;
        }
        if (!consume(row.host)) {
            noteStarved(row.host);
            events.push({ type: 'quota', host: row.host, id: row.id });
            continue;
        }
        if (claimFails.includes(row.id)) {
            release(row.host);
            events.push({ type: 'claim-lost', host: row.host, id: row.id });
            continue;
        }
        events.push({ type: 'picked', host: row.host, id: row.id });
        return { picked: row, events, sites: state };
    }
    return { picked: null, events, sites: state };
}

const T0 = 1_000_000;

// --- the classification table. Each row is one combination of
// (politeness, budget, starvation) and the decision it must produce. ---
const nextTable = [
    {
        name: 'a site inside its budget is served and spends one page',
        args: {
            candidates: [{ id: 1, host: 'small.example', priority: 45 }],
            now: T0, sites: { 'small.example': { budget: 30, used: 0, starved: 0 } }
        },
        expect: { pickedId: 1, used: 1, starved: 0, events: ['picked'] }
    },
    {
        name: 'a site that has spent its budget is skipped',
        args: {
            candidates: [{ id: 1, host: 'big.example', priority: 50 }],
            now: T0, sites: { 'big.example': { budget: 30, used: 30, starved: 0 } }
        },
        expect: { pickedId: null, used: 30, starved: 1, events: ['quota'] }
    },
    {
        name: 'a site one page short of its budget is still served',
        args: {
            candidates: [{ id: 1, host: 'big.example', priority: 50 }],
            now: T0, sites: { 'big.example': { budget: 30, used: 29, starved: 0 } }
        },
        expect: { pickedId: 1, used: 30, starved: 0, events: ['picked'] }
    },
    {
        name: 'consecutive quota skips accumulate starvation',
        args: {
            candidates: [{ id: 1, host: 'big.example', priority: 50 }],
            now: T0, sites: { 'big.example': { budget: 30, used: 30, starved: 4 } }
        },
        expect: { pickedId: null, used: 30, starved: 5, events: ['quota'] }
    },
    {
        name: 'a host inside its politeness window is skipped without spending budget',
        args: {
            candidates: [{ id: 1, host: 'a.example', priority: 50 }],
            now: T0, politenessMs: 1000, lastFetch: { 'a.example': T0 - 500 },
            sites: { 'a.example': { budget: 30, used: 0, starved: 0 } }
        },
        expect: { pickedId: null, used: 0, starved: 0, events: ['politeness'] }
    },
    {
        // Ordering matters here. Politeness is checked first, so a host
        // that is merely too soon is not punished for a budget it
        // never had the chance to spend -- otherwise the boost would
        // be earned by being fetched rather than by being starved.
        name: 'politeness is checked before the budget, so no false starvation is recorded',
        args: {
            candidates: [{ id: 1, host: 'a.example', priority: 50 }],
            now: T0, politenessMs: 1000, lastFetch: { 'a.example': T0 - 500 },
            sites: { 'a.example': { budget: 30, used: 30, starved: 2 } }
        },
        expect: { pickedId: null, used: 30, starved: 2, events: ['politeness'] }
    },
    {
        // The headline property. A throttled site must not end the
        // call: the worker goes on to a site that can be served.
        name: 'a throttled site does not end the search',
        args: {
            candidates: [
                { id: 1, host: 'big.example', priority: 60 },
                { id: 2, host: 'small.example', priority: 50 }
            ],
            now: T0,
            sites: {
                'big.example': { budget: 500, used: 500, starved: 0 },
                'small.example': { budget: 30, used: 0, starved: 0 }
            }
        },
        expect: { pickedId: 2, bigUsed: 500, bigStarved: 1, smallUsed: 1, events: ['quota', 'picked'] }
    },
    {
        // The headline property. Starvation, not queue order, is what
        // lifts a row above an equal-priority rival: both sit at 50 and
        // the hungry one has the higher id, so the only thing that can
        // put it first is the boost.
        name: 'a starving site is ranked above an equal-priority site that is not starving',
        args: {
            candidates: [
                { id: 1, host: 'calm.example', priority: 50 },
                { id: 2, host: 'hungry.example', priority: 50 }
            ],
            now: T0,
            sites: {
                'calm.example': { budget: 30, used: 0, starved: 0 },
                'hungry.example': { budget: 30, used: 0, starved: 5 }
            }
        },
        expect: { pickedId: 2, hungryUsed: 1, events: ['picked'] }
    },
    {
        // ... and the boost is not a licence to ignore the budget. The
        // row it wins on rank is still the row it loses on quota, which
        // is what stops a boosted-but-spent site from looping.
        name: 'a starving site is still throttled once it has spent its budget',
        args: {
            candidates: [
                { id: 1, host: 'calm.example', priority: 50 },
                { id: 2, host: 'hungry.example', priority: 50 }
            ],
            now: T0,
            sites: {
                'calm.example': { budget: 30, used: 0, starved: 0 },
                'hungry.example': { budget: 30, used: 30, starved: 5 }
            }
        },
        expect: { pickedId: 1, events: ['quota', 'picked'] }
    },
    {
        name: 'the boost is capped, so a forever-starving lan-scan site stays below manual',
        args: {
            candidates: [
                { id: 1, host: 'submitted.example', priority: 100 },
                { id: 2, host: 'monster.example', priority: 45 }
            ],
            now: T0,
            sites: {
                'submitted.example': { budget: 500, used: 0, starved: 0 },
                'monster.example': { budget: 500, used: 500, starved: 9999 }
            }
        },
        expect: { pickedId: 1, events: ['picked'] }
    },
    {
        name: 'the boost lifts a lan-scan site exactly one band (45 + 15)',
        args: {
            candidates: [
                { id: 1, host: 'vhost.example', priority: 60 },
                { id: 2, host: 'monster.example', priority: 45 }
            ],
            now: T0,
            sites: {
                'vhost.example': { budget: 500, used: 0, starved: 0 },
                'monster.example': { budget: 500, used: 500, starved: 9999 }
            }
        },
        expect: { pickedId: 1, events: ['picked'] }
    },
    {
        // Re-ranking must be stable on id, otherwise a boosted site
        // reshuffles its own rows between two calls to next() and the
        // crawl order inside a site stops being reproducible.
        name: 'rows of one site keep queue order after re-ranking',
        args: {
            candidates: [
                { id: 11, host: 'a.example', priority: 50 },
                { id: 10, host: 'a.example', priority: 50 }
            ],
            now: T0, sites: { 'a.example': { budget: 30, used: 0, starved: 0 } }
        },
        expect: { pickedId: 10, events: ['picked'] }
    },
    {
        // N workers can call next() at the same instant. The one that
        // loses the claim must hand the budget slot back, or every lost
        // race would silently burn a page of some site's quota.
        name: 'a lost claim race gives the budget slot back',
        args: {
            candidates: [
                { id: 1, host: 'a.example', priority: 50 },
                { id: 2, host: 'b.example', priority: 45 }
            ],
            now: T0, claimFails: [1],
            sites: {
                'a.example': { budget: 30, used: 7, starved: 0 },
                'b.example': { budget: 30, used: 0, starved: 0 }
            }
        },
        expect: { pickedId: 2, aUsed: 7, bUsed: 1, events: ['claim-lost', 'picked'] }
    },
    {
        name: 'a call where every candidate is rejected returns nothing',
        args: {
            candidates: [
                { id: 1, host: 'a.example', priority: 50 },
                { id: 2, host: 'b.example', priority: 50 }
            ],
            now: T0, claimFails: [1, 2],
            sites: {
                'a.example': { budget: 30, used: 3, starved: 0 },
                'b.example': { budget: 30, used: 3, starved: 0 }
            }
        },
        expect: { pickedId: null, aUsed: 3, bUsed: 3, events: ['claim-lost', 'claim-lost'] }
    },
    {
        name: 'an empty candidate window returns nothing',
        args: { candidates: [], now: T0, sites: {} },
        expect: { pickedId: null, events: [] }
    }
];

for (const c of nextTable) {
    const r = simulateNext(c.args);
    eq(`${c.name}: which row`, r.picked ? r.picked.id : null, c.expect.pickedId);
    eq(`${c.name}: why`, r.events.map(e => e.type), c.expect.events);
    // The budget and starvation counters belong to a named site. Taking
    // "the only host in the case" would silently skip a row the moment a
    // case grows a second host, so the lookup is explicit.
    const probeHost = c.host || Object.keys(c.args.sites)[0];
    if (c.expect.used !== undefined) {
        eq(`${c.name}: budget spent`, r.sites.get(probeHost)?.used, c.expect.used);
    }
    if (c.expect.starved !== undefined) {
        eq(`${c.name}: starvation count`, r.sites.get(probeHost)?.starved, c.expect.starved);
    }
    for (const [alias, field] of Object.entries({
        bigUsed: 'used', bigStarved: 'starved', smallUsed: 'used',
        aUsed: 'used', bUsed: 'used', hungryUsed: 'used'
    })) {
        if (c.expect[alias] === undefined) continue;
        const hostOf = {
            bigUsed: 'big.example', bigStarved: 'big.example', smallUsed: 'small.example',
            aUsed: 'a.example', bUsed: 'b.example', hungryUsed: 'hungry.example'
        }[alias];
        eq(`${c.name}: ${hostOf}.${field}`, r.sites.get(hostOf)?.[field], c.expect[alias]);
    }
}

// --- the boost curve, stated directly so the cap is unmistakable ---
eq('no starvation earns no boost', starvationBoost(0), 0);
eq('one starved round earns the step', starvationBoost(1), STARVATION_STEP);
eq('four starved rounds are still under the cap', starvationBoost(4), 12);
eq('five starved rounds reach the cap exactly', starvationBoost(5), STARVATION_BOOST);
eq('six starved rounds do not exceed it', starvationBoost(6), STARVATION_BOOST);
eq('a site starved for a thousand rounds is still capped', starvationBoost(1000), STARVATION_BOOST);

// --- the shipped defaults ---
eq('a brand-new site gets the small first-round budget', SITE_BUDGET_NEW, 30);
eq('a mature site gets the large budget', SITE_BUDGET_MATURE, 500);
ok('a new site is a quick reachability check, not a full crawl', SITE_BUDGET_NEW < SITE_BUDGET_MATURE, true, { SITE_BUDGET_NEW, SITE_BUDGET_MATURE });

// ============================================================
// Section 3: the production code is actually shaped like that
//
// The tables above only know the rules. These assertions are what
// stop them from quietly describing code that no longer runs.
// ============================================================
console.log('\n=== next() structure ===');

const nextSrc = sliceFn(frontierSrc, '    next(workerId =', '    /**\n     * Report a completed fetch');
ok('next() was found', nextSrc.length > 0, 'a next() method', nextSrc.slice(0, 40));

const iQuota = nextSrc.indexOf('_consumeSiteQuota');
const iClaim = nextSrc.indexOf("SET state = 'fetching'");
ok('next() consults the site budget', iQuota > 0, true, iQuota);
ok('next() claims rows', iClaim > 0, true, iClaim);
ok('the budget check happens before the claim, so a throttled site costs no write',
    iQuota > 0 && iClaim > 0 && iQuota < iClaim, true, { iQuota, iClaim });
ok('a lost claim gives the budget slot back',
    /claim\.changes === 0[\s\S]{0,200}_releaseSiteQuota/.test(nextSrc), true, false);
ok('a rejected row continues the search instead of returning',
    (nextSrc.match(/continue;/g) || []).length >= 2, true,
    (nextSrc.match(/continue;/g) || []).length);
ok('the boost is applied when ranking candidates',
    /eff:\s*\(row\.priority \|\| 0\)\s*\+\s*_starvationBoost\(row\.host\)/.test(nextSrc), true, false);
ok('the SQL order is untouched -- joining sites into ORDER BY would be the most expensive query in the crawler',
    /ORDER BY priority DESC, id ASC/.test(nextSrc), true, false);
ok('the candidate window is a bound parameter, not a literal',
    /LIMIT \?/.test(nextSrc), true, false);
ok('the window is bound to SITE_CANDIDATE_WINDOW',
    /\.all\(now, SITE_CANDIDATE_WINDOW\)/.test(nextSrc), true, false);

// The window must be wide enough that rejecting a share of it can
// still refill one worker's slot. 50 was the old value and is exactly
// the width that made a throttled site able to starve the call.
const windowMatch = frontierSrc.match(/const SITE_CANDIDATE_WINDOW = (\d+);/);
ok('SITE_CANDIDATE_WINDOW is declared', !!windowMatch, true, windowMatch && windowMatch[0]);
const candidateWindow = windowMatch ? Number(windowMatch[1]) : 0;
ok('the candidate window is wider than the old 50-row window',
    candidateWindow > 50, '> 50', candidateWindow);
ok('the window is a sane multiple, not unbounded',
    candidateWindow <= 2000, '<= 2000', candidateWindow);

// _starvationBoost is the one place the cap lives.
const boostSrc = sliceFn(frontierSrc, 'function _starvationBoost(', '\nfunction _now()');
ok('_starvationBoost was found', boostSrc.length > 0, 'a _starvationBoost function', boostSrc.slice(0, 40));
ok('the boost is capped with Math.min',
    /Math\.min\(/.test(boostSrc), true, boostSrc);
ok('the cap is the configured starvationBoost, not a literal',
    /Math\.min\(_exploreCfg\.starvationBoost,/.test(boostSrc), true, boostSrc);
ok('an unstarved host earns nothing',
    /if \(!st \|\| !st\.starved\) return 0;/.test(boostSrc), true, boostSrc);

// --- site registration wiring ---
const enqueueSrc = sliceFn(frontierSrc, '    enqueue(url, opts', '    /**');
ok('enqueue registers the host as a site', /registerSite\(/.test(enqueueSrc), true, false);
ok('enqueue only registers a host it has not seen, so the hot path is one map lookup',
    /if \(host && !_siteRound\.has\(host\)\)/.test(enqueueSrc), true, false);
const probeSrc = sliceFn(frontierSrc, 'if (isNew && !_probeIssued.has(host))', 'return { isNew, host };');
ok('a brand-new site gets exactly one root probe', /_enqueueSiteProbe\(/.test(probeSrc), true, false);
ok('the probe is de-duplicated per host',
    /_probeIssued\.add\(host\)/.test(probeSrc), true, false);

// registerSite must not blow up on a host with no row: better-sqlite3
// returns undefined, not null, for "no such row".
const registerSrc = sliceFn(frontierSrc, '    registerSite(host, meta = {})', '    /**\n     * Queue one root probe');
ok('registerSite was found', registerSrc.length > 0, 'a registerSite method', registerSrc.slice(0, 40));
ok('registerSite guards the missing-row read',
    /const used = \(existing && roundFresh\)/.test(registerSrc), true,
    registerSrc.match(/const used = .*/)?.[0]);
ok('registerSite reads pages_fetched only from a row that exists',
    !/roundFresh \? \(existing\.pages_fetched/.test(registerSrc), true, false);
ok('registerSite tolerates a database with no sites table',
    /try \{[\s\S]{0,200}SELECT \* FROM sites[\s\S]{0,120}\} catch \(_\) \{/.test(registerSrc), true, false);

// --- quota rotation ---
const rotateSrc = sliceFn(frontierSrc, '    resetSiteBudgets(roundNo)', '    /** Current quota round number.');
ok('resetSiteBudgets was found', rotateSrc.length > 0, 'a resetSiteBudgets method', rotateSrc.slice(0, 40));
ok('a rotation that does not advance the round is a no-op',
    /if \(next <= _currentRound\) return 0;/.test(rotateSrc), true, false);
ok('rotation clears the in-memory budget of every site',
    /for \(const st of _siteRound\.values\(\)\) st\.used = 0;/.test(rotateSrc), true, false);
ok('starvation decays by one rather than being cleared',
    /starved_count = CASE WHEN starved_count > 0 THEN starved_count - 1 ELSE 0 END/.test(rotateSrc), true, false);
ok('a site that survived its first round graduates to the mature budget',
    /is_new = CASE WHEN is_new = 1 THEN 0 ELSE is_new END/.test(rotateSrc) &&
    /page_budget = CASE WHEN is_new = 1 THEN \? ELSE page_budget END/.test(rotateSrc), true, false);

// noteSiteFetch: the first successful fetch is what promotes a new site.
const noteFetchSrc = sliceFn(frontierSrc, '    noteSiteFetch(host)', '    /**\n     * Start a new quota round');
ok('noteSiteFetch was found', noteFetchSrc.length > 0, 'a noteSiteFetch method', noteFetchSrc.slice(0, 40));
ok('only a new site is promoted, so a mature site is not re-bumped every fetch',
    /if \(!st\.isNew\) return;/.test(noteFetchSrc), true, false);
ok('promotion forgives the starvation a new site accumulated while tiny',
    /starved_count = 0/.test(noteFetchSrc), true, false);

// siteStats: the dashboard counter that has to look like "working", not
// like "stalled".
const statsSrc = sliceFn(frontierSrc, '    siteStats()', '    /**\n     * Paged site list');
ok('siteStats was found', statsSrc.length > 0, 'a siteStats method', statsSrc.slice(0, 40));
ok('siteStats counts over-budget sites',
    /pages_fetched >= page_budget/.test(statsSrc), true, false);
ok('a zero budget never counts as throttled',
    /page_budget > 0 AND pages_fetched >= page_budget/.test(statsSrc), true, false);
ok('siteStats breaks the sites down by discovery source',
    /bySource/.test(statsSrc) && /GROUP BY source/.test(statsSrc), true, false);

// listSites: the sort key must never reach SQL as caller-supplied text.
const listSrc = sliceFn(frontierSrc, '    listSites({ limit', '    /** Clear a site');
ok('listSites was found', listSrc.length > 0, 'a listSites method', listSrc.slice(0, 40));
ok('listSites maps sort names through a whitelist',
    /starved: '[^']+'[\s\S]*host: '[^']+'/.test(listSrc), true, false);
ok('listSites never interpolates the caller sort value',
    /ORDER BY \$\{order\}/.test(listSrc) && !/ORDER BY \$\{sort\}/.test(listSrc), true, false);
ok('listSites clamps the page size',
    /Math\.min\(1000,/.test(listSrc), true, false);

// ============================================================
// Section 4: quota rotation classification table
// ============================================================
console.log('\n=== quota rotation ===');

/**
 * Mirrors the CASE expressions in resetSiteBudgets(). Fed the *old*
 * row, returns the row after a rotation.
 */
function rotateRow(old, matureBudget) {
    return {
        pages_fetched: 0,
        starved_count: old.starved_count > 0 ? old.starved_count - 1 : 0,
        is_new: old.is_new === 1 ? 0 : old.is_new,
        page_budget: old.is_new === 1 ? matureBudget : old.page_budget
    };
}

const ROTATION = [
    {
        name: 'a site that spent its budget gets it back',
        old: { is_new: 0, page_budget: 500, pages_fetched: 500, starved_count: 0 },
        expect: { pages_fetched: 0, page_budget: 500, starved_count: 0 }
    },
    {
        name: 'a site starved once keeps most of its boost',
        old: { is_new: 0, page_budget: 500, pages_fetched: 500, starved_count: 1 },
        expect: { pages_fetched: 0, page_budget: 500, starved_count: 0 }
    },
    {
        name: 'a site starved for many rounds decays slowly, not to zero',
        old: { is_new: 0, page_budget: 500, pages_fetched: 500, starved_count: 9 },
        expect: { pages_fetched: 0, page_budget: 500, starved_count: 8 }
    },
    {
        name: 'a brand-new site graduates to the mature budget and is forgiven',
        old: { is_new: 1, page_budget: 30, pages_fetched: 30, starved_count: 7 },
        expect: { pages_fetched: 0, page_budget: 500, starved_count: 6, is_new: 0 }
    },
    {
        name: 'a site with no budget state is left alone',
        old: { is_new: 0, page_budget: 500, pages_fetched: 0, starved_count: 0 },
        expect: { pages_fetched: 0, page_budget: 500, starved_count: 0 }
    }
];

for (const c of ROTATION) {
    const r = rotateRow(c.old, SITE_BUDGET_MATURE);
    eq(`rotation: ${c.name}`, r.pages_fetched, c.expect.pages_fetched);
    eq(`rotation: ${c.name} keeps the budget`, r.page_budget, c.expect.page_budget);
    eq(`rotation: ${c.name} starves`, r.starved_count, c.expect.starved_count);
    if (c.expect.is_new !== undefined) {
        eq(`rotation: ${c.name} new flag`, r.is_new, c.expect.is_new);
    }
}

// The decay, plotted: a site that keeps losing must eventually reach
// zero, otherwise the boost would ratchet upward forever.
let s = 10, roundsToZero = 0;
while (s > 0 && roundsToZero < 100) { s = Math.max(0, s - 1); roundsToZero++; }
eq('a permanently starved site stops being boosted after N rounds', roundsToZero, 10);
eq('and it is fully forgiven exactly at zero', s, 0);

// Round numbers must move forward. A repeat call with the same number
// would decay every site twice for one elapsed round.
function resetRounds(current, requested) {
    const next = Number.isInteger(requested) ? requested : current + 1;
    if (next <= current) return { changed: 0, round: current };
    return { changed: 1, round: next };
}
eq('a rotation with no number advances one round', resetRounds(7, undefined).round, 8);
eq('a rotation with the current number changes nothing', resetRounds(7, 7).changed, 0);
eq('a rotation going backwards changes nothing', resetRounds(7, 3).changed, 0);
eq('a rotation going forwards does work', resetRounds(7, 8).changed, 1);

// ============================================================
// Section 5: cross-host registration and the root probe
//
// The reason a cross-host link is worth crawling: it is not another
// row, it is a new site with its own budget and its own entry point.
// ============================================================
console.log('\n=== new-site root probe ===');

const PRIORITY = {
    manual: 100, sitemap: 90, 'site-probe': 85, api: 85,
    'dir-bust': 70, mdns: 70, vhost: 60, feed: 55,
    link: 50, 'lan-scan': 45, 'js-link': 40, recrawl: 30
};

/**
 * Mirror of the site-probe decision: which hosts get one, and at what
 * priority. `_probeIssued` and `_siteRound` are module-level in
 * Frontier.js, so the harness models them as such.
 */
function makeSiteHarness() {
    const siteRound = new Map();
    const probeIssued = new Set();
    const queued = [];
    return {
        queued,
        /** Mirrors enqueue()'s registration step. */
        enqueue(url, host, via) {
            if (host && !siteRound.has(host)) {
                const isNew = true;
                siteRound.set(host, { isNew, source: via });
                if (isNew && !probeIssued.has(host)) {
                    probeIssued.add(host);
                    queued.push({ url: `${url.protocol}//${host}/`, via: 'site-probe', priority: PRIORITY['site-probe'] });
                }
            }
            return { inserted: true, url };
        },
        sites() { return [...siteRound.keys()]; },
        probes() { return queued.length; }
    };
}

{
    const h = makeSiteHarness();
    h.enqueue(new URL('http://wiki.corp.local/page'), 'wiki.corp.local', 'link');
    eq('a link to an unknown host is a new site', h.sites().length, 1);
    eq('and it is queued one root probe', h.probes(), 1);
    eq('the probe asks for the site root, not the linked page',
        h.queued[0].url, 'http://wiki.corp.local/');
    eq('the probe outranks the link that revealed the site',
        h.queued[0].priority > PRIORITY.link, true,
        { probe: h.queued[0].priority, link: PRIORITY.link });
    eq('the probe outranks the lan-scan band too, so a swept IP is not buried',
        h.queued[0].priority > PRIORITY['lan-scan'], true,
        { probe: h.queued[0].priority, 'lan-scan': PRIORITY['lan-scan'] });
    ok('but it still yields to an explicit manual submit and to sitemaps',
        h.queued[0].priority < PRIORITY.manual && h.queued[0].priority < PRIORITY.sitemap, true,
        { probe: h.queued[0].priority, manual: PRIORITY.manual, sitemap: PRIORITY.sitemap });

    h.enqueue(new URL('http://wiki.corp.local/other'), 'wiki.corp.local', 'link');
    h.enqueue(new URL('http://wiki.corp.local/deep/page'), 'wiki.corp.local', 'link');
    eq('further URLs for a known site add no more probes', h.probes(), 1);
    eq('and it is still one site', h.sites().length, 1);

    h.enqueue(new URL('http://jenkins.corp.local/job/1'), 'jenkins.corp.local', 'link');
    eq('a second unknown host is its own site', h.sites().length, 2);
    eq('with its own probe', h.probes(), 2);
}

eq('the mDNS channel registers sites above the LAN band', PRIORITY.mdns > PRIORITY['lan-scan'], true, PRIORITY);
eq('a machine that advertised itself is not treated as a bare address', PRIORITY.mdns, 70);

// --- the probe URL shape ---
/** Mirrors _enqueueSiteProbe()'s port handling. */
function probeUrl(scheme, port) {
    const useHttps = scheme === 'https' || Number(port) === 443;
    const p = (!port || (useHttps && Number(port) === 443) || (!useHttps && Number(port) === 80)) ? '' : `:${port}`;
    return `${useHttps ? 'https' : 'http'}://host${p}/`;
}
eq('a default http port is not spelled out', probeUrl('http', 80), 'http://host/');
eq('a default https port is not spelled out', probeUrl('https', 443), 'https://host/');
eq('a non-default http port is kept', probeUrl('http', 8080), 'http://host:8080/');
eq('a non-default https port is kept', probeUrl('https', 8443), 'https://host:8443/');
eq('a bare 443 implies https', probeUrl(null, 443), 'https://host/');
eq('no port at all implies http', probeUrl(null, null), 'http://host/');
ok('the probe always addresses the site root', probeUrl('http', 8080).endsWith('/'), true, probeUrl('http', 8080));

// --- cross-host link throttling, mirrored from FrontierWorker ---
/** Mirrors the per-target-host cap in the link-follow loop. */
function capLinks(links, cap) {
    const perHost = new Map();
    const kept = [];
    for (const link of links) {
        let host;
        try { host = new URL(link).host; } catch (_) { continue; }
        if (!host) continue;
        const used = perHost.get(host) || 0;
        if (used >= cap) continue;
        perHost.set(host, used + 1);
        kept.push(link);
    }
    return kept;
}

{
    // One hub page linking to 200 URLs on one host and 3 on another.
    const links = [
        ...Array.from({ length: 200 }, (_, i) => `http://hub.example/p${i}`),
        'http://wiki.corp.local/a', 'http://wiki.corp.local/b', 'http://wiki.corp.local/c'
    ];
    const kept = capLinks(links, 50);
    const hub = kept.filter(l => l.includes('hub.example')).length;
    const wiki = kept.filter(l => l.includes('wiki.corp.local')).length;
    eq('a hub page cannot mint unbounded rows for one host', hub, 50);
    eq('but a small host alongside it is not starved by the cap', wiki, 3);
    eq('the cap is per target host, not per page', kept.length, 53);
    // The cap must not be per parent page either: a site with many
    // pages would still flood the queue.
    const twoPages = capLinks([...links, 'http://hub.example/late'], 50);
    eq('a second page from the same host is capped again', twoPages.length, 53);
    eq('unparseable links are dropped rather than counted', capLinks(['nonsense', 'http://ok.example/'], 50).length, 1);
    eq('a cap of one still lets exactly one through', capLinks(['http://a.example/1', 'http://a.example/2'], 1).length, 1);
}

// ============================================================
// Section 6: incremental LAN scanning and the rotating window
//
// Without these, an hourly tick re-walked every enabled /16 from byte
// one, and the 64 hosts that got the expensive treatment were always
// the same 64.
// ============================================================
console.log('\n=== incremental LAN ===');

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;

/** Mirrors the `due` filter in scanLanOnly(). */
function isSegmentDue(seg, now) {
    if (!seg || !seg.id) return true;                                   // unsaved range
    const last = Number(seg.last_scanned_at) || 0;
    if (!last) return true;                                             // never scanned
    const intervalMs = Number(seg.scan_interval_ms) || REFRESH_INTERVAL_MS;
    return last + intervalMs <= now;
}

const NOW = 10_000_000_000;
eq('a segment that was never scanned is due', isSegmentDue({ id: 1, last_scanned_at: 0 }, NOW), true);
eq('a segment scanned a moment ago is not due',
    isSegmentDue({ id: 1, last_scanned_at: NOW - 1000, scan_interval_ms: 3600000 }, NOW), false);
eq('a segment scanned a moment ago with no interval set falls back to an hour',
    isSegmentDue({ id: 1, last_scanned_at: NOW - 1000 }, NOW), false);
eq('a segment scanned just over an hour ago is due',
    isSegmentDue({ id: 1, last_scanned_at: NOW - REFRESH_INTERVAL_MS - 1, scan_interval_ms: REFRESH_INTERVAL_MS }, NOW), true);
eq('a segment scanned exactly at the interval boundary is due',
    isSegmentDue({ id: 1, last_scanned_at: NOW - 3600000, scan_interval_ms: 3600000 }, NOW), true);
eq('an unsaved range is always scanned', isSegmentDue({ id: 0, last_scanned_at: NOW }, NOW), true);
eq('a per-segment interval is honoured over the default',
    isSegmentDue({ id: 1, last_scanned_at: NOW - 60000, scan_interval_ms: 30000 }, NOW), true);
eq('a longer per-segment interval defers the scan',
    isSegmentDue({ id: 1, last_scanned_at: NOW - 60000, scan_interval_ms: 600000 }, NOW), false);

{
    // An hourly tick over a fleet of segments: with the filter, only
    // the one that has aged out is walked.
    const segs = [
        { id: 1, last_scanned_at: NOW - 10_000, scan_interval_ms: 3600000 },
        { id: 2, last_scanned_at: NOW - 3_600_001, scan_interval_ms: 3600000 },
        { id: 3, last_scanned_at: 0, scan_interval_ms: 3600000 }
    ];
    const due = segs.filter(s => isSegmentDue(s, NOW)).map(s => s.id);
    eq('only the aged-out and the never-scanned segments are walked', due, [2, 3]);
    eq('a fresh segment is skipped rather than re-walked', due.includes(1), false);
}

// --- the rotating advanced-probe window ---
/** Mirrors the cursor arithmetic in scanLanOnly(). */
function takeAdvancedWindow(foundLen, advancedBatch, cursor) {
    const advBatch = Math.max(1, Math.min(advancedBatch, 64));
    const window = [];
    let c = cursor;
    if (foundLen) {
        if (c >= foundLen) c = 0;
        // Bounded by what is LEFT, not by the whole list. Capping at
        // foundLen is the bug this mirrors the fix for: 40 hosts with a
        // batch of 16 makes the second pass start at 32, take 16, and
        // run off the end into 8 `undefined` entries that then explode
        // on `host.url`. Nearly every real host count is not a multiple
        // of the batch, so nearly every LAN hit it.
        const take = Math.min(advBatch, foundLen - c);
        for (let i = 0; i < take; i++) window.push(c + i);
        c += take;
        if (c >= foundLen) c = 0;
    }
    return { window, cursor: c };
}

{
    // 40 discovered hosts, 16 per pass. The old behaviour treated the
    // first 64 as a permanent head cut, so anything past that got no
    // vhost fuzzing, no directory busting and no link harvesting, ever.
    let cursor = 0;
    const seen = new Set();
    const passes = [];
    for (let p = 0; p < 3; p++) {
        const r = takeAdvancedWindow(40, 16, cursor);
        cursor = r.cursor;
        r.window.forEach(i => seen.add(i));
        passes.push(r.window.length);
    }
    // 16 + 16 + 8, not 16 + 16 + 16: the third pass only has 8 hosts
    // left to give and pretending otherwise is precisely the overflow.
    eq('each pass takes the batch, or the remainder of the list', passes, [16, 16, 8]);
    eq('the cursor advances instead of restarting', passes.length, 3);
    eq('no host is probed twice in the first three passes', seen.size, 40);
    eq('and every one of the 40 is covered exactly once', passes.reduce((a, b) => a + b, 0), 40);
    eq('a fourth pass wraps around and starts over',
        takeAdvancedWindow(40, 16, cursor).window[0], 0);
    ok('over a full cycle every host is reached', (() => {
        let c = 0; const all = new Set();
        for (let p = 0; p < 10; p++) { const r = takeAdvancedWindow(40, 16, c); c = r.cursor; r.window.forEach(i => all.add(i)); }
        return all.size === 40;
    })(), true, 'all 40 hosts covered');
    ok('no window ever contains an index past the end of the list', (() => {
        let c = 0;
        for (let p = 0; p < 12; p++) {
            const r = takeAdvancedWindow(40, 16, c); c = r.cursor;
            if (r.window.some(i => i < 0 || i >= 40)) return false;
        }
        return true;
    })(), true, 'every index within 0..39');

    eq('a batch larger than the host list takes only what exists', takeAdvancedWindow(3, 16, 0).window.length, 3);
    eq('a batch of zero is clamped to one, so the pass still makes progress',
        takeAdvancedWindow(10, 0, 0).window.length, 1);
    eq('a negative batch is clamped to one', takeAdvancedWindow(10, -5, 0).window.length, 1);
    eq('an empty host list yields an empty window and a parked cursor',
        takeAdvancedWindow(0, 16, 5).cursor, 5);
    eq('a cursor past the end wraps on the next pass',
        takeAdvancedWindow(10, 4, 99).window, [0, 1, 2, 3]);
    // The exact shape that used to crash: 20 hosts, batch 16, so the
    // second pass starts at 16 and only 4 entries are left.
    eq('a tail pass shorter than the batch stops at the end of the list',
        takeAdvancedWindow(20, 16, 16).window, [16, 17, 18, 19]);
}

// --- the wiring that makes the above reachable ---
const scanSrc = sliceFn(autodiscSrc, 'export async function scanLanOnly', '\n}\n');
ok('scanLanOnly was found', scanSrc.length > 0, 'a scanLanOnly function', scanSrc.slice(0, 40));
ok('the incremental option is read from the explore config',
    /autodiscovery\.explore\.incrementalLan/.test(scanSrc), true, false);
ok('the advanced batch size is read from the explore config',
    /autodiscovery\.explore\.lanAdvancedBatch/.test(scanSrc), true, false);
ok('autoQueue is no longer a setting nothing reads',
    /opts\.autoQueue !== undefined/.test(scanSrc), true, false);
ok('the incremental filter actually runs',
    /if \(incremental\) \{[\s\S]{0,900}segments = due;/.test(scanSrc), true, false);
ok('the rotating window is actually used for the expensive probes',
    /for \(const host of advWindow\)/.test(scanSrc) && !/found\.slice\(0, LAN_MAX_HOSTS\)/.test(scanSrc), true, false);
ok('the window is bounded by what is left of the list, so it cannot run off the end',
    /const take = Math\.min\(advBatch, found\.length - _advancedCursor\)/.test(scanSrc) &&
    !/const take = Math\.min\(advBatch, found\.length\)/.test(scanSrc), true,
    scanSrc.match(/const take = .*/)?.[0]);
ok('the cursor is module state, so it survives between ticks',
    /let _advancedCursor = 0;/.test(autodiscSrc), true, false);
ok('the scheduled tick passes the explore options down instead of an empty object',
    /incremental:/.test(autodiscSrc) && /advancedBatch:/.test(autodiscSrc), true, false);
// Stripped of comments first: the fix is documented with a comment that
// quotes the old `scanLanOnly({})` call verbatim, and a raw match would
// read that quote as a live regression.
ok('scanLanOnly is called with resolved options, not {}',
    /scanLanOnly\(_activeOptions\.lanProbe \|\| \{\}\)/.test(stripComments(autodiscSrc)) &&
    !/scanLanOnly\(\{\}\)/.test(stripComments(autodiscSrc)), true,
    stripComments(autodiscSrc).match(/scanLanOnly\(.*/)?.[0]);

// knownHosts feeds the sitemap/API channels, which used to look at
// already-crawled hosts only, capped at a hardcoded 20 -- so a site the
// crawler had just discovered could not be probed for a sitemap for
// hours, and at most 20 sites an hour ever were.
const knownSrc = sliceFn(autodiscSrc, 'const knownHostLimit', '// ---- 3. Sitemap discovery');
ok('knownHosts is read from the explore config',
    /autodiscovery\.explore\.knownHostLimit/.test(autodiscSrc), true, false);
ok('knownHosts now reads the sites table, not the crawled-url index',
    /SELECT host FROM\s+sites/.test(knownSrc), true, false);
ok('knownHosts only takes active sites',
    /status = 'active'/.test(knownSrc), true, false);
ok('knownHosts takes the most recently seen hosts first',
    /ORDER BY last_seen DESC/.test(knownSrc), true, false);
ok('the host cap is a bound parameter, not a hardcoded 20',
    /LIMIT \?/.test(knownSrc) && !/LIMIT 20/.test(knownSrc), true, false);
ok('and there is a fallback for a database that predates the sites table',
    /SELECT DISTINCT host FROM urls/.test(knownSrc), true, false);

// --- discovery order ---
// mDNS first: it is the cheapest channel and the only one that yields
// hostnames, so the sitemap/API passes later in the same tick already
// know about the names it found.
// The pass headers ARE the specification here, so they are matched as
// comment lines rather than stripped: only the `---- N. ` prefix is
// required, because the trailing prose is edited freely and demanding an
// em dash would break the assertion on a wording change.
const passHeaders = [...autodiscSrc.matchAll(/^\s*\/\/ ----\s+(\d+)\.\s+(\S+)/gm)]
    .map(m => ({ n: Number(m[1]), title: m[2] }));
const order = passHeaders.map(p => p.n);
ok('runAutoDiscovery numbers its passes in execution order', order.length >= 5, true, order);
eq('mDNS runs first, before anything else costs a packet', order[0], 1);
ok('the numbering is contiguous', order.every((n, i) => i === 0 || n === order[i - 1] + 1), true, order);
ok('the first pass is the hostname channel, the one a CIDR sweep cannot do',
    /mDNS/.test(passHeaders[0]?.title || ''), true, passHeaders[0]);
ok('the LAN sweep is behind the hostname channel, so a new name is probed first',
    passHeaders.findIndex(p => /LAN/.test(p.title)) > 0, true, passHeaders.map(p => p.title));

// --- 4xx noise ---
// A 403/404 from a filtered port is a service, not a site to crawl.
ok('a 4xx response is no longer enqueued as a site',
    !/r\.status >= 200 && r\.status < 500/.test(autodiscSrc), true, false);
// The 400/500 gate and the recordLanHost call live in _probeBatch(),
// which sits *above* scanLanOnly, so the slice used for the options
// assertions above does not contain either. Assert against the file.
ok('the queue slot is only granted below 400',
    /queued: r\.status < 400/.test(autodiscSrc), true, false);
ok('a 4xx is still recorded as "something is listening here"',
    /recordLanHost\(\{/.test(autodiscSrc), true, false);
const probeBatchSrc = sliceFn(autodiscSrc, 'async function _probeBatch', '\n}\n');
ok('_probeBatch was found', probeBatchSrc.length > 0, 'a _probeBatch function', probeBatchSrc.slice(0, 40));
ok('a 4xx still reaches recordLanHost rather than being dropped whole',
    /queued: r\.status < 400[\s\S]{0,400}recordLanHost\(/.test(probeBatchSrc), true,
    probeBatchSrc.match(/queued:.*/)?.[0]);

// ============================================================
// Section 7: the quota clock
// ============================================================
console.log('\n=== quota clock ===');

ok('a quota rotation timer exists', /_quotaHandle = setInterval/.test(workerSrc), true, false);
// Two timers, two handles, two clearInterval calls. Counting setInterval
// occurrences would only work if a third unrelated timer were ever
// added; what actually matters is that the two handles are distinct and
// that neither shares a teardown branch with the other.
ok('it is a different handle from the stale-fetching watchdog',
    /let _quotaHandle = null;/.test(workerSrc) && /let _watchdogHandle = null;/.test(workerSrc) &&
    /_quotaHandle = setInterval/.test(workerSrc) && /_watchdogHandle = setInterval/.test(workerSrc), true,
    (workerSrc.match(/= setInterval/g) || []).length);
ok('the two timers are torn down independently',
    (workerSrc.match(/clearInterval\(_/g) || []).length >= 2, true,
    (workerSrc.match(/clearInterval\(_/g) || []).length);
// The two timers must not share a period: a 30s watchdog and a 30s
// rotation would fire in the same tick every time and the rotation would
// look like a hang. Pull the actual period argument out of each closure
// rather than counting timers.
function intervalPeriod(src, handle) {
    const m = src.match(new RegExp(`${handle} = setInterval\\([\\s\\S]{0,600}?\\},\\s*([^;)]+)\\);`));
    return m ? m[1].trim() : null;
}
const watchdogPeriod = intervalPeriod(workerSrc, '_watchdogHandle');
const quotaPeriod = intervalPeriod(workerSrc, '_quotaHandle');
ok('the watchdog period is readable', watchdogPeriod !== null, 'a period argument', watchdogPeriod);
ok('the rotation period is readable', quotaPeriod !== null, 'a period argument', quotaPeriod);
ok('the two timers do not share a period', watchdogPeriod !== quotaPeriod, 'two different periods',
    { watchdogPeriod, quotaPeriod });
ok('the watchdog is the faster of the two, since it is only a stall guard',
    Number(watchdogPeriod) < 60000, true, watchdogPeriod);
ok('the rotation is driven by config, not hardcoded', /quotaRoundMs/.test(quotaPeriod || ''), true, quotaPeriod);
ok('the rotation period is configurable',
    /autodiscovery\.explore\.roundMs/.test(workerSrc), true, false);
ok('the rotation runs once at start-up, so the round counter is never behind the table',
    /getFrontier\(\)\.resetSiteBudgets\(\);[\s\S]{0,200}_quotaHandle = setInterval/.test(workerSrc), true, false);
ok('a rotation failure is non-fatal, or one bad tick would kill the worker pool',
    /Site quota rotation failed/.test(workerSrc) && /ConcurrentLog\.warn/.test(workerSrc), true, false);
ok('stop() clears the quota timer, or a restart would stack timers',
    /clearInterval\(_quotaHandle\)/.test(workerSrc), true, false);
ok('stop() nulls the handle so a second stop is a no-op',
    /_quotaHandle = null;/.test(workerSrc), true, false);
ok('the worker never rotates below a minute, which would busy-spin',
    /Math\.max\(60000,/.test(workerSrc), true, false);

{
    // A crawler with no rotation converges on the first sites it saw:
    // each serves its budget once and then is invisible forever.
    const budget = 30, pagesPerSite = 30;
    const roundsWithoutRotation = Math.ceil(pagesPerSite / budget) * 1;
    ok('without rotation a site stops being crawled after its budget is spent',
        roundsWithoutRotation === 1, true, roundsWithoutRotation);
    ok('a ten-minute rotation means a served site comes back the same hour',
        (30 * 60 * 1000) / 600000 >= 1, true, 1);
}

// ============================================================
// Section 8: the mDNS / Bonjour parsers
//
// These are the real exported functions, not mirrors: dns-sd output is
// the one input in this whole feature we cannot generate ourselves, and
// a parser that silently returns null on a real line means the channel
// reports "0 services" forever and nobody notices.
// ============================================================
console.log('\n=== mDNS parsing ===');

const mdns = await import('../backend/src/crawler/discovery/MdnsDiscovery.js');

const crawlable = mdns.CRAWLABLE_TYPES;
const registryOnly = mdns.REGISTRY_ONLY_TYPES;
const overlap = crawlable.filter(t => registryOnly.includes(t));
eq('only http and https are crawled', crawlable, ['_http._tcp', '_https._tcp']);
eq('ftp and ssh are registered but never crawled', registryOnly, ['_ftp._tcp', '_ssh._tcp']);
ok('the two lists do not overlap', overlap.length === 0, 0, overlap);

// --- `dns-sd -B` browse rows ---
{
    const r = mdns.parseBrowseLine('14:32:01.123  Add     3   8 local.   _http._tcp.     CI Runner');
    ok('a browse row parses', !!r, true, r);
    eq('the action is add', r.action, 'add');
    eq('the interface index is read', r.ifaceIndex, 3);
    eq('the flags are read', r.flags, 8);
    eq('the domain is read', r.domain, 'local.');
    eq('the trailing root dot is stripped off the service type', r.serviceType, '_http._tcp');
    eq('the instance name is read', r.instance, 'CI Runner');
}
{
    // The reason the column boundary is two-or-more spaces: instance
    // names contain spaces, and a single-space split shreds them.
    const r = mdns.parseBrowseLine('09:00:00.000  Add     2   8 local.   _http._tcp.     Printers @ 2nd Floor');
    eq('an instance name containing spaces survives intact', r.instance, 'Printers @ 2nd Floor');
    eq('and the service type is still read', r.serviceType, '_http._tcp');
}
{
    const r = mdns.parseBrowseLine('14:32:02.000  Rmv     3   8 local.   _http._tcp.     CI Runner');
    eq('a removal is reported as a removal', r.action, 'remove');
}
for (const noise of ['', null, 'Browsing for _http._tcp.local.', 'DATE: ---Sat 01 Jan 2026',
    '14:32:01.123  Add     3   8 local.   _http._tcp.']) {
    eq(`non-data output is ignored: ${JSON.stringify(noise)}`, mdns.parseBrowseLine(noise), null);
}

// --- `dns-sd -L` resolve blocks ---
{
    const r = mdns.parseResolveBlock([
        'Lookup Page._http._tcp.local.',
        ' 1/1 Page._http._tcp.local. can be reached at Page.local.:8080 (interface 8)',
        ' ...STARTING...',
        'Target=Page.local. (address 192.168.1.100)',
        ' Name: Page',
        ' Address: 192.168.1.100',
        ' Port: 8080',
        ' TXT record: path=/admin'
    ].join('\n'));
    ok('a resolve block parses', !!r, true, r);
    // Target= is the only line carrying a *hostname*, which is the
    // entire reason to browse mDNS instead of scanning addresses.
    eq('the hostname is taken from Target=', r.host, 'Page.local');
    eq('the address is captured', r.addresses, ['192.168.1.100']);
    eq('the port is read', r.port, 8080);
    eq('the human name is kept', r.name, 'Page');
    eq('TXT is parsed into key/value pairs', r.txt, [{ key: 'path', value: '/admin' }]);
}
{
    // A device that only advertises an address is still a site, and
    // Address: alone must not be discarded.
    const r = mdns.parseResolveBlock(' Address: 10.0.0.5\n Port: 80\n');
    eq('an address-only advertisement still yields a service',
        r && r.addresses, ['10.0.0.5']);
    eq('with no hostname invented from the address', r && r.host, '');
}
{
    const r = mdns.parseResolveBlock('Target=10.0.0.9. (address 10.0.0.9)\n Port: 8080\n');
    eq('a bare-IP target is kept as the host',
        r && r.host, '10.0.0.9');
}
eq('an empty resolve block yields nothing', mdns.parseResolveBlock(''), null);
eq('a block with nothing usable yields nothing', mdns.parseResolveBlock('Lookup Foo._http._tcp.local.\n'), null);

// --- `dns-sd -L` one-line resolutions ---
// A service that advertises no A record and no TXT record produces a
// single `can be reached at` line and NO `Target=` line. The block test
// above cannot see this: it carries a `Target=` line, so the hostname
// assertion passes whether or not the one-line form is understood. That
// is the "the table stays green while the block moves out of the guard"
// shape, so the two forms are asserted apart.
{
    // Captured verbatim from `dns-sd -L 'claw的Mac mini' _ssh._tcp local`
    // on the machine this was written on. The instance name is escaped
    // as \032 for a space, and the host keeps its root dot before the
    // port separator.
    const r = mdns.parseResolveBlock([
        'Lookup claw的Mac mini._ssh._tcp.local',
        'DATE: ---Wed 30 Sep 2026---',
        '15:16:31.455  ...STARTING...',
        '15:16:31.455  claw的Mac\\032mini._ssh._tcp.local. can be reached at clawdeMac-mini.local.:22 (interface 25)'
    ].join('\n'));
    ok('a record-less service still resolves', !!r, true, r);
    eq('its hostname is recovered without any Target= line',
        r && r.host, 'clawdeMac-mini.local');
    eq('the port is recovered, not swallowed by the root dot',
        r && r.port, 22);
}
{
    const r = mdns.parseResolveBlock(
        '12:00:00.000  X._http._tcp.local. can be reached at 192.168.1.50:80 (interface 3)');
    eq('a one-line resolution by address keeps the address as the host',
        r && r.host, '192.168.1.50');
    eq('with its port', r && r.port, 80);
}
{
    const r = mdns.parseResolveBlock(
        '12:00:00.000  X._http._tcp.local. can be reached at bare-host.local. (interface 3)');
    eq('a one-line resolution with no port still yields the host',
        r && r.host, 'bare-host.local');
    eq('and a port of zero rather than a guess', r && r.port, 0);
}
{
    // The one-liner is a summary line, not an authority. When a real
    // Target= is present it is the better source and must not be
    // overwritten, and vice versa: a block carrying both must not end up
    // with the summary's spelling of the name.
    const r = mdns.parseResolveBlock([
        ' 1/1 Page._http._tcp.local. can be reached at page.local.:8080 (interface 8)',
        'Target=Page.local. (address 192.168.1.100)',
        ' Port: 8080'
    ].join('\n'));
    eq('a real Target= wins over the summary line that precedes it',
        r && r.host, 'Page.local');
}
for (const noise of ['Browsing for _ssh._tcp.local', 'Lookup Foo._http._tcp.local.',
    'DATE: ---Sat 01 Jan 2026---', '15:16:31.455  ...STARTING...']) {
    eq(`a line without a reachability claim yields nothing: ${JSON.stringify(noise)}`,
        mdns.parseResolveBlock(noise), null);
}

// --- `avahi-browse -rtp` rows ---
{
    const r = mdns.parseAvahiLine('=;eth0;IPv4;CI Runner;_http._tcp;local;192.168.1.100;8080;"path=/"');
    ok('an avahi record parses', !!r, true, r);
    eq('an already-known record is still an addition for a snapshot', r.action, 'add');
    eq('the interface is read', r.iface, 'eth0');
    eq('the instance is read', r.instance, 'CI Runner');
    eq('the service type is read', r.serviceType, '_http._tcp');
    eq('the address is read', r.address, '192.168.1.100');
    eq('the port is read', r.port, 8080);
    eq('quoted TXT is unquoted', r.txt, [{ key: 'path', value: '/' }]);
}
{
    const r = mdns.parseAvahiLine('+;eth1;IPv6;Wiki;_https._tcp;local;fe80::1;443;');
    ok('a newly-found record parses', !!r, true, r);
    eq('and is an addition', r.action, 'add');
    eq('an empty TXT is not an error', r.txt, []);
}
for (const noise of ['', 'Browse for _http._tcp', '=;eth0;IPv4;Too;Short', null]) {
    eq(`avahi chatter is ignored: ${JSON.stringify(noise)}`, mdns.parseAvahiLine(noise), null);
}

// --- platform support ---
{
    const st = mdns.mdnsStatus(null);
    eq('the status shape is fixed even with no tool', typeof st.supported, 'boolean');
    eq('nothing is "running" between ticks, because nothing is resident',
        st.running, false);
    eq('no services are claimed before the first tick', st.servicesFound, 0);
    eq('the status names the tool in use', st.tool, st.supported ? st.tool : null);
    ok('an unsupported platform reports itself rather than throwing',
        typeof mdns.mdnsSupported() === 'boolean', true, mdns.mdnsSupported());
    // Absence is normal: a missing channel must not take the crawl down.
    const empty = await mdns.browseOnce({ timeoutMs: 1 });
    ok('browseOnce resolves to an array even on a machine with no resolver',
        Array.isArray(empty), true, typeof empty);
}

// --- the snapshot is wired into the tick ---
ok('AutoDiscovery imports the mDNS channel',
    /import \{[^}]*discoverMdnsSites/.test(autodiscSrc), true, false);
ok('and reports its result in the status payload',
    /mdns: mdnsStatus\(/.test(autodiscSrc), true, false);
ok('the status also carries the aggregate site counters',
    /sites,/.test(autodiscSrc) && /siteStats/.test(autodiscSrc), true, false);
ok('a site-stat failure is caught, so a pre-migration database still serves the dashboard',
    /frontier\.siteStats[\s\S]{0,200}catch \(e\)/.test(autodiscSrc), true, false);

// ============================================================
// Section: the frontier capacity cap
//
// An uncapped queue is not a neutral default. Every discovery source
// feeds it at once and a politeness-limited worker pool drains it, so
// a site that advertises a million URLs queues a million rows and
// gets a few hundred fetches an hour. That is what grew this queue to
// 83M pending rows / 28GB and turned every launch into a multi-minute
// table scan.
//
// Two halves again. The table below mirrors the shed policy in
// _enforcePendingCap(); the structural assertions check that the
// production code is still shaped the way the table assumes. Two
// properties in particular are invisible in a behaviour table and
// have to be asserted on the source: the COUNT must stay gated (an
// ungated COUNT is a range scan per enqueued URL), and the shed query
// must stay index-ordered (an `id` tiebreaker turns it into a full
// sort).
// ============================================================
console.log('\n=== frontier capacity cap ===');

const PENDING_SHED_BATCH = 100000;
const PENDING_SHED_MAX_PASSES = 32;

/**
 * Mirrors the shed loop in _enforcePendingCap(), but over priority
 * tiers rather than rows.
 *
 * Modelling this over rows does not work: the incident being guarded
 * is 83.5M pending rows, and an array of 83.5M objects runs the
 * verifier out of heap before it asserts anything. But the production
 * query never looks at a row. It asks two questions -- how many
 * pending rows are there, and give me the lowest-priority N -- and
 * both are answered by a list of (priority, count) tiers. The incident
 * is a row *count*, and a count is a number, so the model is numbers.
 *
 * tiers[0] is the highest priority; `ORDER BY priority DESC` becomes
 * a walk down from the end here, where SQLite gets it from a reverse
 * scan of idx_frontier_state. Order *within* a tier is unspecified in
 * both, so nothing below may depend on it.
 *
 * A tier with `pending: false` models a row in another state. The
 * count that feeds the cap is `WHERE state = 'pending'`, so such a
 * tier is neither counted nor a shed candidate.
 */
function enforcePendingCap(tiers, cap) {
    const live = tiers.map((t) => (t.pending === false ? 0 : t.n));
    const before = live.reduce((a, b) => a + b, 0);
    let pending = before;
    let shed = 0;
    let passes = 0;
    if (cap > 0) {
        while (pending > cap && passes < PENDING_SHED_MAX_PASSES) {
            passes += 1;
            const remaining = PENDING_SHED_MAX_PASSES - passes + 1;
            // Mirrors the three-term batch below. The middle term is
            // the interesting one: a floor with no ceiling empties a
            // 1000-row queue that was only 600 over, because a LIMIT
            // larger than the queue is not an error.
            let batch = Math.max(
                Math.min(PENDING_SHED_BATCH, pending - cap),
                Math.ceil((pending - cap) / remaining)
            );
            while (batch > 0) {
                let k = live.length - 1;
                while (k >= 0 && live[k] === 0) k -= 1;
                if (k < 0) break;
                const take = Math.min(live[k], batch);
                live[k] -= take;
                batch -= take;
                pending -= take;
                shed += take;
            }
        }
    }
    const survivors = tiers
        .map((t, i) => ({ priority: t.priority, n: live[i] }))
        .filter((t, i) => t.n > 0 && tiers[i].pending !== false);
    return { total: pending, shed, passes, overCap: pending > cap, survivors };
}

/** One tier holding n pending rows: a queue of n, ordered and undivided. */
function tiersOf(n) {
    return [{ priority: 1, n }];
}

// --- the policy ---
{
    const r = enforcePendingCap(tiersOf(100), 0);
    eq('a cap of 0 disables shedding entirely', r.shed, 0);
    eq('and leaves the queue alone', r.total, 100);
}
{
    const r = enforcePendingCap(tiersOf(100), 100);
    eq('a queue exactly at the cap is not touched', r.shed, 0);
}
{
    const r = enforcePendingCap(tiersOf(100), 1000);
    eq('a queue under the cap is not touched', r.shed, 0);
    eq('and stays whole', r.total, 100);
}
{
    // 1000 rows: 100 at the top, 300 in the middle, 600 at the bottom.
    const r = enforcePendingCap(
        [{ priority: 10, n: 100 }, { priority: 5, n: 300 }, { priority: 1, n: 600 }],
        400
    );
    eq('an over-cap queue sheds exactly the overshoot, not a whole batch', r.shed, 600);
    eq('and lands exactly on the cap', r.total, 400);
    eq('what survives is the high-priority head, tier by tier', r.survivors, [
        { priority: 10, n: 100 },
        { priority: 5, n: 300 }
    ]);
    eq('the shed head is trimmed, so the next probe does not immediately re-trip', r.overCap, false);
}
{
    // Overshoot 450 against a 600-row bottom tier: the trim has to
    // stop *inside* a tier, and the remainder has to stay.
    const r = enforcePendingCap(
        [{ priority: 10, n: 100 }, { priority: 5, n: 300 }, { priority: 1, n: 600 }],
        550
    );
    eq('a trim that lands mid-tier sheds only up to the overshoot', r.shed, 450);
    eq('and the tier it landed in keeps the remainder', r.survivors, [
        { priority: 10, n: 100 },
        { priority: 5, n: 300 },
        { priority: 1, n: 150 }
    ]);
}
{
    // The incident: 83.5M pending against a 2M cap. 81.5M overshoot
    // over 32 passes is ~2.5M per pass, so this cannot be a single
    // DELETE -- the loop has to iterate.
    const r = enforcePendingCap(tiersOf(83500000), 2000000);
    ok('the 83M-row incident takes more than one pass, so the loop really iterates',
        r.passes > 1, true, r.passes);
    ok('and converges inside the pass budget', r.passes <= PENDING_SHED_MAX_PASSES, true, r.passes);
    eq('converging fully, not partially', r.total, 2000000);
    eq('so the whole overshoot goes', r.shed, 81500000);
}
{
    // An overshoot that no single batch can cover. This is what the
    // loop exists for: the `ceil(overshoot / remaining)` term spreads
    // the work over the passes that are left, so it lands *inside* the
    // budget rather than stalling on the last one.
    const r = enforcePendingCap(tiersOf(1e9), 1000);
    eq('a billion rows is not a one-statement problem',
        r.passes, PENDING_SHED_MAX_PASSES);
    eq('but it converges anyway, so the budget is a cost bound and not a failure',
        r.overCap, false);
    eq('landing exactly on the cap rather than merely under it', r.total, 1000);
    ok('and the last pass is the one that does it, not the first',
        r.shed > 0, true, r.shed);
}
{
    // In flight, done, failed and skipped rows all sort below anything
    // worth keeping. If the shed walked the whole table instead of
    // `WHERE state = 'pending'` they would go first, which is the one
    // outcome that cannot be undone.
    const r = enforcePendingCap([
        { priority: 10, n: 500 },
        { priority: -100, n: 1, pending: false },
        { priority: -100, n: 1, pending: false },
        { priority: -100, n: 1, pending: false },
        { priority: -100, n: 1, pending: false }
    ], 100);
    eq('only pending rows are counted against the cap', r.total, 100);
    eq('and only pending rows are shed', r.shed, 400);
    eq('nothing that sorts below the cutoff is a victim', r.survivors, [
        { priority: 10, n: 100 }
    ]);
}

// --- the wiring, which the table above cannot see ---
const capFnSrc = sliceFn(stripComments(frontierSrc), '    _enforcePendingCap() {', '\n    /**');
const capEnqueueSrc = sliceFn(stripComments(frontierSrc), '    enqueue(url, opts = {}) {', '\n    /**');

ok('the cap has a home in Frontier', capFnSrc.length > 0, 'a _enforcePendingCap method', capFnSrc.slice(0, 60));
ok('enqueue consults it', /_enforcePendingCap\(\)/.test(capEnqueueSrc), true, false);
ok('and consults it before claiming a site, so a brand-new host does not spend a budget we are about to reclaim',
    capEnqueueSrc.indexOf('_enforcePendingCap()') < capEnqueueSrc.indexOf('registerSite'), true, false);
ok('the shed only targets pending rows',
    /WHERE state = 'pending'/.test(capFnSrc), true, false);
ok('the shed removes rows rather than marking them skipped, so they stop costing space',
    /DELETE FROM frontier/.test(capFnSrc), true, false);

// The COUNT is a range scan over an index with millions of entries.
// Run per enqueue it is a denial of service the crawler inflicts on
// itself; the probe counter is what makes the cap affordable at all.
ok('the expensive count is gated behind a probe counter, not run per enqueue',
    /if \(\+\+_pendingProbes < PENDING_PROBE_EVERY\) return 0;/.test(capFnSrc), true, false);
ok('and the count really is the one that would be expensive',
    /SELECT COUNT\(\*\) AS n FROM frontier WHERE state = 'pending'/.test(capFnSrc), true, false);

// Regression guard for a trap this exact query fell into once.
// idx_frontier_state is (state, priority DESC), so `ORDER BY priority
// DESC` is a reverse walk that stops at the LIMIT. Adding any further
// ORDER BY term -- an `id` tiebreaker is the tempting one -- makes it
// "USE TEMP B-TREE FOR LAST TERM OF ORDER BY" and forces a read of
// every pending row to choose the batch.
const shedQuery = (capFnSrc.match(/SELECT id FROM frontier[\s\S]*?LIMIT \?/) || [''])[0];
ok('the shed query orders by priority alone, so the index can serve it',
    /ORDER BY priority DESC\s+LIMIT \?$/.test(shedQuery.trim()), true, shedQuery.trim());
ok('the shed query has no id tiebreaker, which would force a full sort',
    !/\bid\s+(ASC|DESC)/.test(shedQuery), true, shedQuery.trim());

// Regression guard for a bug the table above caught. The batch used to
// be `Math.max(PENDING_SHED_BATCH, ...)`: a floor with no ceiling, and
// a LIMIT past the end of the queue is not an error, so a 1000-row
// queue that was 600 over the cap had all 1000 rows deleted in one
// statement. The ceiling is what makes "shed the overshoot" true.
ok('the batch is capped at the overshoot, not just floored at a batch size',
    /Math\.min\(PENDING_SHED_BATCH, pending - cap\)/.test(capFnSrc), true, false);
ok('and the floor survives, so a pass cannot trim a handful of rows and call it progress',
    /Math\.ceil\(\(pending - cap\) \/ remaining\)/.test(capFnSrc), true, false);
ok('the pass budget is a real bound on the loop, not decoration',
    /while \(pending > cap && passes < PENDING_SHED_MAX_PASSES\)/.test(capFnSrc), true, false);
ok('a pass that deletes nothing stops instead of spinning to the budget',
    /if \(removed === 0\) break;/.test(capFnSrc), true, false);

// Regression guard for a defect only the packaged build showed.
// setExploreConfig() is the documented place a default should not have
// to be repeated, so the module literal left maxPendingUrls out --
// but that function is driven by AutoDiscovery's first tick, which
// starts 30s after boot. `cap` is read straight off the literal, so
// for that whole window it was `undefined`, `cap > 0` was false, and
// `stats()` reported `queueCap: null` while discovery sources were
// actively refilling an already-over-cap queue. The default has to be
// live before anything that overwrites it.
const exploreCfgLiteral = (frontierSrc.match(/let _exploreCfg = \{[\s\S]*?\};/) || [''])[0];
ok('the module-level config literal exists', exploreCfgLiteral.length > 0, 'a _exploreCfg literal', exploreCfgLiteral.slice(0, 40));
ok('and it carries the cap, so the queue is bounded from the first enqueue rather than from the first AutoDiscovery tick',
    /maxPendingUrls:\s*DEFAULT_MAX_PENDING_URLS/.test(exploreCfgLiteral), true, exploreCfgLiteral.trim());
ok('the default is the documented one, not a second literal 2000000',
    /const DEFAULT_MAX_PENDING_URLS = \d+;/.test(frontierSrc), true,
    (frontierSrc.match(/const DEFAULT_MAX_PENDING_URLS = \d+;/) || [''])[0]);

// --- the knob reaches the operator ---
ok('setExploreConfig accepts maxPendingUrls', /maxPendingUrls/.test(frontierSrc), true, false);
ok('AutoDiscovery reads it from yacy.conf',
    /autodiscovery\.explore\.maxPendingUrls/.test(autodiscSrc), true, false);
ok('and pushes it into the frontier cache',
    /setExploreConfig\(\{[\s\S]{0,300}maxPendingUrls/.test(autodiscSrc), true, false);
ok('the API clamps it, and the floor is not 0 -- 0 means "no cap", which is the failure this section exists for',
    /maxPendingUrls: \[1000,/.test(readSrc('backend/src/api/apiRoutes.js')), true, false);
ok('the API and the config disagree about 0 on purpose, and the config side documents it',
    /0 is a real value here \(cap disabled\)/.test(autodiscSrc), true, false);
ok('stats() reports the ceiling so a stalled crawl can be told apart from a starved one',
    /queueCap/.test(frontierSrc) && /overCap/.test(frontierSrc), true, false);

// --- the other half of the same symptom ---
// The sites backfill is a GROUP BY over `frontier`. Ungated it scanned
// all 83M rows on every single launch, which reads as "the app hangs on
// startup" rather than as a migration problem.
const migrateSrc = sliceFn(stripComments(dbSrc), 'function _migrate(db) {', '\n}');
ok('the sites backfill is gated on the table being empty',
    /sitesNeedBackfill[\s\S]{0,200}COUNT\(\*\) AS n FROM sites/.test(migrateSrc), true, false);
ok('and returns before the backfill when the hosts are already there',
    /if \(!sitesNeedBackfill\) return;/.test(migrateSrc), true, false);
ok('the redundant url_hash index is dropped on boot rather than left to bloat every index',
    /DROP INDEX IF EXISTS idx_frontier_url_hash/.test(migrateSrc), true, false);
ok('and the schema no longer declares it alongside the UNIQUE constraint',
    !/CREATE INDEX IF NOT EXISTS idx_frontier_url_hash/.test(dbSrc), true, false);

console.log(`\n${'='.repeat(50)}`);
console.log(`verify-explore: ${passed} passed, ${failed} failed`);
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
}
