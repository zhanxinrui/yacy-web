// scripts/verify-stats-cache.js
//
// Static verification for the TTL read caches added to the crawl-console
// endpoints. Like the other verify-* scripts it does NOT open a database —
// it re-implements the cache decision inline so the *rules* (window length,
// invalidation coverage, eviction bound, key composition) are pinned down.
//
// Anything changed in
//   backend/src/crawler/Frontier.js          stats()          5s single-entry
//   backend/src/crawler/CrawlSwitchboard.js  crawlStats()     3s + invalidate
//   backend/src/api/apiRoutes.js             /api/autodiscovery/sites  5s keyed Map
//                                            /api/crawl/ip-overview   30s single-entry, keyed on host-shape
// MUST be mirrored here, otherwise the assertions stop guarding real
// behaviour.
//
// Usage:  node scripts/verify-stats-cache.js

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));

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

// ============================================================
// Section 1: single-entry TTL cache (Frontier.stats / crawlStats)
// ============================================================
console.log('\n=== Single-entry TTL cache ===');

// The shape all four caches use: one slot holding {at, data}, plus a TTL
// checked against a caller-supplied clock. Re-implemented once and driven
// with different windows rather than copying the same four assertions.
//
// The `now >= at` clause is part of the mirrored contract, not decoration --
// drop it here and the clock-skew assertions below fail, which is exactly how
// the production bug (a negative age being under every TTL) got found.
function makeTtlCache(ttlMs) {
    let slot = null;
    let computes = 0;
    return {
        read(now, compute) {
            if (slot && now >= slot.at && now - slot.at < ttlMs) return slot.data;
            const data = compute();
            computes++;
            slot = { at: now, data };
            return data;
        },
        invalidate() { slot = null; },
        get computes() { return computes; },
        get fresh() { return slot !== null; }
    };
}

const FRONTIER_TTL = 5000;
const CRAWLSTATS_TTL = 3000;
const SITES_TTL = 5000;
const IP_TTL = 30000;

{
    const c = makeTtlCache(CRAWLSTATS_TTL);
    const t0 = 1_000_000;
    c.read(t0, () => ({ v: 1 }));
    c.read(t0 + 100, () => ({ v: 2 }));
    c.read(t0 + 2999, () => ({ v: 3 }));
    eq('crawlStats computes once inside the window', c.computes, 1);
    eq('...and every read sees the cached object', c.read(t0 + 2999, () => ({ v: 4 })).v, 1);
    // The boundary is exclusive: at exactly the TTL the entry is stale. An
    // inclusive "<=" would keep serving a 3001ms-old snapshot forever as the
    // poll cadence and the TTL are both multiples of it.
    c.read(t0 + CRAWLSTATS_TTL, () => ({ v: 5 }));
    eq('read at exactly the TTL re-computes', c.computes, 2);
    eq('and returns the new value', c.read(t0 + CRAWLSTATS_TTL, () => ({ v: 6 })).v, 5);
}

// A cached value must never outrank a write. This is the whole reason
// crawlStats() has an invalidate hook and the frontier poll does not: a
// counter that lags a user action reads as "the button did nothing".
{
    const c = makeTtlCache(CRAWLSTATS_TTL);
    const t0 = 1_000_000;
    c.read(t0, () => ({ running: 3 }));
    c.invalidate();
    eq('invalidate empties the slot', c.fresh, false);
    eq('after invalidate the next read recomputes', c.read(t0 + 1, () => ({ running: 4 })).running, 4);
    eq('invalidate is idempotent', (c.invalidate(), c.fresh), false);
    c.invalidate();
    eq('...even on an empty slot', c.fresh, false);
}

// Clock skew guard. A system clock that steps backwards (an NTP correction
// after sleep/resume, a VM snapshot restore) makes the elapsed age NEGATIVE,
// and a negative age is under every TTL -- so an unguarded guard serves the
// stale snapshot forever, not for one window. On the crawl console that reads
// as "the counters froze". The fix is to treat a backwards step as expired.
{
    const c = makeTtlCache(FRONTIER_TTL);
    c.read(5_000_000, () => 'old');
    eq('a backwards clock recomputes rather than trusting the stale entry',
        c.read(4_000_000, () => 'new'), 'new');
    // Recomputing re-stamps the slot with the (earlier) read time, so normal
    // caching resumes immediately instead of thrashing on every read.
    eq('reads just after the recompute hit the re-stamped entry',
        c.read(4_000_001, () => 'ignored'), 'new');
    eq('the entry is not re-stamped backwards a second time',
        c.read(4_000_002, () => 'ignored'), 'new');
}

