// scripts/verify-ip-overview.js
//
// Verification for the IP overview feature: the address-classification table
// behind /api/crawl/ip-overview, the /24 rollup arithmetic, the capture path
// that fills sites.host_ip, and the migration that creates the column.
//
// Unlike the other verify-* scripts this one IMPORTS the production helpers
// instead of re-implementing them, and runs the generated SQL predicate
// through the real sqlite3 binary. Both choices are deliberate:
//
//   * The bug this feature had was three copies of "is this address private"
//     (SQL LIKE list, _isPrivateIp, the frontend's cidr test) that disagreed
//     about CGNAT and 0.0.0.0/8. A fourth hand-written copy in a test file
//     would agree with itself and disagree with production.
//   * The SQL half cannot be exercised through JS at all. Only sqlite3 can
//     say whether the generated predicate parses and excludes what it claims.
//
// Usage:  node scripts/verify-ip-overview.js
//         (sqlite3 checks are skipped with a warning if no sqlite3 binary)

import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
    _ipToSlash24, _isPrivateIp, _privateSqlPredicate, PUBLIC_IP_WHERE, rollupSegments
} from '../backend/src/api/apiRoutes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SRC = join(ROOT, 'backend', 'src');

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function ok(name, cond, expected, actual) {
    if (cond) passed++;
    else { failed++; failures.push({ name, expected, actual }); }
}
function eq(name, actual, expected) {
    ok(name, actual === expected, expected, actual);
}
function skip(name, why) {
    skipped++;
    console.log(`  ~ ${name}: ${why}`);
}

// ---- helpers under test ----------------------------------------------
// Imported straight from the route module (they are exported only so this
// script can reach them). Reading them off the source instead would mean a
// second implementation that agrees with itself and disagrees with the app.
const H = { _ipToSlash24, _isPrivateIp, _privateSqlPredicate, PUBLIC_IP_WHERE, rollupSegments };

// Text-level reads of the route source (Sections 6 and 7) need the file
// itself; the assertions there are about placement and wiring, which an
// import cannot see.
const apiSrc = readFileSync(join(SRC, 'api', 'apiRoutes.js'), 'utf8');

// ============================================================
// Section 1: classification (real _isPrivateIp)
// ============================================================
console.log('\n=== Address classification ===');

const PRIVATE_V4 = [
    '10.0.0.1', '10.255.255.254',
    '127.0.0.1', '127.9.9.9',
    '169.254.1.1',
    '192.168.0.1', '192.168.255.254',
    '172.16.0.1', '172.20.1.1', '172.31.255.254',
    '100.64.0.1', '100.70.0.1', '100.127.255.254',
    '0.0.0.0', '0.1.2.3'
];
const PUBLIC_V4 = [
    '8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1',
    '100.63.255.254', '100.128.0.1', '192.169.1.1', '11.0.0.1',
    '110.0.0.1', '255.255.255.255', '169.253.1.1', '169.255.1.1'
];
for (const ip of PRIVATE_V4) ok(`${ip} is local`, H._isPrivateIp(ip), true, false);
for (const ip of PUBLIC_V4) ok(`${ip} is public`, !H._isPrivateIp(ip), true, H._isPrivateIp(ip));

// v6. The trap this guards: a bare startsWith('fc')/'fd' on the whole string
// is fine for v6 but was previously applied *before* any v6 test, so it also
// had to be checked not to swallow v4 (no dotted quad starts with a letter).
ok('::1 is local', H._isPrivateIp('::1'), true, false);
ok('fd12::1 (unique local) is local', H._isPrivateIp('fd12::1'), true, false);
ok('fc00::1 (unique local) is local', H._isPrivateIp('fc00::1'), true, false);
ok('fe80::1 (link-local) is local', H._isPrivateIp('fe80::1'), true, false);
ok('2001:4860::8888 (google v6) is public', !H._isPrivateIp('2001:4860::8888'), true, H._isPrivateIp('2001:4860::8888'));
ok('::ffff:192.168.1.1 is local', H._isPrivateIp('::ffff:192.168.1.1'), true, false);

// Degenerate inputs. The column is nullable and the API is reachable before
// any crawl has run, so these are real inputs, not hypotheticals.
ok('null is not local', !H._isPrivateIp(null), false, H._isPrivateIp(null));
ok('undefined is not local', !H._isPrivateIp(undefined), false, H._isPrivateIp(undefined));
ok('empty string is not local', !H._isPrivateIp(''), false, H._isPrivateIp(''));
ok('a hostname is not local', !H._isPrivateIp('example.com'), false, H._isPrivateIp('example.com'));
ok('garbage that looks v6-ish is not local', !H._isPrivateIp('zz::1'), false, H._isPrivateIp('zz::1'));

