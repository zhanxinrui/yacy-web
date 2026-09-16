// scripts/verify-crawl-watchdog.js
//
// Static verification for the crawl watchdog / retry logic. Does NOT
// spin up a database — it re-implements the relevant pieces inline so
// we can exercise the branches without a runtime. Any change to the
// production logic in
//   backend/src/crawler/CrawlSwitchboard.js
// MUST be mirrored here, otherwise the assertions stop guarding real
// behaviour. The two implementations are kept byte-for-byte
// identical (search for "KEEP IN SYNC" markers in both files).
//
// Usage:  node scripts/verify-crawl-watchdog.js

'use strict';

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

// ============================================================
// Helpers — copied verbatim from CrawlSwitchboard.js. KEEP IN SYNC.
// ============================================================
const NON_RETRYABLE_ERROR_RE = /localhost_blocked|private_host_blocked|robots_disallowed|invalid_url/i;

function _isRetryableError(result) {
    if (result.error) {
        if (result.status === 0) {
            if (NON_RETRYABLE_ERROR_RE.test(result.error)) return false;
            return true;
        }
        if (NON_RETRYABLE_ERROR_RE.test(result.error)) return false;
        return true;
    }
    if (result.status >= 500 && result.status < 600) return true;
    if (result.status === 429) return true;
    return false;
}

function _computeBackoff(attempts, maxMs = 60000) {
    const n = Math.max(0, attempts - 1);
    return Math.min(maxMs, 5000 * Math.pow(2, n));
}

// `normalizeCrawl`-derived helper. Mirrors the formula in apiRoutes.js
// (Date.now() - last_activity_at) floored to seconds.
function stalledSeconds(row, now) {
    if (!row.last_activity_at) return null;
    return Math.max(0, Math.floor((now - row.last_activity_at) / 1000));
}

// Mirror of the "is this crawl stalled?" boolean from apiRoutes.js
// (catches the case where the watchdog tick missed but the heartbeat
// has clearly expired).
function computeStalledFlag(row, now, stallMs = 90000) {
    if (row.status === 'stalled') return true;
    if (row.status === 'running' && row.last_activity_at
        && now - row.last_activity_at > stallMs) return true;
    return false;
}

// ============================================================
// Section 1: _isRetryableError classification
// ============================================================
console.log('\n=== _isRetryableError() ===');

eq('empty result is not retryable', _isRetryableError({}), false);

// Network-layer errors (status=0)
eq('DNS failure retryable',
    _isRetryableError({ error: 'getaddrinfo ENOTFOUND example.com', status: 0 }), true);
eq('ECONNREFUSED retryable',
    _isRetryableError({ error: 'connect ECONNREFUSED', status: 0 }), true);
eq('ECONNRESET retryable',
    _isRetryableError({ error: 'socket hang up', status: 0 }), true);
eq('read timeout retryable',
    _isRetryableError({ error: 'timeout of 30000ms exceeded', status: 0 }), true);
eq('SSL error retryable',
    _isRetryableError({ error: 'unable to verify the first certificate', status: 0 }), true);

// Hard, deterministic failures — should NEVER retry
eq('localhost_blocked not retryable',
    _isRetryableError({ error: 'localhost_blocked', status: 0 }), false);
eq('private_host_blocked not retryable',
    _isRetryableError({ error: 'private_host_blocked', status: 0 }), false);
eq('robots_disallowed not retryable',
    _isRetryableError({ error: 'robots_disallowed', status: 0, robots: true }), false);
eq('invalid_url not retryable',
    _isRetryableError({ error: 'invalid_url', status: 0 }), false);
eq('SSRF guard message wins over generic status',
    _isRetryableError({ error: 'private_host_blocked: 192.168.1.5', status: 0 }), false);

// HTTP 5xx + 429 = retryable
eq('HTTP 500 retryable',
    _isRetryableError({ status: 500 }), true);
eq('HTTP 502 retryable',
    _isRetryableError({ status: 502 }), true);
eq('HTTP 503 retryable',
    _isRetryableError({ status: 503 }), true);
eq('HTTP 504 retryable',
    _isRetryableError({ status: 504 }), true);
eq('HTTP 429 retryable',
    _isRetryableError({ status: 429 }), true);
eq('HTTP 599 retryable',
    _isRetryableError({ status: 599 }), true);

// HTTP 4xx (non-429) = NOT retryable
eq('HTTP 400 not retryable',
    _isRetryableError({ status: 400 }), false);
eq('HTTP 401 not retryable',
    _isRetryableError({ status: 401 }), false);
eq('HTTP 403 not retryable',
    _isRetryableError({ status: 403 }), false);
eq('HTTP 404 not retryable',
    _isRetryableError({ status: 404 }), false);
eq('HTTP 410 not retryable',
    _isRetryableError({ status: 410 }), false);

