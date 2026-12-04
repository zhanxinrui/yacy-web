// scripts/verify-lan-safety.js
//
// Verifies the compliance guard rail around ACTIVE LAN probing. Four
// properties, all of them policy rather than plumbing:
//
//   1. probing is OFF until a person turns it on, with an acknowledgement,
//      and the shipped default file says `false`;
//   2. the port list has a ceiling, and over the ceiling is a refusal
//      rather than a truncation — a truncated list reports "nothing found"
//      for the ports it never tried;
//   3. no scan may cover more than a /16, and no scan may leave the
//      private address space at all;
//   4. one predicate answers "may this scan run" for both the HTTP handler
//      and the scanner itself, so the periodic tick cannot bypass the gate
//      the button is behind.
//
// Asserted twice where it matters: as STRUCTURAL invariants over the
// production source (the routes and the config write are not reachable from
// a unit call without booting the server), and as BEHAVIOUR against the real
// modules — scanSafety.js is pure, and AutoDiscovery is driven with a stub
// serverSwitch over a throwaway index dir.
//
// Any change to these files must be mirrored here, or the assertions stop
// guarding real behaviour:
//   backend/src/crawler/scanSafety.js
//   backend/src/crawler/AutoDiscovery.js
//   backend/src/api/apiRoutes.js
//   backend/defaults/yacy.conf
//
// Everything below targets 127.0.0.1 or RFC 1918 space. That is not a
// stylistic choice: isPrivateTarget() refuses anything else, so a pass aimed
// at the RFC 5737 TEST-NET blocks would be declined by the very behaviour
// under test — and being declined is the expected outcome for the negative
// cases, never a real probe.
//
// Usage:  node scripts/verify-lan-safety.js

'use strict';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { relaunchUnderBindingRuntime } from './native-binding-support.js';

// Section 8 opens a real database (the scan writes lan_hosts and frontier
// rows), so this process must run on the ABI the shipped binding uses.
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

function has(name, file, needle) {
    ok(name, src(file).includes(needle), 'present', 'missing');
}

function hasnt(name, file, needle) {
    ok(name, !src(file).includes(needle), 'absent', 'present');
}

const SAFETYF = 'backend/src/crawler/scanSafety.js';
const DISCF = 'backend/src/crawler/AutoDiscovery.js';
const APIF = 'backend/src/api/apiRoutes.js';
const CONFF = 'backend/defaults/yacy.conf';

const {
    MAX_SCAN_PORTS, MIN_CIDR_PREFIX, DEFAULT_PER_IP_DELAY_MS,
    AUTH_CONFIG_KEY, DELAY_CONFIG_KEY,
    parsePortSpec, checkCidrSize, isPrivateTarget, isPrivateInt,
    partitionTargets, evaluateScanRequest, safetySummary
} = await import('../backend/src/crawler/scanSafety.js');

// ============================================================
// Section 1: the port ceiling
// ============================================================
section('parsePortSpec — a ceiling that refuses instead of truncating');

eq('the ceiling is a stated number', MAX_SCAN_PORTS, 30);

{
    const r = parsePortSpec('80,443,8080');
    eq('a plain list parses', r.ok, true);
    eq('and comes back sorted', r.ports.join(','), '80,443,8080');
    eq('nothing was rejected', r.rejected.length, 0);
}

{
    const r = parsePortSpec('8080-8083');
    eq('an inclusive range expands on both ends', r.ports.join(','), '8080,8081,8082,8083');
}

{
    const r = parsePortSpec('443,80,443,80,22');
    eq('duplicates collapse', r.ports.join(','), '22,80,443');
}

// The bug the old inline split had: "8080-8090" reached parseInt and quietly
// became port 8080, so an operator who asked for eleven ports got one and no
// indication of it.
{
    const r = parsePortSpec('8080-8090');
    eq('a range is not mistaken for one port', r.ports.length, 11);
}

{
    const r = parsePortSpec('80, ssh, 443');
    eq('a non-numeric token is dropped, not fatal', r.ok, true);
    eq('the real ports still land', r.ports.join(','), '80,443');
    eq('and the drop is reported', r.rejected.length, 1);
    eq('with the token named', r.rejected[0].token, 'ssh');
    eq('and why', r.rejected[0].reason, 'not_a_port');
}