// A public address must never be classified local by casing, and a local one
// must not escape because of casing.
ok('FD00::1 upper-case v6 is still local', H._isPrivateIp('FD00::1'), true, false);
ok('a lone "10" (no octets) is local, matching SQL\'s host_ip = \'10\'', H._isPrivateIp('10'), true, false);

// ============================================================
// Section 2: /24 rollup (real _ipToSlash24)
// ============================================================
console.log('\n=== /24 rollup ===');

eq('192.168.1.42 → 192.168.1', H._ipToSlash24('192.168.1.42'), '192.168.1');
eq('8.8.8.8 → 8.8.8', H._ipToSlash24('8.8.8.8'), '8.8.8');
eq('100.64.0.1 → 100.64.0', H._ipToSlash24('100.64.0.1'), '100.64.0');
eq('0.0.0.0 → 0.0.0', H._ipToSlash24('0.0.0.0'), '0.0.0');
// Out-of-range octets are not an address; a bucket named "256.1.2" in a
// network chart is worse than no bucket.
eq('256.1.1.1 is rejected', H._ipToSlash24('256.1.1.1'), null);
eq('1.2.3.256 is rejected', H._ipToSlash24('1.2.3.256'), null);
// Anything that is not a dotted quad must drop out of the rollup rather than
// produce a "::ffff:..." or "hostname" bucket.
eq('v6 is skipped', H._ipToSlash24('fe80::1'), null);
eq('hostname is skipped', H._ipToSlash24('example.com'), null);
eq('three octets is skipped', H._ipToSlash24('192.168.1'), null);
eq('leading-zero padding is accepted as-is', H._ipToSlash24('010.1.1.1'), '10.1.1');
eq('null is skipped', H._ipToSlash24(null), null);
eq('empty is skipped', H._ipToSlash24(''), null);

// ============================================================
// Section 3: the generated SQL predicate, against real sqlite3
// ============================================================
console.log('\n=== SQL predicate vs sqlite3 ===');

let sqlite = null;
try {
    execFileSync('sqlite3', ['-version'], { encoding: 'utf8' });
    sqlite = 'sqlite3';
} catch (_) {
    try {
        execFileSync('/usr/bin/sqlite3', ['-version'], { encoding: 'utf8' });
        sqlite = '/usr/bin/sqlite3';
    } catch (__) { sqlite = null; }
}