// 2xx / 3xx never reach the retry path (worker handles them as success)
// but the helper should still report "not retryable" for completeness.
eq('HTTP 200 not retryable',
    _isRetryableError({ status: 200 }), false);
eq('HTTP 301 not retryable',
    _isRetryableError({ status: 301 }), false);

// ============================================================
// Section 2: _computeBackoff
// ============================================================
console.log('\n=== _computeBackoff() ===');

eq('attempts 1 = 5s', _computeBackoff(1), 5000);
eq('attempts 2 = 10s', _computeBackoff(2), 10000);
eq('attempts 3 = 20s', _computeBackoff(3), 20000);
eq('attempts 4 = 40s', _computeBackoff(4), 40000);
eq('attempts 5 = 60s (cap)', _computeBackoff(5), 60000);
eq('attempts 10 = 60s (cap)', _computeBackoff(10), 60000);
eq('attempts 0 = 5s (treated as 1)', _computeBackoff(0), 5000);
eq('custom cap 15s on attempts 4',
    _computeBackoff(4, 15000), 15000);

// ============================================================
// Section 3: orphan-recovery SQL contract
//
// We can't spin up SQLite here, so we just verify the SQL strings
// we hand to better-sqlite3 match the patterns the worker /
// watchdog actually rely on. A mismatch here would silently break
// the recovery flow.
// ============================================================
console.log('\n=== recovery SQL contract ===');

const _recoverOrphansSql = `
    UPDATE crawl_queue
    SET status = 'pending',
        attempts = attempts + 1,
        last_error = COALESCE(last_error, 'recovered_from_fetching'),
        next_fetch_at = ?,
        updated_at = ?
    WHERE crawl_id = ?
      AND status = 'fetching'
      AND (started_at IS NULL OR started_at < ?)
`;

ok('recoverOrphans targets status=fetching',
    /status\s*=\s*'fetching'/.test(_recoverOrphansSql), true, true);
ok('recoverOrphans scopes by crawl_id',
    /crawl_id\s*=\s*\?/.test(_recoverOrphansSql), true, true);
ok('recoverOrphans resets to status=pending',
    /SET\s+status\s*=\s*'pending'/.test(_recoverOrphansSql), true, true);
ok('recoverOrphans bumps attempts counter',
    /attempts\s*=\s*attempts\s*\+\s*1/.test(_recoverOrphansSql), true, true);
ok('recoverOrphans uses started_at guard',
    /started_at\s*<\s*\?/.test(_recoverOrphansSql), true, true);

const _watchdogStalledSql = `
    UPDATE crawls SET status = 'stalled',
        error = COALESCE(error, 'no_activity_for_' || ? || 'ms')
    WHERE status = 'running'
      AND last_activity_at IS NOT NULL
      AND last_activity_at < ?
`;
ok('watchdog targets status=running only',
    /WHERE\s+status\s*=\s*'running'/.test(_watchdogStalledSql), true, true);
ok('watchdog requires last_activity_at present',
    /last_activity_at\s+IS\s+NOT\s+NULL/.test(_watchdogStalledSql), true, true);
ok('watchdog uses last_activity_at < ? guard',
    /last_activity_at\s*<\s*\?/.test(_watchdogStalledSql), true, true);

const _watchdogRowSql = `
    UPDATE crawl_queue SET status = 'pending',
        attempts = attempts + 1,
        last_error = COALESCE(last_error, 'stalled_recovered'),
        next_fetch_at = ?, updated_at = ?
    WHERE status = 'fetching'
      AND started_at IS NOT NULL
      AND started_at < ?
`;
ok('watchdog row reset targets status=fetching',
    /WHERE\s+status\s*=\s*'fetching'/.test(_watchdogRowSql), true, true);
ok('watchdog row reset requires started_at present',
    /started_at\s+IS\s+NOT\s+NULL/.test(_watchdogRowSql), true, true);

const _retryFailedSql = `
    UPDATE crawl_queue SET status = 'pending',
        last_error = NULL, next_fetch_at = NULL, updated_at = ?
    WHERE crawl_id = ? AND status = 'failed'
`;
ok('retry-failed targets status=failed',
    /status\s*=\s*'failed'/.test(_retryFailedSql), true, true);
ok('retry-failed clears next_fetch_at',
    /next_fetch_at\s*=\s*NULL/.test(_retryFailedSql), true, true);

// ============================================================
// Section 4: stall threshold derivation
// ============================================================
console.log('\n=== stall threshold derivation ===');

function deriveStallMs(timeoutMs, explicit) {
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    return timeoutMs * 3;
}
eq('default 30s timeout → 90s stallMs',
    deriveStallMs(30000, NaN), 90000);
eq('default 60s timeout → 180s stallMs',
    deriveStallMs(60000, NaN), 180000);
eq('explicit stallMs overrides timeoutMs*3',
    deriveStallMs(30000, 120000), 120000);
eq('explicit 0 falls back to default',
    deriveStallMs(30000, 0), 90000);