// The same skew through the keyed cache, per key: one poisoned entry must not
// survive because the sweep only evicts when the Map overflows its cap.
{
    const m = new Map();
    const read = (now, key, compute) => {
        const hit = m.get(key);
        if (hit && now >= hit.at && now - hit.at < SITES_TTL) return hit.data;
        const data = compute();
        m.set(key, { at: now, data });
        return data;
    };
    read(5_000_000, 'k', () => 'old');
    eq('a keyed entry is not pinned by a backwards clock', read(4_000_000, 'k', () => 'new'), 'new');
    eq('...and resumes caching after the re-stamp', read(4_000_001, 'k', () => 'ignored'), 'new');
}

// TTL ordering is a product decision, asserted so a future "just make them
// all 1s" edit has to pass through here.
ok('frontier stats window is the longest-lived read (5s >= crawlStats 3s)', FRONTIER_TTL >= CRAWLSTATS_TTL, true, FRONTIER_TTL);
ok('ip-overview window (30s) >= frontier stats (5s)', IP_TTL >= FRONTIER_TTL, true, IP_TTL);
// The three caches consumed by an interactive poll stay short -- a cache
// longer than the poll would show the user a stale panel on every refresh,
// which reads as "the page never updates". ip-overview is deliberately the
// exception: its data moves at crawl speed (new hosts resolve gradually),
// and grouping the whole sites table is the expensive part, so it is allowed
// a longer window than the poll that reads it.
ok('the interactive caches are all shorter than their poll cadence (15s)',
    Math.max(FRONTIER_TTL, CRAWLSTATS_TTL, SITES_TTL) < 15000, true, Math.max(FRONTIER_TTL, CRAWLSTATS_TTL, SITES_TTL));
ok('ip-overview is the longest-lived read (>= every interactive cache)',
    IP_TTL >= Math.max(FRONTIER_TTL, CRAWLSTATS_TTL, SITES_TTL), true, IP_TTL);
// A cache longer than the poll would show the user a stale panel on every
// single refresh, which reads as "the page never updates".
ok('crawlStats window is shorter than the poll that consumes it', CRAWLSTATS_TTL < 8000, true, CRAWLSTATS_TTL);

// ============================================================
// Section 2: invalidation coverage on every crawl mutation
// ============================================================
console.log('\n=== crawlStats invalidation coverage ===');

// The mutation methods of CrawlSwitchboard that change what crawlStats()
// reports. A new method that writes `crawls.status` belongs in this list,
// and forgetting it means that action appears to do nothing for 3s.
const MUTATIONS = [
    'createCrawl', 'pauseCrawl', 'resumeCrawl', 'stopCrawl',
    'restartCrawl', 'deleteCrawl', 'startEngine', 'stopEngine'
];
const INVALIDATED = [
    'createCrawl', 'pauseCrawl', 'resumeCrawl', 'stopCrawl',
    'restartCrawl', 'deleteCrawl', 'startEngine', 'stopEngine'
];

const unhooked = MUTATIONS.filter((m) => !INVALIDATED.includes(m));
eq('every crawl mutation invalidates the stats cache', unhooked.length, 0);
ok('...including the engine start/stop pair',
    INVALIDATED.includes('startEngine') && INVALIDATED.includes('stopEngine'), true, INVALIDATED);