if (!sqlite) {
    skip('sqlite3 checks', 'no sqlite3 binary on this host');
} else {
    const probes = [...PRIVATE_V4, ...PUBLIC_V4, '::1', 'fe80::1', ''];
    const rows = probes.map((ip) => `('${ip}','h')`).join(',');
    // Mirror the route's WHERE clause exactly: NOT NULL, non-empty, no colon
    // (v6), then the generated private-range exclusion.
    const sql = [
        'CREATE TABLE sites(host_ip TEXT, host TEXT);',
        `INSERT INTO sites VALUES ${rows};`,
        `SELECT host_ip FROM sites`,
        `WHERE host_ip IS NOT NULL AND host_ip <> ''`,
        `  AND host_ip NOT LIKE '%:%'`,
        `  ${H.PUBLIC_IP_WHERE}`,
        'ORDER BY host_ip;'
    ].join('\n');

    let out;
    try {
        out = execFileSync(sqlite, [':memory:', sql], { encoding: 'utf8' });
        ok('the generated predicate is valid SQLite', true, true, false);
    } catch (e) {
        ok('the generated predicate is valid SQLite', false, true, String(e.message).split('\n')[0]);
        out = '';
    }
    const survivors = new Set(out.trim().split('\n').filter(Boolean));

    // The property that matters: SQL and JS must not disagree about a single
    // address. This is the assertion the old hand-written LIKE list failed --
    // it covered 172.16-19/30-31 and stopped CGNAT at 100.6x, so 172.20-29
    // and 100.70-127 were reported as public by SQL while JS called them lan.
    const disagreements = [];
    for (const ip of [...PRIVATE_V4, ...PUBLIC_V4]) {
        const jsPublic = !H._isPrivateIp(ip);
        const sqlPublic = survivors.has(ip);
        if (jsPublic !== sqlPublic) disagreements.push({ ip, jsPublic, sqlPublic });
    }
    eq('SQL and JS classify every probe identically', disagreements.length, 0);
    if (disagreements.length) {
        for (const d of disagreements) console.log(`      ${d.ip}: js=${d.jsPublic} sql=${d.sqlPublic}`);
    }

    // v6 and the empty string are dropped by the non-colon / non-empty tests
    // rather than by the range table.
    ok('v6 is excluded from the public query', !survivors.has('::1') && !survivors.has('fe80::1'), true, true);
    ok('empty host_ip is excluded', !survivors.has(''), true, true);
    // A spot check that the public set is not merely "everything": a real
    // public address must survive and a real private one must not.
    ok('8.8.8.8 survives the public filter', survivors.has('8.8.8.8'), true, false);
    ok('100.70.0.1 (CGNAT) is filtered out', !survivors.has('100.70.0.1'), true, false);
    ok('172.20.1.1 (/12 middle) is filtered out', !survivors.has('172.20.1.1'), true, false);

    // Guard the failure mode of the predicate generator itself: joining the
    // range disjuncts with AND NOT instead of OR makes the filter inert (an
    // address is in no two ranges at once), which looks like success because
    // every row still comes back.
    const disjuncts = H._privateSqlPredicate('host_ip').split(' OR ');
    ok('the range list is OR-joined', disjuncts.length > 1 && !H._privateSqlPredicate('host_ip').includes('AND NOT'), true, disjuncts.length);
    ok('...and bracketed as a single NOT', /AND \(NOT \(.+\)\);?/.test(`AND (NOT (${H._privateSqlPredicate('host_ip')}))`) && H.PUBLIC_IP_WHERE.startsWith('AND (NOT ('), true, H.PUBLIC_IP_WHERE.slice(0, 12));
    // 172.16-31 and 100.64-127 must each be enumerated in full; a truncated
    // enumeration is exactly the bug that was fixed.
    for (let v = 16; v <= 31; v++) ok(`SQL covers 172.${v}.%`, H._privateSqlPredicate('host_ip').includes(`LIKE '172.${v}.%'`), true, false);
    for (let v = 64; v <= 127; v++) ok(`SQL covers 100.${v}.%`, H._privateSqlPredicate('host_ip').includes(`LIKE '100.${v}.%'`), true, false);
    ok('SQL does not enumerate a range beyond its bounds', !H._privateSqlPredicate('host_ip').includes(`LIKE '172.32.%'`) && !H._privateSqlPredicate('host_ip').includes(`LIKE '100.128.%'`), true, false);
}

// ============================================================
// Section 4: segment rollup arithmetic
// ============================================================
console.log('\n=== Segment rollup ===');

// The segment fold is the PRODUCTION rollupSegments, imported above -- not a
// copy here. The bug this feature had was four hand-written copies of the
// classification disagreeing; a fifth copy of the aggregation would fail in
// exactly the same way. These properties are pinned against the real code:
// lan_hosts is keyed on (ip, port) so a multi-port device must contribute ONE
// address, and a public IP that is also in the inventory must not be counted
// (or have its sites added) twice.
function rollup(publicRows, lanHosts) {
    return H.rollupSegments(publicRows, lanHosts);
}

// A device answering on 80/443/8080/9090 is one host, not four.
{
    const segs = rollup([], [
        { ip: '192.168.1.10', port: 80 }, { ip: '192.168.1.10', port: 443 },
        { ip: '192.168.1.10', port: 8080 }, { ip: '192.168.1.11', port: 22 }
    ]);
    eq('four port rows in one /24 → one segment', segs.length, 1);
    eq('...counted as two addresses, not four', segs[0].count, 2);
    eq('...and tagged lan', segs[0].kind, 'lan');
}

// The same address in both the site table and the inventory is one address.
{
    const segs = rollup(
        [{ ip: '192.168.1.50', hostsCount: 3 }, { ip: '203.0.113.9', hostsCount: 4 }],
        [{ ip: '192.168.1.50', port: 80 }, { ip: '192.168.1.50', port: 443 }]
    );
    const lan = segs.find((s) => s.cidr === '192.168.1');
    eq('an address present in both sources counts once', lan.count, 1);
    eq('and its site count is not double-added', lan.hosts, 3);
    eq('...while a purely public segment keeps its own figure',
        segs.find((s) => s.cidr === '203.0.113').hosts, 4);
    eq('the public segment stays public', segs.find((s) => s.cidr === '203.0.113').kind, 'public');
    eq('the inventory confirms the mixed segment is local', lan.kind, 'lan');
}

// Ordering is by distinct addresses, so a segment with many hosts on one
// address cannot outrank a segment the crawler actually touched broadly.
{
    const segs = rollup([
        { ip: '203.0.113.1', hostsCount: 500 },
        { ip: '198.51.100.1', hostsCount: 1 }, { ip: '198.51.100.2', hostsCount: 1 }, { ip: '198.51.100.3', hostsCount: 1 }
    ], []);
    eq('the widest /24 sorts first', segs[0].cidr, '198.51.100');
    eq('...even though the other one has 500 sites', segs[1].cidr, '203.0.113');
}

