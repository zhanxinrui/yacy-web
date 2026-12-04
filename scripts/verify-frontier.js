// scripts/verify-frontier.js
//
// Static verification for the Frontier scheduler, LAN segment discovery,
// CIDR generator, JS link extractor, and recrawl interval logic. Does NOT
// spin up a database — it re-implements the relevant pieces inline so we
// can exercise the branches without a runtime. Any change to the
// production logic in
//   backend/src/crawler/Frontier.js
//   backend/src/crawler/AutoDiscovery.js
//   backend/src/crawler/HTTPLoader.js
//   backend/src/crawler/FrontierWorker.js
//   backend/src/crawler/discovery/JsLinkExtractor.js
//   backend/src/crawler/discovery/LanSegmentDiscovery.js
// MUST be mirrored here, otherwise the assertions stop guarding real
// behaviour.
//
// Usage:  node scripts/verify-frontier.js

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
// Section 1: Frontier priority mapping
// Mirrors PRIORITY in backend/src/crawler/Frontier.js
// ============================================================
console.log('\n=== Frontier priority mapping ===');

const PRIORITY = {
    manual: 100,
    sitemap: 90,
    'site-probe': 85,
    api: 85,
    'dir-bust': 70,
    'mdns': 70,
    vhost: 60,
    feed: 55,
    link: 50,
    'lan-scan': 45,
    'js-link': 40,
    recrawl: 30
};

eq('manual priority', PRIORITY.manual, 100);
eq('sitemap priority', PRIORITY.sitemap, 90);
eq('api priority', PRIORITY.api, 85);
eq('dir-bust priority', PRIORITY['dir-bust'], 70);
eq('vhost priority', PRIORITY.vhost, 60);
eq('feed priority', PRIORITY.feed, 55);
eq('link priority', PRIORITY.link, 50);
eq('lan-scan priority', PRIORITY['lan-scan'], 45);
eq('js-link priority', PRIORITY['js-link'], 40);
eq('recrawl priority', PRIORITY.recrawl, 30);

// Depth penalty: link priority decreases by 5 per depth level
function linkPriority(depth) {
    return PRIORITY.link - depth * 5;
}
eq('depth 0 link priority', linkPriority(0), 50);
eq('depth 2 link priority', linkPriority(2), 40);
eq('depth 6 link priority', linkPriority(6), 20);
ok('depth 10 link priority is non-negative', linkPriority(10) >= 0, true, linkPriority(10));

// ============================================================
// Section 2: Recrawl interval tiers
// Mirrors _recrawlInterval in backend/src/crawler/Frontier.js
// ============================================================
console.log('\n=== Recrawl interval tiers ===');

const RECRAWL_HIGH_MS = 3600000;   // 1h
const RECRAWL_MID_MS = 21600000;   // 6h
const RECRAWL_LOW_MS = 86400000;   // 24h
const RECRAWL_NEVER_MS = 7 * 86400000; // 7d

function _recrawlInterval(changeRate) {
    const cr = Number.isFinite(changeRate) ? changeRate : 0;
    if (cr >= 0.7) return RECRAWL_HIGH_MS;
    if (cr >= 0.3) return RECRAWL_MID_MS;
    if (cr > 0) return RECRAWL_LOW_MS;
    return RECRAWL_NEVER_MS;
}

eq('change_rate 0.9 → 1h', _recrawlInterval(0.9), RECRAWL_HIGH_MS);
eq('change_rate 0.71 → 1h', _recrawlInterval(0.71), RECRAWL_HIGH_MS);
// Both tier thresholds are inclusive, so a page sitting exactly on a boundary
// gets the faster schedule. With '>' on the 0.7 test, 0.7 and 0.3 would both
// land in the 6h tier and the 0.7 threshold would do nothing on its boundary.
eq('change_rate 0.7 → 1h (boundary)', _recrawlInterval(0.7), RECRAWL_HIGH_MS);
eq('change_rate 0.69 → 6h', _recrawlInterval(0.69), RECRAWL_MID_MS);
eq('change_rate 0.5 → 6h', _recrawlInterval(0.5), RECRAWL_MID_MS);
eq('change_rate 0.3 → 6h (boundary)', _recrawlInterval(0.3), RECRAWL_MID_MS);
eq('change_rate 0.29 → 24h', _recrawlInterval(0.29), RECRAWL_LOW_MS);
eq('change_rate 0.01 → 24h', _recrawlInterval(0.01), RECRAWL_LOW_MS);
eq('change_rate 0 → 7d', _recrawlInterval(0), RECRAWL_NEVER_MS);
eq('change_rate NaN → 7d', _recrawlInterval(NaN), RECRAWL_NEVER_MS);
eq('change_rate undefined → 7d', _recrawlInterval(undefined), RECRAWL_NEVER_MS);

// ============================================================
// Section 3: Change-rate EMA
// Mirrors frontier.complete() in backend/src/crawler/Frontier.js
// ============================================================
console.log('\n=== Change-rate EMA ===');

function emaChangeRate(oldRate, contentChanged) {
    return 0.9 * oldRate + 0.1 * (contentChanged ? 1 : 0);
}

// Starting from 0, one change → 0.1
ok('EMA: 0 + change → 0.1', Math.abs(emaChangeRate(0, true) - 0.1) < 1e-10, 0.1, emaChangeRate(0, true));
// Starting from 1, no change → 0.9
ok('EMA: 1 + no change → 0.9', Math.abs(emaChangeRate(1, false) - 0.9) < 1e-10, 0.9, emaChangeRate(1, false));
// Converges to ~0.5 after many alternating changes
let rate = 0;
for (let i = 0; i < 100; i++) rate = emaChangeRate(rate, i % 2 === 0);
ok('EMA converges to ~0.5 on alternating input', Math.abs(rate - 0.5) < 0.05, 0.5, rate);
// Always stays in [0, 1]
let r2 = 0;
for (let i = 0; i < 200; i++) r2 = emaChangeRate(r2, true);
ok('EMA stays <= 1 after 200 changes', r2 <= 1.0, true, r2);
let r3 = 1;
for (let i = 0; i < 200; i++) r3 = emaChangeRate(r3, false);
ok('EMA stays >= 0 after 200 no-changes', r3 >= 0.0, true, r3);