// Deliberately strict regex: /^\d/ would let "80abc" through parseInt's
// partial parsing and quietly become port 80.
{
    const r = parsePortSpec('80abc,0,65536,70000');
    eq('a trailing non-digit is refused', r.rejected.some(x => x.token === '80abc'), true);
    eq('and it is refused as not a port',
        r.rejected.find(x => x.token === '80abc').reason, 'not_a_port');
    eq('port 0 is out of range',
        r.rejected.find(x => x.token === '0').reason, 'out_of_range');
    eq('and 65536 as well',
        r.rejected.find(x => x.token === '65536').reason, 'out_of_range');
    eq('so nothing usable was collected', r.ports.length, 0);
}

{
    const r = parsePortSpec('8080-80');
    eq('an inverted range is refused', r.rejected[0].reason, 'reversed_range');
    // Guessing which way the operator meant it, or letting a silently empty
    // range through as "nothing", are both worse than saying so.
    eq('and nothing is probed from it', r.ports.length, 0);
}

// Over the ceiling is an error, not a cut. Written the obvious way — expand,
// then test the length — "1-65535" allocates 65535 numbers before being
// rejected, which makes the rejected input the expensive one on a path
// reachable from an HTTP handler.
{
    const r = parsePortSpec('1-65535');
    eq('the whole range is refused', r.ok, false);
    ok('and the refusal names the ceiling', String(r.error).includes(String(MAX_SCAN_PORTS)),
        'mentions 30', r.error);
    // The message is part of the contract. "Truncated to 30" and "refused"
    // read the same in a log and mean opposite things to the operator: a
    // truncated list reports "nothing found" for the ports it never tried.
    ok('and says the list was not cut down',
        String(r.error).includes('was not truncated'), 'not truncated', r.error);
    // The check runs DURING expansion, so the aborted walk stops one port
    // past the ceiling. Asserted on the returned partial list because it is
    // the only visible trace of where the loop stopped: written as "expand,
    // then test the length", the rejected input would be the expensive one
    // on a path reachable from an HTTP handler.
    eq('and it aborts one port past the ceiling, not after 65535',
        r.ports.length, MAX_SCAN_PORTS + 1);
}

{
    const exactly = parsePortSpec('1-30');
    eq('exactly at the ceiling is allowed', exactly.ok, true);
    eq('and all of them are kept', exactly.ports.length, MAX_SCAN_PORTS);
    const over = parsePortSpec('1-31');
    eq('one past it is refused', over.ok, false);
    eq('and the code is the refusal', String(over.error).split(':')[0], 'too_many_ports');
}

{
    const r = parsePortSpec(Array.from({ length: 31 }, (_, i) => 20000 + i));
    eq('an array of 31 ports is refused too', r.ok, false);
    eq('and a numeric array is accepted', parsePortSpec([80, 443]).ports.join(','), '80,443');
}

// Empty is a real answer: it is how the UI clears the field, and the scanner
// substitutes its default set for it.
{
    eq('an empty spec is legal', parsePortSpec('').ok, true);
    eq('and yields no ports', parsePortSpec('').ports.length, 0);
    eq('null is legal too', parsePortSpec(null).ports.length, 0);
    eq('and an empty array', parsePortSpec([]).ports.length, 0);
}

{
    const r = parsePortSpec('1-21', { maxPorts: 20 });
    eq('the ceiling can be tightened by a caller', r.ok, false);
    ok('and the message quotes the caller ceiling, not the constant',
        String(r.error).includes('20 is the ceiling'), '20', r.error);
}

// ============================================================
// Section 2: the range size floor
// ============================================================
section('checkCidrSize — nothing larger than a /16 may be probed');

eq('the floor is /16', MIN_CIDR_PREFIX, 16);

