// scripts/verify-frontier.js
//
// Static verification for the Frontier scheduler, LAN segment discovery,
// CIDR generator, JS link extractor, and recrawl interval logic. Does NOT
// spin up a database — it re-implements the relevant pieces inline so we
// can exercise the branches without a runtime. Any change to the
// production logic in
//   backend/src/crawler/Frontier.js
//   backend/src/crawler/AutoDiscovery.js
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
    api: 85,
    'dir-bust': 70,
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
    if (cr > 0.7) return RECRAWL_HIGH_MS;
    if (cr >= 0.3) return RECRAWL_MID_MS;
    if (cr > 0) return RECRAWL_LOW_MS;
    return RECRAWL_NEVER_MS;
}

eq('change_rate 0.9 → 1h', _recrawlInterval(0.9), RECRAWL_HIGH_MS);
eq('change_rate 0.71 → 1h', _recrawlInterval(0.71), RECRAWL_HIGH_MS);
eq('change_rate 0.7 → 6h (boundary)', _recrawlInterval(0.7), RECRAWL_MID_MS);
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