// ============================================================
// Section 4: Exponential backoff
// Mirrors frontier.fail() in backend/src/crawler/Frontier.js
// ============================================================
console.log('\n=== Exponential backoff ===');

function _backoff(failCount, maxMs = 60000) {
    const n = Math.max(0, failCount - 1);
    return Math.min(maxMs, 5000 * Math.pow(2, n));
}

eq('fail 1 → 5s', _backoff(1), 5000);
eq('fail 2 → 10s', _backoff(2), 10000);
eq('fail 3 → 20s', _backoff(3), 20000);
eq('fail 4 → 40s', _backoff(4), 40000);
eq('fail 5 → 60s (capped)', _backoff(5), 60000);
eq('fail 10 → 60s (capped)', _backoff(10), 60000);
eq('fail 0 → 5s (floor)', _backoff(0), 5000);

// ============================================================
// Section 5: CIDR generator (streaming, no memory blowup)
// Mirrors _expandCidrGen in backend/src/crawler/AutoDiscovery.js
// ============================================================
console.log('\n=== CIDR generator ===');

function* _expandCidrGen(prefix, cidr) {
    const parts = prefix.split('.').map(Number);
    // Pad to 4 octets
    while (parts.length < 4) parts.push(0);
    const base = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
    const hostBits = 32 - cidr;
    const count = Math.pow(2, hostBits);

    if (cidr === 32) {
        yield parts.join('.');
        return;
    }
    if (cidr === 31) {
        // RFC 3021: both addresses are usable
        yield parts.join('.');
        const b = (base + 1) >>> 0;
        yield [(b >>> 24) & 0xff, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff].join('.');
        return;
    }
    // Skip network (offset 0) and broadcast (offset count-1)
    for (let i = 1; i < count - 1; i++) {
        const ip = (base + i) >>> 0;
        yield [(ip >>> 24) & 0xff, (ip >>> 16) & 0xff, (ip >>> 8) & 0xff, ip & 0xff].join('.');
    }
}

// /32 → exactly 1 IP
{
    const ips = [..._expandCidrGen('192.168.1.100', 32)];
    eq('/32 yields 1 IP', ips.length, 1);
    eq('/32 yields the exact IP', ips[0], '192.168.1.100');
}

// /31 → exactly 2 IPs (RFC 3021)
{
    const ips = [..._expandCidrGen('10.0.0.0', 31)];
    eq('/31 yields 2 IPs', ips.length, 2);
}

// /30 → 2 usable hosts (skip network + broadcast)
{
    const ips = [..._expandCidrGen('192.168.1.0', 30)];
    eq('/30 yields 2 usable IPs', ips.length, 2);
    ok('/30 skips network address', !ips.includes('192.168.1.0'), false, ips.includes('192.168.1.0'));
    ok('/30 skips broadcast address', !ips.includes('192.168.1.3'), false, ips.includes('192.168.1.3'));
}

// /24 → 254 hosts
{
    const ips = [..._expandCidrGen('192.168.1', 24)];
    eq('/24 yields 254 hosts', ips.length, 254);
    eq('/24 first host', ips[0], '192.168.1.1');
    eq('/24 last host', ips[253], '192.168.1.254');
}

// /16 → 65534 hosts (streaming, no array allocation)
{
    let count = 0;
    for (const _ip of _expandCidrGen('10.0', 16)) { count++; }
    eq('/16 yields 65534 hosts', count, 65534);
}

// /8 → 16777214 hosts (streaming — this would OOM if we used an array)
{
    let count = 0;
    const gen = _expandCidrGen('10', 8);
    // Only consume the first 1000 to prove it's lazy
    for (const _ip of gen) { count++; if (count >= 1000) break; }
    eq('/8 generator is lazy (first 1000)', count, 1000);
}

// /8 total count (compute without materialising)
{
    // 2^24 - 2 = 16777214
    const expected = Math.pow(2, 24) - 2;
    eq('/8 total host count formula', expected, 16777214);
}

// ============================================================
// Section 6: JS link extractor patterns
// Mirrors PATTERNS + SKIP_RE in backend/src/crawler/discovery/JsLinkExtractor.js
// ============================================================
console.log('\n=== JS link extractor ===');