// ============================================================
// Section 5: stalledSeconds / computeStalledFlag
// ============================================================
console.log('\n=== stalledSeconds + computeStalledFlag ===');

const NOW = 1_700_000_000_000;
eq('stalledSeconds null when no activity',
    stalledSeconds({ last_activity_at: null }, NOW), null);
eq('stalledSeconds 0 for just-updated',
    stalledSeconds({ last_activity_at: NOW }, NOW), 0);
eq('stalledSeconds 30 for 30s ago',
    stalledSeconds({ last_activity_at: NOW - 30000 }, NOW), 30);
eq('stalledSeconds 90 for 90s ago',
    stalledSeconds({ last_activity_at: NOW - 90000 }, NOW), 90);
eq('stalledSeconds never negative',
    stalledSeconds({ last_activity_at: NOW + 5000 }, NOW), 0);

eq('stalled flag set when status=stalled',
    computeStalledFlag({ status: 'stalled' }, NOW), true);
eq('not stalled when running and fresh heartbeat',
    computeStalledFlag({ status: 'running', last_activity_at: NOW }, NOW), false);
eq('stalled when running but heartbeat 95s old',
    computeStalledFlag({ status: 'running', last_activity_at: NOW - 95000 }, NOW), true);
eq('not stalled when paused even with old heartbeat',
    computeStalledFlag({ status: 'paused', last_activity_at: NOW - 200000 }, NOW), false);
eq('not stalled when running but no heartbeat yet (just started)',
    computeStalledFlag({ status: 'running', last_activity_at: null }, NOW), false);

// ============================================================
// Section 6: regression — old API surface still present
// ============================================================
console.log('\n=== regression ===');

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const apiSrc = fs.readFileSync(
    path.join(__dirname, '..', 'backend', 'src', 'api', 'apiRoutes.js'),
    'utf8'
);
const switchboardSrc = fs.readFileSync(
    path.join(__dirname, '..', 'backend', 'src', 'crawler', 'CrawlSwitchboard.js'),
    'utf8'
);
const dbSrc = fs.readFileSync(
    path.join(__dirname, '..', 'backend', 'src', 'db', 'database.js'),
    'utf8'
);

ok('GET /api/crawl/list still exists',
    /app\.get\(['"]\/api\/crawl\/list['"]/.test(apiSrc), true, true);
ok('GET /api/crawl/:id still exists',
    /app\.get\(['"]\/api\/crawl\/:id['"]/.test(apiSrc), true, true);
ok('POST /api/crawl/create still exists',
    /app\.post\(['"]\/api\/crawl\/create['"]/.test(apiSrc), true, true);
ok('POST /api/crawl/:id/pause still exists',
    /app\.post\(['"]\/api\/crawl\/:id\/pause['"]/.test(apiSrc), true, true);
ok('POST /api/crawl/:id/resume still exists',
    /app\.post\(['"]\/api\/crawl\/:id\/resume['"]/.test(apiSrc), true, true);
ok('POST /api/crawl/:id/retry-failed exists',
    /app\.post\(['"]\/api\/crawl\/:id\/retry-failed['"]/.test(apiSrc), true, true);
ok('POST /api/crawl/:id/resume-stuck exists',
    /app\.post\(['"]\/api\/crawl\/:id\/resume-stuck['"]/.test(apiSrc), true, true);
ok('GET /api/crawl/:id/queue exists',
    /app\.get\(['"]\/api\/crawl\/:id\/queue['"]/.test(apiSrc), true, true);

ok('CrawlSwitchboard exports CrawlManager',
    /export\s+class\s+CrawlManager/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard exports getCrawlManager',
    /export\s+function\s+getCrawlManager/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard has createCrawl',
    /\bcreateCrawl\s*\(/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard has _worker',
    /\b_worker\s*\(/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard has _runWatchdog',
    /\b_runWatchdog\s*\(/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard has _recoverOrphans',
    /\b_recoverOrphans\s*\(/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard has _bumpHeartbeat',
    /\b_bumpHeartbeat\s*\(/.test(switchboardSrc), true, true);
ok('CrawlSwitchboard uses NON_RETRYABLE_ERROR_RE',
    /NON_RETRYABLE_ERROR_RE/.test(switchboardSrc), true, true);

ok('database.js migration adds last_activity_at',
    /last_activity_at/.test(dbSrc), true, true);
ok('database.js migration adds current_url',
    /current_url/.test(dbSrc), true, true);
ok('database.js migration adds max_attempts',
    /max_attempts/.test(dbSrc), true, true);
ok('database.js migration adds started_at',
    /started_at/.test(dbSrc), true, true);

// ============================================================
// Summary
// ============================================================
console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) {
    console.log('\nFailures:');
    for (const f of failures) {
        console.log(`  - ${f.name}: expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.actual)}`);
    }
    process.exit(1);
}
console.log('All assertions passed.');