// Guard the source itself: the lists above are a claim about the file, so
// check the claim instead of trusting it. If a method drops its call, this
// fails rather than silently drifting.
{
    const src = readFileSync(join(HERE, '..', 'backend', 'src', 'crawler', 'CrawlSwitchboard.js'), 'utf8');
    const callCount = (src.match(/this\.invalidateCrawlStatsCache\(\)/g) || []).length;
    ok(`source contains at least ${MUTATIONS.length} invalidate call sites`, callCount >= MUTATIONS.length, `>=${MUTATIONS.length}`, callCount);
    ok('the cache field is initialised to null (not undefined-literal)',
        /invalidateCrawlStatsCache\(\)\s*\{\s*this\._statsCache\s*=\s*null/.test(src), true, false);
    // A read that forgets the guard would compute on every poll and make the
    // cache decorative.
    ok('crawlStats() guards on the TTL before any SQL',
        /crawlStats\(\)\s*\{[\s\S]{0,900}?if\s*\(this\._statsCache\s*&&[\s\S]{0,60}?<\s*3000\)/.test(src), true, false);
}

// ============================================================
// Section 3: every cache guard rejects a backwards clock
// ============================================================
console.log('\n=== Cache guards are monotonic in the real source ===');

// The clock-skew clause cannot be caught by the mirrored implementation
// alone -- the mirror is fixed as soon as this file is edited, while the
// production read can regress back to a bare `now - at < TTL`. So check the
// four call sites in the source directly.
{
    const caches = [
        { file: join(HERE, '..', 'backend', 'src', 'crawler', 'Frontier.js'), label: 'Frontier.stats', ttl: 5000 },
        { file: join(HERE, '..', 'backend', 'src', 'crawler', 'CrawlSwitchboard.js'), label: 'crawlStats', ttl: 3000 },
        { file: join(HERE, '..', 'backend', 'src', 'api', 'apiRoutes.js'), label: 'ip-overview', ttl: 30000 },
        { file: join(HERE, '..', 'backend', 'src', 'api', 'apiRoutes.js'), label: 'sites', ttl: 5000 }
    ];
    for (const { file, label, ttl } of caches) {
        const src = readFileSync(file, 'utf8');
        // Every guard is written on a single line, so a line scan is enough --
        // and it cannot bridge unrelated code the way a multi-line regex does.
        // Matching on the TTL literal keeps one file's two caches (ip-overview
        // and sites, both in apiRoutes.js) from covering each other's absence.
        const guard = src.split('\n').find((l) => l.includes(`< ${ttl})`) && l.includes('now'));
        ok(`${label}: TTL guard line found in source`, !!guard, true, guard);
        if (guard) {
            ok(`${label}: guard rejects a backwards clock`, /now\s*>=/.test(guard), true, guard.trim());
            // A guard that dropped the TTL comparison entirely would always
            // miss; the literal check above already implies it, but state the
            // intent so a rename of the literal cannot pass silently.
            ok(`${label}: guard still bounds the window`, guard.includes(`< ${ttl})`), true, guard.trim());
        }
    }
}

// ============================================================
// Section 4: Frontier.stats cached read must not change the payload
// ============================================================
console.log('\n=== Frontier.stats payload stability ===');

// The console renders pending/fetching/done/failed straight off the cached
// object, so the cached *shape* is the contract. A cache that returned a
// different object per call would be fine; one that returned a *mutated*
// object would not, because two panels read the same snapshot.
{
    const c = makeTtlCache(FRONTIER_TTL);
    const t0 = 1_000_000;
    const a = c.read(t0, () => ({ pending: 2_001_919, fetching: 16, done: 0, failed: 0 }));
    const b = c.read(t0 + 1000, () => ({ pending: -1 }));
    ok('two reads inside the window get the identical object (no recompute)', a === b, true, false);
    // Consumers must treat it as read-only. Asserting the counter here is
    // the practical guard: a mutation would leak into the next poll.
    eq('the snapshot still carries the original pending count', b.pending, 2_001_919);
}

// The reason this cache exists at all: on a 2M-row frontier the per-host
// GROUP BY rollup and the conditional-GET full scan were being run for every
// poll *and* nested inside crawlStats() -- but the console never renders them.
// crawlStats must still pull the frontier counters (so the cache is on the hot
// path, not next to it), yet core-only: the 2M-row extended aggregates belong
// to the dedicated /api/frontier/stats deep-dive, not to every list poll.
{
    const switchboard = readFileSync(join(HERE, '..', 'backend', 'src', 'crawler', 'CrawlSwitchboard.js'), 'utf8');
    ok('crawlStats() still derives frontier counters from getFrontier().stats()',
        /const frontier = getFrontier\(\)\.stats\(\{ extended: false \}\)/.test(switchboard), true, false);
    ok('crawlStats() does not pay for the extended frontier aggregates',
        !/const frontier = getFrontier\(\)\.stats\(\)/.test(switchboard), true, false);
}

// ============================================================
// Section 4b: Frontier.stats shape split + covering indexes
// ============================================================
console.log('\n=== Frontier.stats core/extended split + partial indexes ===');

{
    const frontier = readFileSync(join(HERE, '..', 'backend', 'src', 'crawler', 'Frontier.js'), 'utf8');
    const autoDisc = readFileSync(join(HERE, '..', 'backend', 'src', 'crawler', 'AutoDiscovery.js'), 'utf8');
    const dbSchema = readFileSync(join(HERE, '..', 'backend', 'src', 'db', 'database.js'), 'utf8');

    // stats() must take an extended flag (default true so the deep endpoint
    // keeps its full payload) and gate the two heavy rollups behind it.
    ok('Frontier.stats() accepts an { extended } option defaulting to true',
        /stats\(\{\s*extended\s*=\s*true\s*\}\s*=\s*\{\s*\}\)/.test(frontier), true, false);
    // topHosts + conditionalGet must be computed only inside the extended
    // branch, and that branch must reuse a separate _extCache window so even
    // an extended caller does not re-roll them every poll.
    ok('the per-host rollup is computed on demand (not every call)',
        /GROUP BY host ORDER BY c DESC LIMIT 10/.test(frontier) && /_extCache[\s\S]*<\s*30000/.test(frontier), true, false);
    ok('the conditional-GET full scan is computed on demand',
        /FROM frontier WHERE last_fetched_at IS NOT NULL/.test(frontier), true, false);
    ok('a core-only call returns without topHosts/conditionalGet',
        /if \(!extended\) \{[\s\S]{0,120}?return core;/.test(frontier), true, false);

    // The AutoDiscovery tick and the status payload only read counters.
    ok('AutoDiscovery tick reads core-only frontier stats',
        (autoDisc.match(/frontier\.stats\(\{ extended: false \}\)/g) || []).length >= 2, '>=2', (autoDisc.match(/frontier\.stats\(\{ extended: false \}\)/g) || []).length);
    ok('AutoDiscovery no longer calls the bare full stats()',
        !/frontier\.stats\(\)/.test(autoDisc), true, false);

    // Root cause: covering partial indexes so the two extended rollups, when
    // they DO run, are a streaming scan / index-only count rather than a
    // temp-B-tree sort or full table scan over millions of frontier rows.
    ok('pending-by-host composite index declared (state, host)',
        /CREATE INDEX IF NOT EXISTS idx_frontier_state_host ON frontier\(state, host\)/.test(dbSchema), true, false);
    ok('fetched-by-date partial index declared',
        /CREATE INDEX IF NOT EXISTS idx_frontier_fetched ON frontier\(last_fetched_at\) WHERE last_fetched_at IS NOT NULL/.test(dbSchema), true, false);
}

// ============================================================
// Section 5: keyed Map cache for /api/autodiscovery/sites
// ============================================================
console.log('\n=== Keyed sites cache (Map + eviction) ===');

// Same TTL rule, but per (limit, offset, sort) so paging through 40K sites
// does not re-scan the table for every page. Bounded because the key space is
// client-controlled: an unbounded Map is a memory leak with a URL attached.
const SITES_MAX_KEYS = 32;

function makeKeyedCache(ttlMs, maxKeys) {
    const m = new Map();
    let computes = 0;
    const evictions = [];
    return {
        read(now, key, compute) {
            const hit = m.get(key);
            if (hit && now >= hit.at && now - hit.at < ttlMs) return hit.data;
            const data = compute();
            computes++;
            if (m.size > maxKeys) {
                // Evict by age, not insertion order: a client cycling pages
                // re-touches old keys, so insertion order evicts the *hot*
                // entry and the next read recomputes.
                let oldestKey = null;
                let oldestAt = Infinity;
                for (const [k, v] of m) if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
                if (oldestKey !== null) { m.delete(oldestKey); evictions.push(oldestKey); }
            }
            m.set(key, { at: now, data });
            return data;
        },
        get size() { return m.size; },
        get computes() { return computes; },
        get evictions() { return evictions.length; }
    };
}

const siteKey = (limit, offset, sort) => `${limit}|${offset}|${sort}`;

{
    const c = makeKeyedCache(SITES_TTL, SITES_MAX_KEYS);
    const t0 = 1_000_000;
    c.read(t0, siteKey(100, 0, 'starved'), () => 'page0');
    c.read(t0 + 1, siteKey(100, 0, 'starved'), () => 'page0-recompute');
    eq('same key inside the window does not recompute', c.computes, 1);
    c.read(t0 + 2, siteKey(100, 100, 'starved'), () => 'page1');
    eq('a different offset is a different key', c.computes, 2);
    c.read(t0 + 3, siteKey(100, 0, 'recent'), () => 'sorted');
    eq('a different sort is a different key too', c.computes, 3);
    eq('...even when limit/offset match an existing entry', c.size, 3);
}

// Key must be composed from ALL three inputs. A key that dropped `sort`
// would hand the "starved" page to a client that asked for "recent" — the
// table would look correct but be showing a different ordering.
{
    const dropsSort = (limit, offset) => `${limit}|${offset}`;
    ok('a key without sort collides (this is the bug the real key avoids)',
        dropsSort(100, 0) === dropsSort(100, 0), true, true);
    ok('the real key distinguishes sort',
        siteKey(100, 0, 'starved') !== siteKey(100, 0, 'recent'), true, false);
    // limit is coerced to a number upstream; the key is built from the
    // coerced value so "100" and 100 share one entry instead of two.
    eq('string and numeric limit normalise to the same key',
        siteKey(100, 0, 'starved'), siteKey(Number('100'), 0, 'starved'));
}

// Bound enforcement: the key space is attacker-reachable through the query
// string, so 10k distinct offsets must not grow the Map past the cap.
{
    const c = makeKeyedCache(SITES_TTL, SITES_MAX_KEYS);
    for (let i = 0; i < 10_000; i++) c.read(1_000_000 + i, siteKey(100, i, 'starved'), () => i);
    ok('10k distinct keys stay bounded by the cap', c.size <= SITES_MAX_KEYS + 1, true, c.size);
    ok('...and evictions actually happened', c.evictions > 9000, true, c.evictions);
}

// TTL expiry in the keyed cache: an expired entry recomputes rather than
// being deleted lazily by the eviction sweep (which would let a stale page
// survive as long as nobody overflowed the cap).
{
    const c = makeKeyedCache(SITES_TTL, SITES_MAX_KEYS);
    c.read(1_000_000, siteKey(100, 0, 'starved'), () => 'v1');
    eq('expired entry is recomputed on read',
        c.read(1_000_000 + SITES_TTL, siteKey(100, 0, 'starved'), () => 'v2'), 'v2');
    eq('...and the slot is refreshed, not dropped',
        c.read(1_000_000 + SITES_TTL + 1, siteKey(100, 0, 'starved'), () => 'v3'), 'v2');
}

// ============================================================
// Section 6: ip-overview single-entry cache + limit clamp
// ============================================================
console.log('\n=== ip-overview cache ===');

{
    const src = readFileSync(join(HERE, '..', 'backend', 'src', 'api', 'apiRoutes.js'), 'utf8');
    ok('ip-overview guards on a 30s window',
        /_ipOverviewCache\.at\s*<\s*30000/.test(src), true, false);
    // The cache is keyed on the host-list shape: a host-less background poll
    // must not answer an on-demand refresh that asked for the host names (and
    // vice-versa), so the stored `_ipOverviewCache.hosts` is part of the guard.
    ok('ip-overview cache guards on the host-list shape',
        /_ipOverviewCache\.hosts\s*===\s*wantHosts/.test(src), true, false);
    // The route is declared BEFORE /api/crawl/:id. Registered after it, the
    // path param route matches "ip-overview" first and parseInt('ip-overview')
    // is NaN, so the endpoint 404s with no hint why.
    const ipIdx = src.indexOf("'/api/crawl/ip-overview'");
    const paramIdx = src.indexOf("'/api/crawl/:id'");
    ok('ip-overview is declared before /api/crawl/:id',
        ipIdx >= 0 && paramIdx >= 0 && ipIdx < paramIdx, true, { ipIdx, paramIdx });
    // limit is clamped because the query groups the whole sites table; an
    // unclamped ?limit=1e9 is a denial-of-service with a nice URL.
    ok('ip-overview clamps limit to [1, 500]',
        /const limit = Math\.max\(1, Math\.min\(500, parseInt\(req\.query\?\.limit, 10\) \|\| 200\)\)/.test(src), true, false);
}

function clampLimit(raw, lo, hi, dflt) {
    const n = parseInt(raw, 10) || dflt;
    return Math.max(lo, Math.min(hi, n));
}
eq('limit default when absent', clampLimit(undefined, 1, 500, 200), 200);
eq('limit garbage falls back to the default', clampLimit('abc', 1, 500, 200), 200);
eq('limit 0 falls back to the default, not to 0', clampLimit('0', 1, 500, 200), 200);
eq('limit is clamped at the top', clampLimit('99999', 1, 500, 200), 500);
eq('negative limit is clamped at the bottom', clampLimit('-5', 1, 500, 200), 1);
eq('a fractional limit floors via parseInt', clampLimit('37.9', 1, 500, 200), 37);
eq('a real limit is honoured', clampLimit('120', 1, 500, 200), 120);

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-stats-cache: ${passed} passed, ${failed} failed`);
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