{
    const r = checkCidrSize(16);
    eq('a /16 is exactly allowed', r.ok, true);
    eq('and is 65536 addresses', r.addresses, 65536);
}
{
    const r = checkCidrSize(24);
    eq('a /24 is allowed', r.ok, true);
    eq('and is 256 addresses', r.addresses, 256);
}
{
    const r = checkCidrSize(32);
    eq('a single host is allowed', r.ok, true);
    eq('and counts as one address', r.addresses, 1);
}
{
    const r = checkCidrSize(15);
    eq('a /15 is refused', r.ok, false);
    ok('the refusal says what the limit is', String(r.error).includes('/16'),
        'mentions /16', r.error);
    eq('but still reports the size it refused', r.addresses, 131072);
}
// 2**n rather than 1<<n: a /1 is 2^31 and a /0 is 2^32, both past what a left
// shift represents, and this number is shown to a person as "how much of a
// network you were about to touch". Shifts wrap; ** does not.
{
    eq('a /0 reports its true size, not a wrapped one',
        checkCidrSize(0).addresses, 4294967296);
    eq('and a /1 as well', checkCidrSize(1).addresses, 2147483648);
}
{
    eq('a non-integer mask is invalid', checkCidrSize(24.5).ok, false);
    eq('a string mask is invalid', checkCidrSize('24').ok, false);
    eq('33 is invalid', checkCidrSize(33).ok, false);
    eq('and -1 is invalid', checkCidrSize(-1).ok, false);
}

// ============================================================
// Section 3: the address space a probe may touch
// ============================================================
section('isPrivateTarget — RFC1918, loopback and link-local only');

eq('10.0.0.1 is probeable', isPrivateTarget('10.0.0.1'), true);
eq('the far corner of 10/8 too', isPrivateTarget('10.255.255.254'), true);
eq('192.168.0.1 is probeable', isPrivateTarget('192.168.0.1'), true);
eq('172.16.0.1 is the low edge of 172.16/12', isPrivateTarget('172.16.0.1'), true);
eq('172.31.255.255 is the high edge', isPrivateTarget('172.31.255.255'), true);
eq('127.0.0.1 is probeable', isPrivateTarget('127.0.0.1'), true);
eq('169.254.1.1 is probeable', isPrivateTarget('169.254.1.1'), true);

eq('172.15.0.1 is just below the range', isPrivateTarget('172.15.0.1'), false);
eq('172.32.0.1 is just above it', isPrivateTarget('172.32.0.1'), false);
eq('8.8.8.8 is not a LAN address', isPrivateTarget('8.8.8.8'), false);
eq('192.0.2.1 (TEST-NET) is not either', isPrivateTarget('192.0.2.1'), false);
eq('100.64.0.1 is CGNAT, which the local operator does not own',
    isPrivateTarget('100.64.0.1'), false);
eq('0.0.0.0 is refused rather than matched by accident', isPrivateTarget('0.0.0.0'), false);
eq('255.255.255.255 is refused', isPrivateTarget('255.255.255.255'), false);

// The comparison shifts BOTH operands down instead of building a mask:
// writing the range as [10, 8] would compare n >>> 24 against 10 >>> 24 = 0,
// matching 0.0.0.0/8 and never matching 10.0.0.0/8, while looking plausible.
eq('a full 32-bit int is judged as an address', isPrivateInt(0x0A000001), true);
eq('and an out-of-range int is refused', isPrivateInt(-1), false);
eq('a 33-bit int is refused', isPrivateInt(4294967296), false);

// Callers pass `new URL(...).host`, which KEEPS THE PORT.
eq('a port is stripped before judging', isPrivateTarget('192.168.1.5:8080'), true);
eq('a public address with a port is still public', isPrivateTarget('8.8.8.8:53'), false);
// A name cannot be judged without resolution, and resolving it here would
// put a DNS lookup on the path of every probe decision.
eq('a hostname is refused, not guessed', isPrivateTarget('router.local'), false);
eq('garbage is refused', isPrivateTarget('not an address'), false);
eq('an empty value is refused', isPrivateTarget(''), false);

{
    const r = partitionTargets(['192.168.1.1', '8.8.8.8', '10.1.2.3', 'example.com']);
    eq('the private ones are kept', r.allowed.join(','), '192.168.1.1,10.1.2.3');
    eq('the rest are named, not dropped', r.refused.join(','), '8.8.8.8,example.com');
    eq('an empty input partitions to nothing', partitionTargets([]).allowed.length, 0);
    eq('and null does not throw', partitionTargets(null).refused.length, 0);
}

// ============================================================
// Section 4: one predicate answers "may this scan run"
// ============================================================
section('evaluateScanRequest — authorisation first, then size, then ports');