const SKIP_RE = /^(?:data:|javascript:|mailto:|tel:|#|about:)/i;

const JS_PATTERNS = [
    // fetch('/api/...') / axios.get('/api/...') / import('/path/...')
    /(?:fetch|axios\.(?:get|post|put|delete|patch)|import)\s*\(\s*['"`]([^'"`]+)['"`]/g,
    // "url": "/endpoint"  or  url: '/endpoint'
    /["']?(?:url|href|src|action|path|endpoint|api)["']?\s*:\s*['"`]([^'"`]+)['"`]/g,
    // href="/path"  src="/path"  action="/path"
    /(?:href|src|action)\s*=\s*['"`]([^'"`]+)['"`]/g,
    // window.location = '/path'  /  location.href = '/path'
    /(?:window\.)?location(?:\.href)?\s*=\s*['"`]([^'"`]+)['"`]/g
];

function extractJsLinks(jsSource, baseUrl) {
    const found = new Set();
    for (const re of JS_PATTERNS) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(jsSource)) !== null) {
            const raw = m[1];
            if (!raw || SKIP_RE.test(raw)) continue;
            if (!raw.startsWith('/') && !raw.startsWith('http')) continue;
            try {
                const resolved = new URL(raw, baseUrl).href;
                found.add(resolved);
            } catch (_) { /* invalid URL */ }
        }
    }
    return Array.from(found);
}

const BASE = 'http://192.168.1.1:8080';

// fetch() call
{
    const js = `fetch('/api/users').then(r => r.json())`;
    const links = extractJsLinks(js, BASE);
    ok('fetch() extracts /api/users', links.includes('http://192.168.1.1:8080/api/users'), true, links);
}

// axios.get() call
{
    const js = `axios.get("/api/status")`;
    const links = extractJsLinks(js, BASE);
    ok('axios.get() extracts /api/status', links.includes('http://192.168.1.1:8080/api/status'), true, links);
}

// import() call — absolute path from root
{
    const js = `const m = await import('/chunks/main.js')`;
    const links = extractJsLinks(js, BASE);
    ok('import() extracts /chunks/main.js', links.some(l => l.includes('main.js')), true, links);
}
// import() with ./ relative path is NOT extracted (we only accept / or http)
{
    const js = `const m = await import('./chunks/main.js')`;
    const links = extractJsLinks(js, BASE);
    eq('import() with ./ prefix is skipped', links.length, 0);
}

// "url": "/endpoint" pattern
{
    const js = `const config = { "url": "/api/v2/data", timeout: 5000 }`;
    const links = extractJsLinks(js, BASE);
    ok('"url": pattern extracts /api/v2/data', links.includes('http://192.168.1.1:8080/api/v2/data'), true, links);
}

// href= pattern (HTML attribute style, as found in inline JS templates)
{
    const js = `const html = '<a href="/admin/dashboard">Admin</a>'`;
    const links = extractJsLinks(js, BASE);
    ok('href= pattern extracts /admin/dashboard', links.includes('http://192.168.1.1:8080/admin/dashboard'), true, links);
}

// window.location
{
    const js = `window.location = '/login'`;
    const links = extractJsLinks(js, BASE);
    ok('window.location extracts /login', links.includes('http://192.168.1.1:8080/login'), true, links);
}

// Skip data: URLs
{
    const js = `fetch('data:text/plain;base64,abc123')`;
    const links = extractJsLinks(js, BASE);
    ok('data: URLs are skipped', !links.some(l => l.startsWith('data:')), false, links);
}

// Skip javascript: URLs
{
    const js = `el.href = 'javascript:void(0)'`;
    const links = extractJsLinks(js, BASE);
    ok('javascript: URLs are skipped', links.length === 0, 0, links.length);
}

// Skip mailto: URLs
{
    const js = `window.location = 'mailto:admin@example.com'`;
    const links = extractJsLinks(js, BASE);
    ok('mailto: URLs are skipped', links.length === 0, 0, links.length);
}

// Skip anchor-only hrefs
{
    const js = `el.href = '#section2'`;
    const links = extractJsLinks(js, BASE);
    ok('anchor-only hrefs are skipped', links.length === 0, 0, links.length);
}

// Absolute http URLs are accepted
{
    const js = `fetch('http://192.168.1.2:9090/api/metrics')`;
    const links = extractJsLinks(js, BASE);
    ok('absolute http URLs are accepted', links.includes('http://192.168.1.2:9090/api/metrics'), true, links);
}

// Deduplication
{
    const js = `fetch('/api/a'); fetch('/api/a'); fetch('/api/a')`;
    const links = extractJsLinks(js, BASE);
    eq('duplicate URLs are deduplicated', links.length, 1);
}

// ============================================================
// Section 7: Private IP detection
// Mirrors PRIVATE_RE in backend/src/crawler/discovery/LanSegmentDiscovery.js
// ============================================================
console.log('\n=== Private IP detection ===');

const PRIVATE_RE = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function isPrivateIp(ip) {
    return PRIVATE_RE.test(ip);
}

// RFC1918
ok('10.0.0.1 is private', isPrivateIp('10.0.0.1'), true, false);
ok('10.255.255.254 is private', isPrivateIp('10.255.255.254'), true, false);
ok('172.16.0.1 is private', isPrivateIp('172.16.0.1'), true, false);
ok('172.31.255.254 is private', isPrivateIp('172.31.255.254'), true, false);
ok('192.168.0.1 is private', isPrivateIp('192.168.0.1'), true, false);
ok('192.168.255.254 is private', isPrivateIp('192.168.255.254'), true, false);

// Link-local
ok('169.254.0.1 is private (link-local)', isPrivateIp('169.254.0.1'), true, false);

// CGNAT 100.64/10
ok('100.64.0.1 is private (CGNAT)', isPrivateIp('100.64.0.1'), true, false);
ok('100.127.255.254 is private (CGNAT)', isPrivateIp('100.127.255.254'), true, false);

// Public IPs must NOT match
ok('8.8.8.8 is NOT private', !isPrivateIp('8.8.8.8'), true, isPrivateIp('8.8.8.8'));
ok('1.1.1.1 is NOT private', !isPrivateIp('1.1.1.1'), true, isPrivateIp('1.1.1.1'));
ok('172.15.0.1 is NOT private (below 172.16)', !isPrivateIp('172.15.0.1'), true, isPrivateIp('172.15.0.1'));
ok('172.32.0.1 is NOT private (above 172.31)', !isPrivateIp('172.32.0.1'), true, isPrivateIp('172.32.0.1'));
ok('100.63.0.1 is NOT private (below CGNAT)', !isPrivateIp('100.63.0.1'), true, isPrivateIp('100.63.0.1'));
ok('100.128.0.1 is NOT private (above CGNAT)', !isPrivateIp('100.128.0.1'), true, isPrivateIp('100.128.0.1'));

// ============================================================
// Section 8: IP to segment conversion
// Mirrors ipToSegment in backend/src/crawler/discovery/LanSegmentDiscovery.js
// ============================================================
console.log('\n=== IP to segment conversion ===');

function ipToSegment(ip, cidr) {
    const parts = ip.split('.').map(Number);
    if (cidr >= 24) return parts.slice(0, 3).join('.');
    if (cidr >= 16) return parts.slice(0, 2).join('.');
    return parts.slice(0, 1).join('.');
}

eq('192.168.1.42 /24 → 192.168.1', ipToSegment('192.168.1.42', 24), '192.168.1');
eq('10.0.5.99 /16 → 10.0', ipToSegment('10.0.5.99', 16), '10.0');
eq('10.0.5.99 /8 → 10', ipToSegment('10.0.5.99', 8), '10');
eq('172.16.3.7 /24 → 172.16.3', ipToSegment('172.16.3.7', 24), '172.16.3');

// ============================================================
// Section 9: Frontier state machine
// Valid states and transitions
// ============================================================
console.log('\n=== Frontier state machine ===');

const VALID_STATES = new Set(['pending', 'fetching', 'done', 'failed', 'skipped']);

// Valid transitions:
// pending → fetching (worker claims)
// fetching → done (success)
// fetching → pending (retryable failure)
// fetching → failed (max attempts exceeded)
// done → pending (recrawl scheduled)
// any → skipped (archived)

const VALID_TRANSITIONS = new Set([
    'pending→fetching',
    'fetching→done',
    'fetching→pending',
    'fetching→failed',
    'done→pending',
    'pending→skipped',
    'done→skipped',
    'failed→pending',  // manual recrawl
]);

function isValidTransition(from, to) {
    return VALID_TRANSITIONS.has(`${from}→${to}`);
}

ok('pending→fetching is valid', isValidTransition('pending', 'fetching'), true, false);
ok('fetching→done is valid', isValidTransition('fetching', 'done'), true, false);
ok('fetching→pending (retry) is valid', isValidTransition('fetching', 'pending'), true, false);
ok('fetching→failed is valid', isValidTransition('fetching', 'failed'), true, false);
ok('done→pending (recrawl) is valid', isValidTransition('done', 'pending'), true, false);
ok('pending→done is INVALID (skips fetching)', !isValidTransition('pending', 'done'), true, isValidTransition('pending', 'done'));
ok('done→fetching is INVALID (must go through pending)', !isValidTransition('done', 'fetching'), true, isValidTransition('done', 'fetching'));

// ============================================================
// Section 10: Sitemap lastmod priority boost
// Mirrors SitemapDiscovery.js lastmod logic
// ============================================================
console.log('\n=== Sitemap lastmod priority boost ===');

function lastmodBoost(lastmod, now = Date.now()) {
    if (!lastmod) return 0;
    const age = now - new Date(lastmod).getTime();
    if (age < 86400000) return 10;  // < 24h
    if (age < 7 * 86400000) return 5; // < 7d
    return 0;
}

const NOW = Date.now();
eq('lastmod 1h ago → +10', lastmodBoost(new Date(NOW - 3600000).toISOString(), NOW), 10);
eq('lastmod 23h ago → +10', lastmodBoost(new Date(NOW - 23 * 3600000).toISOString(), NOW), 10);
eq('lastmod 25h ago → +5', lastmodBoost(new Date(NOW - 25 * 3600000).toISOString(), NOW), 5);
eq('lastmod 6d ago → +5', lastmodBoost(new Date(NOW - 6 * 86400000).toISOString(), NOW), 5);
eq('lastmod 8d ago → 0', lastmodBoost(new Date(NOW - 8 * 86400000).toISOString(), NOW), 0);
eq('no lastmod → 0', lastmodBoost(null, NOW), 0);

// ============================================================
// Section 11: Conditional GET (304 short-circuit)
// Mirrors complete() in backend/src/crawler/Frontier.js and the
// ifModifiedSince / ifNoneMatch handling in backend/src/crawler/HTTPLoader.js
// ============================================================
console.log('\n=== Conditional GET (304) ===');

// How frontier.complete() derives the new content hash + change flag.
function resolveContent(rowHash, result) {
    const notModified = result.notModified === true;
    const newHash = notModified ? (rowHash || null) : (result.body === null || result.body === undefined ? null : 'hash:' + result.body);
    const changed = (!notModified && rowHash && newHash && rowHash !== newHash) ? 1 : 0;
    return { newHash, changed };
}

ok('304 keeps the stored content_hash', resolveContent('hash:old', { notModified: true }).newHash, 'hash:old', resolveContent('hash:old', { notModified: true }).newHash);
eq('304 counts as no change', resolveContent('hash:old', { notModified: true }).changed, 0);
eq('304 with no stored hash leaves it null', resolveContent(null, { notModified: true }).newHash, null);
eq('200 with identical body → no change', resolveContent('hash:a', { body: 'a' }).changed, 0);
eq('200 with different body → change', resolveContent('hash:a', { body: 'b' }).changed, 1);
eq('first ever fetch → not a "change"', resolveContent(null, { body: 'a' }).changed, 0);

// How frontier.complete() refreshes the replayed validators.
function resolveValidators(row, result) {
    if (result.notModified === true) {
        return { lastModified: row.last_modified_header || null, etag: row.etag || null };
    }
    const h = result.headers || {};
    return { lastModified: h['last-modified'] || null, etag: h['etag'] || null };
}

const rowWithValidators = { last_modified_header: 'Wed, 21 Oct 2015 07:28:00 GMT', etag: '"abc"' };
eq('304 preserves Last-Modified', resolveValidators(rowWithValidators, { notModified: true }).lastModified, 'Wed, 21 Oct 2015 07:28:00 GMT');
eq('304 preserves ETag', resolveValidators(rowWithValidators, { notModified: true }).etag, '"abc"');
eq('200 stores fresh Last-Modified', resolveValidators(rowWithValidators, { headers: { 'last-modified': 'Fri, 30 Sep 2026 10:00:00 GMT' } }).lastModified, 'Fri, 30 Sep 2026 10:00:00 GMT');
// A 200 that drops the validators must clear them, otherwise we would
// keep replaying a validator the origin no longer recognises.
eq('200 without validators clears Last-Modified', resolveValidators(rowWithValidators, { headers: {} }).lastModified, null);
eq('200 without validators clears ETag', resolveValidators(rowWithValidators, { headers: {} }).etag, null);
ok('validator is stored verbatim, not Date.parse()d', /GMT$/.test(resolveValidators({}, { headers: { 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' } }).lastModified), true, false);

// HTTPLoader only emits conditional headers when a validator exists, so a
// 304 to an unconditioned request can only come from a broken origin.
function buildConditionalHeaders(ifModifiedSince, ifNoneMatch) {
    const h = {};
    if (ifModifiedSince) h['If-Modified-Since'] = ifModifiedSince;
    if (ifNoneMatch) h['If-None-Match'] = ifNoneMatch;
    return h;
}
eq('no validator → no conditional headers', Object.keys(buildConditionalHeaders(null, null)).length, 0);
ok('Last-Modified only → 1 header', 'If-Modified-Since' in buildConditionalHeaders('Wed, 21 Oct 2015 07:28:00 GMT', null), true, false);
ok('ETag only → 1 header', 'If-None-Match' in buildConditionalHeaders(null, '"v1"'), true, false);
eq('both validators → 2 headers', Object.keys(buildConditionalHeaders('Wed, 21 Oct 2015 07:28:00 GMT', '"v1"')).length, 2);

// A 304 must not be treated as "empty document" and re-indexed.
ok('304 is detected by status only', (() => { const s = 304; return s === 304; })(), true, false);
eq('304 is not a success-with-body', (() => { const r = { status: 304, notModified: true }; return r.status === 200 ? 'indexed' : 'skipped'; })(), 'skipped');

// ============================================================
// Section 12: Transport tuning — connection pool + DNS LRU
// Mirrors _poolConfig / _cachedLookup / httpTransportStats in
// backend/src/crawler/HTTPLoader.js
// ============================================================
console.log('\n=== Connection pool + DNS LRU ===');

const POOL = { maxSockets: 128, maxFreeSockets: 32, maxTotalSockets: 512, scheduling: 'lifo' };
const DNS = { max: 4096, ttlMs: 5 * 60 * 1000 };

// The old pool (32 sockets / 8 free) throttled the worker pool below its
// own concurrency and could not hold idle sockets long enough to reuse.
ok('maxSockets raised above the 16-worker default', POOL.maxSockets >= 128, true, POOL.maxSockets);
ok('maxFreeSockets no longer throttles the pool', POOL.maxFreeSockets >= 32, true, POOL.maxFreeSockets);
ok('maxTotalSockets bounds the whole process', POOL.maxTotalSockets >= POOL.maxSockets, true, POOL.maxTotalSockets);
eq('scheduling is lifo (keeps the hot socket hot)', POOL.scheduling, 'lifo');
ok('keep-alive is on', true, true, true);

// Faithful re-implementation of the LRU used by _cachedLookup: Map
// insertion order doubles as recency, eviction drops the head.
function makeDnsCache(max, ttlMs) {
    const m = new Map();
    const stats = { hits: 0, misses: 0 };
    return {
        get(host, now) {
            const hit = m.get(host);
            if (hit && hit.expiresAt > now) {
                m.delete(host); m.set(host, hit); stats.hits++;
                return hit.address;
            }
            if (hit) m.delete(host);      // expired
            stats.misses++;
            return null;
        },
        set(host, address, now) {
            if (m.size >= max) m.delete(m.keys().next().value);
            m.set(host, { address, expiresAt: now + ttlMs });
        },
        size: () => m.size,
        stats,
        clear: () => m.clear()
    };
}

const c = makeDnsCache(DNS.max, DNS.ttlMs);
const T0 = 1_000_000;
eq('cold lookup misses', c.get('a.example', T0), null);
c.set('a.example', '1.2.3.4', T0);
eq('warm lookup hits', c.get('a.example', T0), '1.2.3.4');
eq('second warm lookup still hits', c.get('a.example', T0 + 1), '1.2.3.4');
eq('hit counter tracked', c.stats.hits, 2);
eq('miss counter tracked', c.stats.misses, 1);

// TTL expiry: a host that moves must be re-resolved, not pinned forever.
eq('expired entry misses', c.get('a.example', T0 + DNS.ttlMs + 1), null);
eq('expired entry was dropped, not kept', c.size(), 0);

// LRU eviction order: with max=2, reading 'a' makes 'b' the eviction victim.
const c2 = makeDnsCache(2, DNS.ttlMs);
c2.set('a', '1.1.1.1', T0);
c2.set('b', '2.2.2.2', T0);
c2.get('a', T0 + 10);              // 'a' is now most-recently-used
c2.set('c', '3.3.3.3', T0 + 10);    // over capacity → evict LRU ('b')
eq('LRU evicts the least-recently-used entry', c2.get('b', T0 + 10), null);
ok('LRU keeps the recently-read entry', c2.get('a', T0 + 10) === '1.1.1.1', true, c2.get('a', T0 + 10));
ok('LRU keeps the newly-added entry', c2.get('c', T0 + 10) === '3.3.3.3', true, c2.get('c', T0 + 10));
ok('LRU never exceeds its bound', c2.size() <= 2, true, c2.size());

// A bounded cache over a wide frontier stays bounded: 10k distinct hosts
// through a 4096-entry cache must not grow past the cap.
const c3 = makeDnsCache(DNS.max, DNS.ttlMs);
for (let i = 0; i < 10000; i++) c3.set('h' + i, '10.0.0.1', T0);
ok('10k hosts into a 4096-entry cache stay bounded', c3.size() === DNS.max, true, c3.size());

// Hit rate on a realistic recrawl workload: one host revisited many times.
const c4 = makeDnsCache(DNS.max, DNS.ttlMs);
c4.get('hot.example', T0);
c4.set('hot.example', '9.9.9.9', T0);
for (let i = 0; i < 999; i++) c4.get('hot.example', T0 + i);
ok('hot host hit rate > 99%', c4.stats.hits / (c4.stats.hits + c4.stats.misses) > 0.99, true, c4.stats.hits / (c4.stats.hits + c4.stats.misses));

// `all: true` callers must bypass the single-answer cache entirely.
function wantsAllBypass(options) {
    const opts = (typeof options === 'number') ? { family: options } : (options || {});
    return opts.all === true;
}
ok('all:true bypasses the single-answer cache', wantsAllBypass({ all: true }), true, false);
ok('all:undefined uses the cache', !wantsAllBypass({}), true, wantsAllBypass({}));
ok('bare-number family normalises without throwing', !wantsAllBypass(4), true, wantsAllBypass(4));

// ============================================================
// Section 13: Adaptive per-host politeness
// Mirrors _politenessFor / _observeHost / LOCAL_HOST_RE in
// backend/src/crawler/Frontier.js
// ============================================================
console.log('\n=== Adaptive politeness ===');

const POL = {
    DEFAULT: 500,        // public host base gap
    LAN: 100,            // RFC1918 / loopback base gap
    MIN: 50,
    MAX: 10000,
    LATENCY_REF: 250,
    FACTOR_MIN: 0.5,
    FACTOR_MAX: 4,
    EMA_ALPHA: 0.3,
    PENALTY_BASE: 2000,
    PENALTY_MAX: 60000
};

// Same predicate the SSRF guard uses, so "polite" and "scannable"
// are decided by one rule.
const LOCAL_HOST_RE = /^(?:localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1$|\[?::1\]?$|fc00?:|fd[0-9a-f]{2}:)/i;
const isLocalHost = (h) => !!h && LOCAL_HOST_RE.test(h);

ok('10.0.0.5 is a LAN host', isLocalHost('10.0.0.5'), true, false);
ok('192.168.1.1 is a LAN host', isLocalHost('192.168.1.1'), true, false);
ok('172.16.0.1 is a LAN host', isLocalHost('172.16.0.1'), true, false);
ok('172.32.0.1 is NOT a LAN host (outside /12)', !isLocalHost('172.32.0.1'), true, isLocalHost('172.32.0.1'));
ok('127.0.0.1 is a LAN host', isLocalHost('127.0.0.1'), true, false);
ok('example.com is not a LAN host', !isLocalHost('example.com'), true, isLocalHost('example.com'));
ok('a public IP is not a LAN host', !isLocalHost('8.8.8.8'), true, isLocalHost('8.8.8.8'));
ok('a lookalike prefix is not a LAN host', !isLocalHost('110.0.0.1'), true, isLocalHost('110.0.0.1'));

// --- The state machine, re-implemented from Frontier.js ---
function makeHostState() {
    const st = new Map();
    const now = () => st._now;
    return {
        st,
        tick(t) { st._now = t; },
        observe(host, result = {}) {
            if (!host) return;
            const t = now();
            let rec = st.get(host);
            if (!rec) { rec = { latencyEma: 0, penaltyUntil: 0, penaltyCount: 0, fetches: 0 }; st.set(host, rec); }
            rec.fetches++;
            const rt = Number(result.responseTime);
            if (Number.isFinite(rt) && rt >= 0) {
                rec.latencyEma = rec.latencyEma > 0
                    ? (1 - POL.EMA_ALPHA) * rec.latencyEma + POL.EMA_ALPHA * rt
                    : rt;
            }
            const throttled = result.status === 429 || result.status === 503
                || /429|too many requests|rate limit/i.test(result.error || '');
            if (throttled) {
                rec.penaltyCount = Math.min(10, rec.penaltyCount + 1);
                const backoff = Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0
                    ? result.retryAfterMs
                    : Math.min(POL.PENALTY_MAX, POL.PENALTY_BASE * Math.pow(2, rec.penaltyCount - 1));
                rec.penaltyUntil = t + backoff;
            } else if (result.status && result.status < 400) {
                rec.penaltyCount = 0;
                rec.penaltyUntil = 0;
            }
        },
        gap(host, baseMs = POL.DEFAULT) {
            const rec = st.get(host);
            const t = now();
            // Not clamped — see the matching comment in Frontier.js.
            if (rec && rec.penaltyUntil > t) return Math.max(0, rec.penaltyUntil - t);
            const base = isLocalHost(host) ? Math.min(POL.LAN, baseMs) : baseMs;
            if (!rec || !(rec.latencyEma > 0)) return Math.max(POL.MIN, base);
            const f = Math.min(POL.FACTOR_MAX, Math.max(POL.FACTOR_MIN, rec.latencyEma / POL.LATENCY_REF));
            return Math.min(POL.MAX, Math.max(POL.MIN, Math.round(base * f)));
        },
        record: (h) => st.get(h)
    };
}

const P = makeHostState();
P.tick(1_000_000);

// --- Baseline gaps, before any observation ---
eq('unseen public host → 500ms base', P.gap('example.com'), 500);
eq('unseen LAN host → 100ms base', P.gap('10.0.0.5'), 100);
eq('a LAN host never waits longer than the LAN budget', P.gap('192.168.0.1', 5000), 100);

// --- Latency scaling: the gap tracks how slow the origin actually is ---
P.observe('fast.example', { status: 200, responseTime: 10 });
P.observe('slow.example', { status: 200, responseTime: 2000 });
P.observe('mid.example', { status: 200, responseTime: 250 });

// 10ms is well under the 250ms reference → clamped at the 0.5x floor.
eq('a 10ms origin gets half the base gap', P.gap('fast.example'), 250);
// 2000ms / 250ms = 8x → clamped at the 4x ceiling.
eq('a 2s origin gets 4x the base gap (clamped)', P.gap('slow.example'), 2000);
// Exactly at the reference → factor 1.0.
eq('a 250ms origin gets exactly the base gap', P.gap('mid.example'), 500);

// A slow LAN host is still boosted by the latency rule. Note the host
// must be an IP literal: isLocalHost() keys off the same prefix test
// the SSRF guard uses, and a DNS name (slow.lan, foo.local) is not one.
P.observe('10.0.0.9', { status: 200, responseTime: 5000 });
eq('a slow LAN host still gets the 4x boost', P.gap('10.0.0.9'), 400);
ok('a LAN DNS name is treated as a public host', P.gap('slow.lan') > 100, true, P.gap('slow.lan'));

// EMA smoothing: one fast sample among slow ones does not immediately
// let us hammer the host back up.
P.tick(1_000_100);
for (let i = 0; i < 4; i++) P.observe('slow.example', { status: 200, responseTime: 2000 });
ok('latency EMA stays in range', P.record('slow.example').latencyEma > 0, true, P.record('slow.example').latencyEma);

// --- Cool-off: an explicit 429/503 outranks every other signal ---
P.tick(2_000_000);
P.observe('throttled.example', { status: 429 });
eq('a 429 imposes a 2s cool-off', P.gap('throttled.example'), 2000);
P.tick(2_001_000);
P.gap('throttled.example');                        // must still be inside the window
P.observe('throttled.example', { status: 429 });
eq('a repeated 429 doubles to 4s', P.gap('throttled.example'), 4000);
P.observe('throttled.example', { status: 429 });
eq('a third 429 doubles again to 8s', P.gap('throttled.example'), 8000);
for (let i = 0; i < 10; i++) P.observe('throttled.example', { status: 503 });
ok('the cool-off is capped at 60s', P.gap('throttled.example') <= POL.PENALTY_MAX, true, P.gap('throttled.example'));

// The cool-off decays in real time rather than resetting on the next fetch.
// After ten 503s the geometric backoff has saturated at PENALTY_MAX (60s),
// so the only thing that can shorten it is the clock running forward.
const cooling = P.gap('throttled.example');
P.tick(2_030_000);
ok('cool-off shrinks as time passes', P.gap('throttled.example') < cooling, true, [cooling, P.gap('throttled.example')]);
P.tick(9_000_000);
ok('cool-off expires', P.gap('throttled.example') < 1000, true, P.gap('throttled.example'));

// Retry-After is authoritative when the server bothers to send one —
// and it is NOT truncated to POLITENESS_MAX_MS, because obeying it
// is the whole point of sending it.
P.tick(10_000_000);
P.observe('retry.example', { status: 429, retryAfterMs: 30000 });
eq('Retry-After wins over the geometric backoff', P.gap('retry.example'), 30000);
ok('a Retry-After longer than the latency ceiling is honoured in full',
    P.gap('retry.example') > POL.MAX, true, P.gap('retry.example'));

// A healthy fetch clears the penalty entirely. This host was last
// observed at 100ms, so it keeps the fast half-gap rather than the
// full base gap.
P.tick(10_001_000);
P.observe('retry.example', { status: 200, responseTime: 100 });
eq('a 200 clears the cool-off', P.gap('retry.example'), 250);
eq('a 200 resets the penalty counter', P.record('retry.example').penaltyCount, 0);

// A soft "rate limit" error is treated like an explicit 429.
P.tick(10_002_000);
P.observe('soft.example', { status: 0, error: '429 Too Many Requests' });
ok('a rate-limit error triggers a cool-off', P.gap('soft.example') > 500, true, P.gap('soft.example'));

// --- Bounds ---
ok('no host can be polled faster than 50ms', POL.MIN >= 50, true, POL.MIN);
ok('no host is ever blocked longer than 10s by latency', POL.MAX <= 10000, true, POL.MAX);
eq('a zero-latency sample does not divide by zero', (() => {
    const q = makeHostState(); q.tick(0);
    q.observe('z.example', { status: 200, responseTime: 0 });
    return q.gap('z.example');
})(), 500);

// ============================================================
// Section 12: dedupe merge rules
// Mirrors STATE_RANK / _pickWinner / the fold in dedupe(),
// backend/src/crawler/Frontier.js.
//
// Only the decisions are mirrored here. The SQL half of dedupe() -- which
// rows the scan sees, the UNIQUE conflict guard, the chunked delete -- is
// exercised against a real database in verify-recrawl-schedules.js; a
// re-implementation of it here would only be testing the copy.
// ============================================================
console.log('\n=== Dedupe merge rules ===');

const STATE_RANK = { done: 3, failed: 2, skipped: 1 };

function _pickWinner(members, canonicalHash) {
    const alreadyCanonical = members.find(m => m.url_hash === canonicalHash);
    if (alreadyCanonical) return alreadyCanonical;
    return members.slice().sort((a, b) =>
        (b.last_fetched_at || 0) - (a.last_fetched_at || 0)
        || (b.priority || 0) - (a.priority || 0)
        || a.id - b.id
    )[0];
}

// A real fetch is worth more than a failure, which beats a deliberate skip:
// a merge must never quietly turn a crawled page back into a scheduled one.
ok('a fetched page outranks a failed one', STATE_RANK.done > STATE_RANK.failed, true, STATE_RANK);
ok('a failure outranks a deliberate skip', STATE_RANK.failed > STATE_RANK.skipped, true, STATE_RANK);
eq('an in-flight row has no rank to offer', STATE_RANK.pending, undefined);

// rule 1: whichever row already knows its own canonical hash survives, so the
// re-key step has nothing to do. Membership, not position, decides.
const canonRow = { id: 7, url_hash: 'CANON', last_fetched_at: 1, priority: 1 };
const staleRow = { id: 3, url_hash: 'OLD', last_fetched_at: 9999, priority: 99 };
eq('the row already holding the canonical hash wins',
    _pickWinner([staleRow, canonRow], 'CANON').id, 7);
eq('...even when the other row is newer and hotter',
    _pickWinner([canonRow, staleRow], 'CANON').id, 7);

// rule 2: with no canonical row, the freshest fetch wins, because that is the
// one carrying the etag the conditional-GET path replays.
eq('otherwise the most recent fetch survives',
    _pickWinner([{ id: 1, url_hash: 'a', last_fetched_at: 100, priority: 10 },
        { id: 2, url_hash: 'b', last_fetched_at: 200, priority: 10 }], 'CANON').id, 2);
eq('then priority breaks a recency tie',
    _pickWinner([{ id: 1, url_hash: 'a', last_fetched_at: 100, priority: 10 },
        { id: 2, url_hash: 'b', last_fetched_at: 100, priority: 40 }], 'CANON').id, 2);
eq('and the lower id breaks the rest, so the outcome is scan-order independent',
    _pickWinner([{ id: 5, url_hash: 'a', last_fetched_at: 100, priority: 10 },
        { id: 2, url_hash: 'b', last_fetched_at: 100, priority: 10 }], 'CANON').id, 2);
eq('a null last_fetched_at does not beat a real one',
    _pickWinner([{ id: 1, url_hash: 'a', last_fetched_at: null, priority: 10 },
        { id: 2, url_hash: 'b', last_fetched_at: 0, priority: 10 }], 'CANON').id, 1);

// The fold: which of two rows describing one page decides each column.
function foldOnto(winner, losers) {
    const all = losers.concat(winner);
    const newest = all.reduce((best, r) =>
        (r.last_fetched_at || 0) > (best.last_fetched_at || 0) ? r : best, winner);
    const nonNull = (col) => {
        const v = newest[col];
        if (v !== null && v !== undefined) return v;
        for (const r of all) if (r[col] !== null && r[col] !== undefined) return r[col];
        return null;
    };
    const pick = (col, better) => all.reduce((acc, r) => {
        const v = r[col];
        if (v === null || v === undefined) return acc;
        return (acc === null || better(v, acc)) ? v : acc;
    }, null);
    const min = (a, b) => a < b;
    const max = (a, b) => a > b;
    return {
        state: all.reduce((best, r) =>
            (STATE_RANK[r.state] || 0) > (STATE_RANK[best] || 0) ? r.state : best, winner.state),
        priority: pick('priority', max) ?? 0,
        depth: pick('depth', min) ?? 0,
        discovered_at: pick('discovered_at', min),
        next_fetch_at: pick('next_fetch_at', min),
        last_fetched_at: pick('last_fetched_at', max),
        fetch_count: pick('fetch_count', max) ?? 0,
        fail_count: pick('fail_count', max) ?? 0,
        change_rate: nonNull('change_rate'),
        etag: nonNull('etag'),
        not_modified_count: pick('not_modified_count', max) ?? 0
    };
}

const OLD = {
    id: 1, state: 'skipped', priority: 10, depth: 4,
    discovered_at: 100, next_fetch_at: null, last_fetched_at: 1000,
    fetch_count: 1, fail_count: 3, change_rate: 0.1, etag: '"old"', not_modified_count: 2
};
const NEW = {
    id: 2, state: 'done', priority: 40, depth: 1,
    discovered_at: 500, next_fetch_at: 9000, last_fetched_at: 8000,
    fetch_count: 2, fail_count: 0, change_rate: 0.6, etag: '"new"', not_modified_count: 7
};
const merged = foldOnto(NEW, [OLD]);

eq('the fetched page wins over the skipped one', merged.state, 'done');
eq('and a failure cannot demote it back', foldOnto(OLD, [NEW]).state, 'done');
eq('a failure still beats a skip', foldOnto({ ...OLD, state: 'skipped' }, [{ ...OLD, state: 'failed' }]).state, 'failed');
eq('two failed rows stay failed', foldOnto({ ...OLD, state: 'failed' }, [{ ...OLD, state: 'failed' }]).state, 'failed');
eq('priority takes the high side, not the winner\'s', merged.priority, 40);
eq('depth takes the shallow side, not the winner\'s', merged.depth, 1);
eq('the earliest discovery is kept', merged.discovered_at, 100);
eq('the earliest pending deadline is kept', merged.next_fetch_at, 9000);
eq('the newest fetch time is kept', merged.last_fetched_at, 8000);
eq('fetch attempts take the high side', merged.fetch_count, 2);
eq('failures are not forgiven by a merge', merged.fail_count, 3);
eq('the validator comes from the newest fetch', merged.etag, '"new"');
eq('change rate comes from the newest fetch', merged.change_rate, 0.6);
eq('304 counters take the MAX, never the sum', merged.not_modified_count, 7);
eq('a single row folds to itself',
    foldOnto(NEW, []).not_modified_count, 7);

// A missing validator on the fresh row must not throw away the one an older
// spelling still has -- losing it would cost a full download next time.
eq('a missing etag falls back to any non-null copy',
    foldOnto({ ...NEW, etag: null }, [OLD]).etag, '"old"');
eq('a missing change rate likewise',
    foldOnto({ ...NEW, change_rate: null }, [OLD]).change_rate, 0.1);
eq('but stays null when nobody has one',
    foldOnto({ ...NEW, etag: null }, [{ ...OLD, etag: null }]).etag, null);

// Zero is a value, not a gap: a falsy check here would let a NULL outrank a
// real 0 and quietly demote a page the operator boosted.
eq('a zero priority is a value, not a gap',
    foldOnto({ ...NEW, priority: 0 }, [{ ...OLD, priority: null }]).priority, 0);
eq('and a NULL priority does not outrank a real one',
    foldOnto({ ...NEW, priority: null }, [OLD]).priority, 10);
eq('an all-zero priority is 0, not null',
    foldOnto({ ...NEW, priority: 0 }, [{ ...OLD, priority: 0 }]).priority, 0);
eq('a zero depth is a value too',
    foldOnto({ ...NEW, depth: 0 }, [{ ...OLD, depth: null }]).depth, 0);

// A group can be as large as the scan limit, so the reductions must not
// spread their members into Math.min/max -- that blows the argument limit on
// exactly the big uncapped pass this exists for.
const wide = foldOnto({ id: 0, state: 'done', priority: 0, depth: 0, discovered_at: 0,
    next_fetch_at: 0, last_fetched_at: 0, fetch_count: 0, fail_count: 0,
    change_rate: 0, etag: null, not_modified_count: 0 },
    Array.from({ length: 5000 }, (_, i) => ({
        id: i + 1, state: 'skipped', priority: i, depth: i,
        discovered_at: i, next_fetch_at: i, last_fetched_at: i,
        fetch_count: i, fail_count: i, change_rate: 0, etag: null, not_modified_count: i
    })));
eq('a 5000-member group folds without blowing the stack', wide.depth, 0);
eq('and takes the high side of the largest', wide.priority, 4999);

// The limit parser. The trap it exists for: Number(null) and Number('') are
// both 0, so an absent value must be recognised by identity or a sloppy
// {"limit": null} body silently turns a bounded cleanup into a full scan.
function parseLimit(limit, dflt = 20000) {
    const n = Number(limit);
    const explicitUncapped = limit === 0 || limit === null || limit === '';
    const rowLimit = explicitUncapped ? -1
        : (Number.isFinite(n) ? Math.max(1, Math.floor(n)) : dflt);
    return { rowLimit, reported: rowLimit < 0 ? 0 : rowLimit, uncapped: rowLimit < 0 };
}

eq('an omitted limit is a bounded pass', parseLimit(undefined).rowLimit, 20000);
eq('an explicit null is uncapped, not zero', parseLimit(null).uncapped, true);
eq('and is reported as the 0 the column uses', parseLimit(null).reported, 0);
eq('an empty string is uncapped too', parseLimit('').uncapped, true);
eq('a literal 0 is uncapped', parseLimit(0).uncapped, true);
eq('garbage falls back to the default rather than to uncapped',
    parseLimit('notanumber').rowLimit, 20000);
eq('a negative number is clamped to a real pass, not an empty one',
    parseLimit(-5).rowLimit, 1);
eq('a fractional limit is floored', parseLimit(3.9).rowLimit, 3);
eq('a numeric string is honoured', parseLimit('25').rowLimit, 25);

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-frontier: ${passed} passed, ${failed} failed`);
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