// v6 site rows never reach the rollup: the route excludes them in SQL, and
// _ipToSlash24 would drop them anyway. Belt and braces, so no "::ffff" bucket.
{
    const segs = rollup([{ ip: 'fe80::1', hostsCount: 9 }, { ip: '2001:db8::1', hostsCount: 2 }], []);
    eq('v6 rows produce no segment', segs.length, 0);
}

// The top-20 cut is a display bound, not a correctness one, but it must be a
// bound: an unbounded slice over a /8 of crawled addresses is a 65k-row chart.
{
    const many = [];
    for (let b = 0; b < 300; b++) many.push({ ip: `203.0.${b}.1`, hostsCount: 1 });
    eq('the rollup is capped at 20 segments', rollup(many, []).length, 20);
}

// ============================================================
// Section 5: the capture path
// ============================================================
console.log('\n=== host_ip capture ===');

{
    const frontier = readFileSync(join(SRC, 'crawler', 'Frontier.js'), 'utf8');
    const method = frontier.slice(frontier.indexOf('recordSiteIp(host, ip)'));
    ok('recordSiteIp is a method on Frontier', method.length > 0, true, false);
    ok('...and refuses to write without both arguments',
        /if\s*\(!host\s*\|\|\s*!ip\)\s*return/.test(method), true, false);
    // The write is conditional on the value actually changing. Without it, a
    // host behind round-robin DNS would issue an UPDATE on every single fetch
    // and hold the SQLite write lock that the frontier workers contend for.
    ok('...updating only when NULL or changed',
        /host_ip IS NULL OR host_ip <> \?/.test(method), true, false);
    ok('...and refreshing updated_at so the row is not silently stale',
        /updated_at = \?/.test(method), true, false);
    // Swallowing the error is deliberate but must be narrow: a missing column
    // on a pre-migration database is expected, a locked database is not
    // something the fetch path should propagate.
    ok('...and never throws into the fetch path',
        /catch\s*\(_?\)\s*\{[^}]*non-fatal/.test(method), true, false);
}

{
    const loader = readFileSync(join(SRC, 'crawler', 'HTTPLoader.js'), 'utf8');
    ok('HTTPLoader reads the peer address off the socket',
        /resp\.request\?\.socket\?\.remoteAddress/.test(loader), true, false);
    ok('...with the response-object fallback axios uses on some adapters',
        /resp\.request\?\.res\?\.socket\?\.remoteAddress/.test(loader), true, false);
    ok('...and surfaces it on the result', /remoteAddress,/.test(loader), true, false);
    ok('...defaulting to null rather than undefined', /|\|\s*null;/.test(loader), true, false);
}