{
    const r = evaluateScanRequest({ authorized: false, cidr: 32, portCount: 1 });
    eq('unauthorised is refused even for one host on one port', r.ok, false);
    eq('and the code is the one the UI maps', r.code, 'scan_not_authorized');
}
{
    const r = evaluateScanRequest({});
    eq('an absent flag reads as unauthorised, never as allowed', r.code, 'scan_not_authorized');
}
{
    const r = evaluateScanRequest({ authorized: true, cidr: 8 });
    eq('an authorised /8 is still refused', r.ok, false);
    eq('as a range problem', r.code, 'range_too_large');
}
{
    const r = evaluateScanRequest({ authorized: true, cidr: 24, portCount: MAX_SCAN_PORTS + 1 });
    eq('an authorised oversized port list is refused', r.ok, false);
    eq('as a port problem', r.code, 'too_many_ports');
}
{
    const r = evaluateScanRequest({ authorized: true, cidr: 24, portCount: MAX_SCAN_PORTS });
    eq('an authorised in-envelope scan passes', r.ok, true);
    eq('and carries no error', r.error, undefined);
}
{
    const r = evaluateScanRequest({ authorized: true });
    eq('a scan with no cidr or port count is judged on authorisation alone', r.ok, true);
}

// The order matters and is asserted: a request that is both unauthorised and
// oversized must read as a refusal to allow, not as a size complaint — the
// fix is in the authorisation card, and the wrong code sends the user to the
// wrong control.
{
    const r = evaluateScanRequest({ authorized: false, cidr: 8, portCount: 999 });
    eq('authorisation is checked first', r.code, 'scan_not_authorized');
}

section('safetySummary — the envelope is visible before it is accepted');

{
    const s = safetySummary();
    eq('it reports the port ceiling', s.maxPorts, MAX_SCAN_PORTS);
    eq('the mask floor', s.minCidrPrefix, MIN_CIDR_PREFIX);
    // 1 << (32 - 16) is exactly 65536, so this is the same /16 the size check
    // enforces rather than a number written out twice.
    eq('the largest probeable range in addresses', s.maxAddresses, 1 << (32 - MIN_CIDR_PREFIX));
    eq('and the rate limit the scan will use', s.defaultPerIpDelayMs, DEFAULT_PER_IP_DELAY_MS);
    eq('the private ranges are listed for the UI', s.privateRanges.join(' '),
        '10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 127.0.0.0/8 169.254.0.0/16');
    // Every advertised range must be one isPrivateTarget actually accepts,
    // or the card would promise reach the gate refuses.
    for (const range of s.privateRanges) {
        const [base] = range.split('/');
        ok(`${range} is advertised and probeable`, isPrivateTarget(base), true, false);
    }
    ok('CGNAT is not advertised', !s.privateRanges.includes('100.64.0.0/10'), true, false);
}

// ============================================================
// Section 5: structural invariants on the enforcement points
// ============================================================
section('structure — the gate is in front of every path that can probe');

has('the authorisation key is a named constant', SAFETYF,
    `export const AUTH_CONFIG_KEY = 'autodiscovery.lanProbe.safety.allowed';`);
has('the rate-limit key as well', SAFETYF,
    `export const DELAY_CONFIG_KEY = 'autodiscovery.lanProbe.safety.perIpDelayMs';`);
// Read with an explicit 'false' default rather than a bare getBoolean: a
// missing key has to mean off, and a reader must see that on the line.
has('the scanner reads it defaulting to off', DISCF,
    "cfg.getConfig(AUTH_CONFIG_KEY, 'false')");
has('and the predicate defaults to false', DISCF,
    'cfgBool(AUTH_CONFIG_KEY, false)');

// The one-implementation rule. If the route had its own copy of the
// decision, the scheduled tick could drift away from it.
has('the scan path calls the shared predicate', DISCF,
    'const verdict = evaluateScanRequest({ authorized: cfgBool(AUTH_CONFIG_KEY, false) });');
has('and imports it', DISCF, 'evaluateScanRequest,');

// A refusal has to answer 403 before anything is launched, because
// startLanScan() claims its task slot and reports `started: true` before the
// first await — a gate only inside scanLanOnly would tell the client the scan
// began and then have it poll a pass that refused to run.
{
    const api = src(APIF);
    has('the manual scan route checks authorisation', APIF, 'if (!isLanScanAuthorized()) {');
    const at = api.indexOf('if (!isLanScanAuthorized()) {');
    const launchAt = api.indexOf('const launch = startLanScan(', at);
    ok('and refuses before launching', at >= 0 && launchAt > at,
        'check < launch', `check=${at} launch=${launchAt}`);
    ok('answering 403', api.slice(at, at + 700).includes("res.status(403).json({"),
        '403', 'no 403 near the check');
    has('and naming the code the UI maps', APIF, "error: 'scan_not_authorized'");
    // The per-segment scan route is a second way to start a probe, and a
    // guard that covers one of two entry points is a guard that gets
    // bypassed by the other.
    const segAt = api.indexOf("app.post('/api/lan/segments/:id/scan'");
    ok('the segment scan route checks it too',
        segAt >= 0 && api.slice(segAt, segAt + 1500).includes("'scan_not_authorized'"),
        '403 on the segment route', 'no refusal found');
}

section('structure — authorisation cannot be granted by accident');

{
    const api = src(APIF);
    const at = api.indexOf("app.post('/api/lan/safety/authorize'");
    ok('the grant route exists', at >= 0, 'found', 'missing');
    const body = api.slice(at, at + 900);
    // Not decorative: the UI puts the acknowledgement behind a checkbox and
    // sends the flag, so a stray POST (a CSRF hit, a replayed request) cannot
    // authorise a scan by itself.
    ok('it demands an explicit confirm flag',
        body.includes('if (req.body?.confirm !== true) {'), 'confirm !== true', 'absent');
    ok('and answers 400 without it', body.includes("error: 'confirm_required'"),
        'confirm_required', 'absent');
    has('revocation is a DELETE, not a confirm-gated POST', APIF,
        "app.delete('/api/lan/safety/authorize'");
    // The failure mode a confirm guards is being unable to turn it off, so
    // the off path must stay one call long.
    const delAt = api.indexOf("app.delete('/api/lan/safety/authorize'");
    ok('and the revoke path has no confirm check',
        delAt >= 0 && !api.slice(delAt, delAt + 500).includes('confirm'),
        'no confirm on revoke', 'confirm present');
    ok('both are state changes, so both are logged',
        api.includes("eventLog('lan.scan.refused'") && body.includes('setLanScanAuthorized(true'),
        'logged', 'not logged');
}

section('structure — the ports field is validated on write');

{
    const api = src(APIF);
    const at = api.indexOf("if (typeof lanProbeAdvanced.ports === 'string') {");
    ok('the config route takes the ports field', at >= 0, 'found', 'missing');
    // Wide enough to cover the whole branch: the comment on why the field is
    // validated on write is longer than the code, and a narrow window cut off
    // the setConfig() the ordering assertion is about.
    const body = api.slice(at, at + 2600);
    const parseAt = body.indexOf('const parsed = parsePortSpec(lanProbeAdvanced.ports);');
    const storeAt = body.indexOf("sb.setConfig('autodiscovery.lanProbe.ports'");
    // Validated before it is stored, not on read. The old path wrote whatever
    // string arrived straight into yacy.conf, so an over-ceiling list was
    // only ever noticed by the scanner, after the operator had moved on.
    ok('it parses before it stores', parseAt >= 0 && storeAt > parseAt,
        'parse < store', `parse=${parseAt} store=${storeAt}`);
    ok('and a refusal answers 400', body.includes('return res.status(400).json({'),
        '400', 'no refusal');
    ok('the stored value is the expanded list, not the typed text',
        body.includes('parsed.ports.join('), 'expanded', 'raw');
    ok('rejected tokens are reported back to the caller',
        body.includes('warnings.push('), 'warnings', 'silently dropped');
}

{
    // The read side has to hold the same line: yacy.conf is editable by hand,
    // and a file written before this existed may still say "1-65535".
    has('the scanner parses its port config', DISCF,
        'const parsed = parsePortSpec(raw);');
    has('and refuses the whole pass when it is over', DISCF,
        "return { skipped: true, reason: 'too_many_ports', error: parsed.error };");
    // Neither the default substitution nor the https 443 append may walk past
    // the ceiling on the way in.
    has('and re-checks after appending 443', DISCF,
        'if (ports.length > MAX_SCAN_PORTS) {');
    has('the default set is substituted before 443 is appended', DISCF,
        'if (!ports.length) ports = DEFAULT_COMMON_PORTS.slice();');
}