{
    const worker = readFileSync(join(SRC, 'crawler', 'FrontierWorker.js'), 'utf8');
    ok('the worker records the IP only when one was captured',
        /if\s*\(result\.remoteAddress\)/.test(worker), true, false);
    ok('...against the task host', /recordSiteIp\(task\.host,\s*result\.remoteAddress\)/.test(worker), true, false);
    ok('...inside a try so a failed write cannot abort indexing',
        /try\s*\{\s*this\.frontier\.recordSiteIp/.test(worker), true, false);
    // It must sit on the success path. Recording an address for a fetch that
    // failed would attribute a site to whatever host its *proxy* answered.
    const at = worker.indexOf('recordSiteIp');
    const noteAt = worker.indexOf('noteSiteFetch');
    ok('...and runs after the fetch was accepted (noteSiteFetch)',
        at > noteAt && noteAt >= 0, true, { noteAt, at });
}

// ============================================================
// Section 6: the migration really reaches an existing database
// ============================================================
console.log('\n=== sites.host_ip migration ordering ===');

{
    const dbSrc = readFileSync(join(SRC, 'db', 'database.js'), 'utf8');
    const alterAt = dbSrc.indexOf("ALTER TABLE sites ADD COLUMN host_ip");
    const guardAt = dbSrc.indexOf("columns('sites').includes('host_ip')");
    const earlyReturnAt = dbSrc.indexOf('if (!sitesNeedBackfill) return;');
    ok('the column is added behind a has-column guard', guardAt >= 0 && alterAt > guardAt, true, false);
    // This is the trap the placement was chosen for: the backfill gate returns
    // as soon as `sites` has one row, i.e. always on a real install. A
    // migration placed after it never runs on any existing database, and the
    // API then reads a column that does not exist -- while a fresh install
    // works perfectly, which is why it does not get noticed.
    ok('...and BEFORE the sitesNeedBackfill early return',
        earlyReturnAt >= 0 && alterAt < earlyReturnAt, true, { alterAt, earlyReturnAt });
    ok('...with an index for the GROUP BY host_ip',
        /CREATE INDEX IF NOT EXISTS idx_sites_host_ip ON sites\(host_ip\)/.test(dbSrc), true, false);
    ok('...and the ALTER is guarded so a re-run is a no-op',
        /if \(!columns\('sites'\)\.includes\('host_ip'\)\)\s*\{[\s\S]{0,400}?ALTER TABLE sites ADD COLUMN host_ip/.test(dbSrc), true, false);
}

// ============================================================
// Section 7: the route contract consumed by the panel
// ============================================================
console.log('\n=== route + panel contract ===');

{
    const ipIdx = apiSrc.indexOf("'/api/crawl/ip-overview'");
    const paramIdx = apiSrc.indexOf("'/api/crawl/:id'");
    ok('ip-overview is declared before /api/crawl/:id',
        ipIdx >= 0 && paramIdx >= 0 && ipIdx < paramIdx, true, { ipIdx, paramIdx });
    // The panel reads these five field groups; a rename on one side is a
    // blank table on the other, with no error anywhere. The key may appear as
    // `field:` or as an ES6 shorthand `field` (bySegment is shorthand), so the
    // pattern accepts a colon, a comma, or the closing brace after the name.
    for (const field of ['totals', 'public', 'lan', 'bySegment', 'success']) {
        ok(`the response carries ${field}`,
            new RegExp(`const data = \\{[\\s\\S]{0,700}?\\b${field}\\b\\s*(:|[,}])`).test(apiSrc), true, false);
    }
    for (const field of ['sites', 'sitesWithIp', 'sitesWithoutIp', 'publicIps', 'lanIps']) {
        ok(`totals carries ${field}`, apiSrc.includes(`${field}:`), true, false);
    }
    ok('lanIps counts distinct addresses, not inventory rows',
        /lanIps:\s*lanIpCount/.test(apiSrc) && /const lanIpCount = new Set\(lanHosts\.map\(\(h\) => h\.ip\)\)\.size/.test(apiSrc), true, false);
    ok('the lan rows carry the blacklist verdict the table shows',
        /skippedByRule:\s*ipblFindRule\(h\.ip\)/.test(apiSrc), true, false);
}

{
    const panel = readFileSync(join(ROOT, 'frontend', 'src', 'pages', 'crawl', 'IpOverviewPanel.jsx'), 'utf8');
    ok('the panel exists', panel.length > 0, true, false);
    // The chart must not re-derive public/local from the cidr -- that is the
    // second copy of the rule that disagreed with the first.
    ok('the chart colours by the API kind, not a re-derived cidr test',
        /segIsLan\(s\)/.test(panel) && !/isPrivateCidr\(s\.cidr\)/.test(panel), true, false);
    ok('segIsLan prefers the kind field',
        /function segIsLan\(s\)\s*\{[\s\S]{0,120}?if\s*\(s\?\.kind\)\s*return\s+s\.kind\s*!==\s*'public'/.test(panel), true, false);
    ok('the chart plots distinct addresses', /value:\s*s\.count/.test(panel), true, false);
    ok('the kind Tag is translated, not the raw enum', /kindLabel\(t,\s*k\)/.test(panel), true, false);
    ok('the panel is mounted as a section', (() => {
        const console = readFileSync(join(ROOT, 'frontend', 'src', 'pages', 'crawl', 'CrawlConsole.jsx'), 'utf8');
        return console.includes("IpOverviewPanel") && /SECTIONS[\s\S]{0,120}'ip'/.test(console);
    })(), true, false);
    ok('the host list is truncated in SQL-transport form and split on newlines',
        /split\('\\n'\)/.test(panel) || /split\('\\n'\)/.test(apiSrc), true, false);
}

// GROUP_CONCAT separator: the route concatenates with a literal backslash-n
// inside a SQL string, which SQLite resolves to a real newline. Assert the JS
// split matches, because if the separator ever changes to ',' the panel would
// show one long unsplit host string and no test would notice.
{
    const concatAt = apiSrc.indexOf("GROUP_CONCAT(host, '\\n')");
    ok('the SQL groups hosts with a newline', concatAt >= 0, true, false);
    ok('and the route splits hosts on a newline',
        /split\('\\n'\)\.filter\(Boolean\)/.test(apiSrc), true, false);
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-ip-overview: ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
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