section('structure — rate limiting and audit are not optional');

has('a per-address pause is read from config', DISCF, 'const perIpDelayMs = (() => {');
has('and actually awaited between addresses', DISCF, 'await new Promise(r => setTimeout(r, perIpDelayMs));');
has('the mask floor is enforced per segment', DISCF, 'const size = checkCidrSize(seg.cidr);');
has('and the privacy gate per segment', DISCF, '} else if (!isPrivateTarget(net.networkIp)) {');
// The audit record has to name who asked, or it cannot answer the only
// question an audit exists for.
has('the scan records operator, envelope and authorisation', DISCF,
    '{ operator, segments, ports, portCount: ports.length, addresses: totalRequested, perIpDelayMs, authorized: true }');
has('a refused attempt is recorded too', APIF, "eventLog('lan.scan.refused'");
has('and an authorisation change is recorded', DISCF,
    "allowed ? 'lan.safety.authorized' : 'lan.safety.revoked'");

section('structure — the shipped default is off');

{
    const conf = src(CONFF);
    const line = conf.split('\n').find((l) => l.startsWith(AUTH_CONFIG_KEY));
    ok('the key is present in the default file', !!line, 'a line', 'absent');
    ok('and it says false', /\s*=\s*false\s*$/.test(line), 'false', line);
    const delay = conf.split('\n').find((l) => l.startsWith(DELAY_CONFIG_KEY));
    ok('the rate limit ships at a nonzero value', Number(delay.split('=')[1]) > 0,
        '> 0', delay);
    // A default of `true` would be the whole guard rail deleted, and it is
    // easy to introduce by "helpfully" enabling a feature during a refactor.
    hasnt('nothing in the default file turns probing on', CONFF,
        `${AUTH_CONFIG_KEY} = true`);
}

// ============================================================
// Section 6: behaviour — the gate on a real AutoDiscovery
// ============================================================
section('AutoDiscovery — off by default, on only when authorised');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yacy-lan-safety-'));

// A real map rather than `(_k, d) => d`, because the point of this section is
// that the answer changes when the operator clicks: a stub that only ever
// returns defaults cannot express "authorised a moment ago".
const CONFIG = {};
const { setServerSwitch } = await import('../backend/src/core/serverSwitch.js');
setServerSwitch({
    indexDir: tmpDir,
    getConfig: (k, d) => (k in CONFIG ? CONFIG[k] : d),
    getBoolean: (k, d) => (k in CONFIG ? CONFIG[k] === 'true' : d),
    getInt: (_k, d) => d,
    getLong: (_k, d) => d,
    getFloat: (_k, d) => d,
    setConfig: (k, v) => { CONFIG[k] = String(v); },
    removeConfig: (k) => { delete CONFIG[k]; },
    on: () => {}
});
// scanLanOnly() writes hosts into the frontier, so the schema has to exist.
await import('../backend/src/db/database.js').then(m => m.getDB());

const {
    isLanScanAuthorized, setLanScanAuthorized, getLanSafetyState, scanLanOnly
} = await import('../backend/src/crawler/AutoDiscovery.js');

// The state of a fresh install: no key in yacy.conf at all.
eq('with no config key, probing is not authorised', isLanScanAuthorized(), false);
eq('and the safety state reports it as off', getLanSafetyState().authorized, false);
eq('the state names the key it read', getLanSafetyState().configKey, AUTH_CONFIG_KEY);
eq('and falls back to the documented rate limit',
    getLanSafetyState().perIpDelayMs, DEFAULT_PER_IP_DELAY_MS);

// The refusal has to come from the scan itself, not only from the route: the
// periodic tick reaches scanLanOnly() without ever passing through HTTP.
{
    const r = await scanLanOnly({ segments: [{ prefix: '127.0.0.1', cidr: 32 }], ports: [1] });
    eq('an unauthorised pass is skipped', r.skipped, true);
    eq('with the shared predicate code', r.reason, 'scan_not_authorized');
    ok('and an explanation a person can act on', String(r.error).includes('acknowledgement'),
        'mentions the acknowledgement', r.error);
}

// The hand-edited config file is a supported way to write this key, so the
// gate reads the value rather than a flag, and anything but 'true' stays off.
{
    CONFIG[AUTH_CONFIG_KEY] = 'yes';
    eq('a value that is not literally true does not authorise', isLanScanAuthorized(), false);
    CONFIG[AUTH_CONFIG_KEY] = 'TRUE';
    eq('and capital TRUE does not either', isLanScanAuthorized(), false);
    delete CONFIG[AUTH_CONFIG_KEY];
}

{
    const r = setLanScanAuthorized(true, 'verify');
    eq('the grant reports ok', r.ok, true);
    eq('and writes the config key', CONFIG[AUTH_CONFIG_KEY], 'true');
    eq('which the predicate now reads', isLanScanAuthorized(), true);
    eq('and the UI state agrees', getLanSafetyState().authorized, true);

    // Authorised, but still inside the envelope. These three are the
    // negative cases with the gate up: each must be refused for its own
    // reason, so the message sends the operator to the right control.
    const big = await scanLanOnly({ segments: [{ prefix: '10', cidr: 8 }], ports: [1] });
    eq('a /8 is refused even once authorised', big.skipped, true);
    ok('and says the size limit', String(big.error || big.violations?.[0] || '').includes('16'),
        'mentions /16', JSON.stringify(big));

    const publicTarget = await scanLanOnly({
        segments: [{ prefix: '100.64.1', cidr: 24 }], ports: [1]
    });
    eq('a CGNAT /24 is refused', publicTarget.skipped, true);

    const manyPorts = await scanLanOnly({
        segments: [{ prefix: '127.0.0.1', cidr: 32 }],
        ports: Array.from({ length: MAX_SCAN_PORTS + 1 }, (_, i) => 30000 + i)
    });
    eq('31 ports is refused', manyPorts.skipped, true);
    eq('and says it is the port count', manyPorts.reason, 'too_many_ports');

    // None of the refusals may strand the flag: every one of them returned
    // before the progress object was replaced, so the next real pass runs.
    eq('the host is still probeable after three refusals', isLanScanAuthorized(), true);
    const quiet = await scanLanOnly({
        segments: [{ prefix: '127.0.0.1', cidr: 32 }],
        ports: [1], https: false, vhostFuzzing: false,
        directoryBusting: false, linkHarvesting: false, autoQueue: false,
        incremental: false, batchTimeoutMs: 30, perIpDelayMs: 0
    });
    eq('and an authorised in-envelope pass is not skipped', quiet.skipped, false);

    const off = setLanScanAuthorized(false, 'verify');
    eq('revocation works and needs no confirm', off.authorized, false);
    eq('the config key goes back to false', CONFIG[AUTH_CONFIG_KEY], 'false');
    eq('and the gate closes again', isLanScanAuthorized(), false);
}

// The port ceiling is enforced against what is stored, not only against what
// was typed: the config field is writable by hand and by the generic
// /api/config/:key route, which knows nothing about LAN scans.
{
    CONFIG[AUTH_CONFIG_KEY] = 'true';
    CONFIG['autodiscovery.lanProbe.ports'] = '1-65535';
    const r = await scanLanOnly({ segments: [{ prefix: '127.0.0.1', cidr: 32 }] });
    eq('a hand-written full-range config is refused', r.skipped, true);
    eq('with the port reason', r.reason, 'too_many_ports');
    // The default set must come back for an empty field rather than the
    // single 443 an https append would leave behind, which would report a
    // clean pass having looked at nothing else.
    CONFIG['autodiscovery.lanProbe.ports'] = '';
    delete CONFIG[AUTH_CONFIG_KEY];
    const unauth = await scanLanOnly({ segments: [{ prefix: '127.0.0.1', cidr: 32 }] });
    // Authorisation outranks the envelope: with both wrong, the operator has
    // to be told to turn the feature on, not asked to narrow a range the
    // feature would not have probed anyway.
    eq('authorisation still outranks the port check', unauth.reason, 'scan_not_authorized');
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-lan-safety: ${passed} passed, ${failed} failed`);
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
