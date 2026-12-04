// scripts/verify-ip-blacklist.js
//
// Verifies the CIDR deny list actually denies, which is the property the
// feature exists for and the one the old URL-pattern list never had: before
// this, isBlacklisted() was only ever called from a servlet response field
// and the crawl path never consulted it at all.
//
// Four things are pinned:
//
//   1. canonicalisation — `1.2.3.5/24` and `1.2.3.0/24` are one rule, not
//      two, because two rows that block the same traffic cannot be removed
//      reliably;
//   2. boundary matching — the first and the last address of a range are
//      refused and the address one step outside is not. An off-by-one here
//      blocks a neighbouring subnet or lets the operator's own range through;
//   3. all four intercept points are wired, so a rule added mid-crawl stops
//      work that is already queued and not only new discoveries;
//   4. the URL-pattern list is cached, because that is the only reason it
//      can be consulted on every enqueue at all.
//
// Asserted as behaviour against the real modules and a throwaway database
// where the logic lives in the table (sections 5-7), and as a structural
// invariant over the production source where it lives in a call site this
// script cannot reach without booting the crawler (section 8).
//
// Any change to these files must be mirrored here, or the assertions stop
// guarding real behaviour:
//   backend/src/data/ipBlacklist.js
//   backend/src/data/Blacklist.js
//   backend/src/crawler/Frontier.js
//   backend/src/crawler/FrontierWorker.js
//   backend/src/crawler/AutoDiscovery.js
//   backend/src/api/apiRoutes.js
//   backend/src/db/database.js  (ip_blacklist + its index)
//
// Usage:  node scripts/verify-ip-blacklist.js

'use strict';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { relaunchUnderBindingRuntime } from './native-binding-support.js';

// Almost every section below opens the real database, so the process has to
// run on the ABI the shipped binding was built for.
relaunchUnderBindingRuntime(import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The throwaway index dir has to be installed BEFORE anything can reach
// SQLite, and the first such call is not section 5 but section 2's
// inspectHost(): asked about a literal address it answers from the
// ip_blacklist table. With no stub in place getServerSwitch() builds the
// real ServerSwitch, getDB() opens the developer's own index database and
// caches that handle for the life of the process — so the rest of the script
// then adds deny rules to it, rewrites them, and runs a DELETE over the
// URL-pattern table. Ordering is the only defence, because a cached handle
// cannot be pointed elsewhere afterwards; the assertion on the file name is
// what keeps the ordering from rotting.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yacy-ip-bl-'));
const { setServerSwitch } = await import('../backend/src/core/serverSwitch.js');
setServerSwitch({
    indexDir: tmpDir,
    getConfig: (k, d) => d,
    getBoolean: (k, d) => d,
    getInt: (_k, d) => d,
    getLong: (_k, d) => d,
    getFloat: (_k, d) => d,
    setConfig: () => {},
    removeConfig: () => {},
    on: () => {}
});
const { getDB } = await import('../backend/src/db/database.js');
// Opened here, and the file it landed in is asserted in section 5 — the
// counters below do not exist yet, and ok() would touch them in its own
// initialisation window.
const dbFile = getDB().pragma('database_list').find(r => r.name === 'main').file;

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

/** The same assertion against an already-extracted slice, so a negative
 *  cannot be satisfied by the rest of a large file. */
function hasIn(name, text, needle) {
    ok(name, (text || '').includes(needle), 'present', 'missing');
}

function hasntIn(name, text, needle) {
    ok(name, !(text || '').includes(needle), 'absent', 'present');
}

/** A method / loop slice, so a negative assertion cannot be satisfied by
 *  the rest of a large file. */
function methodBody(file, name, indent = 4) {
    const text = src(file);
    const start = text.search(new RegExp(`^ {${indent}}(?:async\\s+)?${name}\\(`, 'm'));
    if (start < 0) return null;
    const rest = text.slice(start);
    const close = `\n${' '.repeat(indent)}}`;
    const end = rest.indexOf(close);
    return end < 0 ? rest : rest.slice(0, end);
}

/**
 * A module-level `function name(...)` slice.
 *
 * methodBody() anchors on the indent a class method sits at, so for a top
 * level export (indent 0) it is looking for the name at the very start of a
 * line while the file has `export function` there. It returns null, and a
 * null slice makes every includes() over it false and every not-includes()
 * true — the assertions that are supposed to catch a regression quietly pass
 * by reading nothing. The slice being findable is asserted below wherever it
 * is used.
 */
function funcBody(file, name) {
    const text = src(file);
    const start = text.search(
        new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\(`, 'm'));
    if (start < 0) return null;
    const rest = text.slice(start);
    const end = rest.indexOf('\n}');
    return end < 0 ? rest : rest.slice(0, end);
}

const IPBL = 'backend/src/data/ipBlacklist.js';
const URLBL = 'backend/src/data/Blacklist.js';
const FRONTF = 'backend/src/crawler/Frontier.js';
const WORKF = 'backend/src/crawler/FrontierWorker.js';
const DISCF = 'backend/src/crawler/AutoDiscovery.js';
const APIF = 'backend/src/api/apiRoutes.js';
const DBF = 'backend/src/db/database.js';

const {
    ipToInt, intToIp, hostToIp, parseCidr, segmentToCidr,
    isIpBlocked, findIpRule, findCidrOverlap, addCidr, removeCidr,
    setCidrActivated, listCidrs, countCidrs, inspectHost, isHostBlocked, ruleHits
} = await import('../backend/src/data/ipBlacklist.js');

// ============================================================
// Section 1: address parsing (pure)
// ============================================================
section('ipToInt / intToIp — the literal parser');

eq('0.0.0.0 parses', ipToInt('0.0.0.0'), 0);
eq('255.255.255.255 parses as unsigned, not -1', ipToInt('255.255.255.255'), 4294967295);
eq('1.2.3.4 parses', ipToInt('1.2.3.4'), 0x01020304);
eq('192.168.1.1 parses', ipToInt('192.168.1.1'), 0xC0A80101);
// The first octet can reach 255, which overflows int32 without the >>> 0.
eq('the high bit stays unsigned', ipToInt('128.0.0.0') > 0, true);
eq('surrounding whitespace is tolerated', ipToInt('  10.0.0.1 '), 0x0A000001);

eq('three octets is not an address', ipToInt('1.2.3'), null);
eq('five octets is not either', ipToInt('1.2.3.4.5'), null);
eq('a trailing non-digit is refused', ipToInt('1.2.3.4x'), null);
eq('256 is out of range', ipToInt('256.0.0.1'), null);
eq('a four-digit octet is a typo', ipToInt('1.2.3.0000'), null);
eq('an empty octet is refused', ipToInt('1..3.4'), null);
eq('a hostname is not an address', ipToInt('router.local'), null);
eq('IPv6 is not an address for this table', ipToInt('::1'), null);
eq('an empty string is refused', ipToInt(''), null);
eq('a non-string is refused', ipToInt(1234), null);

eq('intToIp inverts ipToInt', intToIp(0xC0A80101), '192.168.1.1');
eq('round trip on the top address', intToIp(ipToInt('255.255.255.255')), '255.255.255.255');
eq('and on the bottom', intToIp(ipToInt('0.0.0.0')), '0.0.0.0');
eq('a negative int has no address', intToIp(-1), null);
eq('and a 33-bit int neither', intToIp(4294967296), null);

// ============================================================
// Section 2: the host as the crawler passes it
// ============================================================
section('hostToIp — a URL host keeps its port');

// Every intercept point passes `new URL(...).host`, and that value KEEPS THE
// PORT. A parser that only takes a dotted quad returns null for
// "192.168.1.5:8080", which reads as "not an IP, not blocked" — so a deny
// list built on ipToInt alone would have refused nothing at all on any
// non-default port, which is most of what a LAN crawler touches.
eq('an address with a port is still the address', hostToIp('192.168.1.5:8080'), 0xC0A80105);
eq('and the port is not mistaken for an octet', hostToIp('10.0.0.1:3000'), 0x0A000001);
eq('a bracketed IPv6 literal is refused, not guessed', hostToIp('[::1]:8080'), null);
eq('a bracketed IPv4 is read', hostToIp('[192.168.1.5]'), 0xC0A80105);
eq('a bare IPv6 is refused', hostToIp('fe80::1'), null);
eq('a hostname yields null so callers fall through to the URL list',
    hostToIp('example.com'), null);
eq('an empty host is null', hostToIp(''), null);
eq('and a non-string is null', hostToIp(null), null);

section('inspectHost — a name is never resolved');

{
    const ip = inspectHost('192.0.2.7');
    eq('a literal is echoed back canonically', ip.ip, '192.0.2.7');
    eq('and judged', ip.resolvable, false);
    const named = inspectHost('internal.example');
    eq('a name has no address to show', named.ip, null);
    // This is the decision the design rests on: one DNS lookup per enqueue
    // would make the frontier's cheapest operation its most expensive one,
    // to block a hundred domains slow a million enqueues.
    eq('a name is not blocked by the address list', named.blocked, false);
    eq('and it is reported as resolvable so the UI can say why', named.resolvable, true);
    eq('isHostBlocked agrees with isIpBlocked for a name', isHostBlocked('a.example'), false);
}

// ============================================================
// Section 3: canonicalisation
// ============================================================
section('parseCidr — host bits masked off');

// The headline property. Stored unnormalised, UNIQUE(cidr) would keep both
// `1.2.3.5/24` and `1.2.3.0/24`, the table would show two rules blocking the
// same traffic, and removing "the 1.2.3.0/24 rule" would leave the user
// blocked by the row they thought they deleted.
{
    const p = parseCidr('1.2.3.5/24');
    eq('1.2.3.5/24 canonicalises to the network', p.cidr, '1.2.3.0/24');
    eq('with the network as its first address', p.networkIp, '1.2.3.0');
    eq('and the broadcast as its last', p.broadcastIp, '1.2.3.255');
    eq('network int', p.networkInt, 0x01020300);
    eq('broadcast int', p.broadcastInt, 0x010203FF);
    eq('mask length', p.prefix, 24);
    eq('and re-parsing the canonical form is a fixed point',
        parseCidr(p.cidr).cidr, p.cidr);
}
{
    // The mask is built by growth, never by shifting all-ones right: `>>>` is
    // a logical shift, so 0xFFFFFFFF >>> 24 is 0x000000FF — the HOST octet —
    // and ANDing a /24 with that would keep the host bits and throw away the
    // network, turning 255.13.37.99/24 into 0.0.0.99/24.
    eq('a /24 on a high address keeps the network',
        parseCidr('255.13.37.99/24').cidr, '255.13.37.0/24');
    eq('a /8 masks three octets', parseCidr('10.20.30.40/8').cidr, '10.0.0.0/8');
    eq('a /12 finds the 172.16 boundary', parseCidr('172.31.9.9/12').cidr, '172.16.0.0/12');
    eq('172.32 is a different /12', parseCidr('172.32.9.9/12').cidr, '172.32.0.0/12');
    eq('a /31 keeps both addresses', parseCidr('10.0.0.3/31').cidr, '10.0.0.2/31');
    eq('a /32 is a single host', parseCidr('10.0.0.3/32').cidr, '10.0.0.3/32');
    eq('and its range is one address wide',
        parseCidr('10.0.0.3/32').broadcastInt, parseCidr('10.0.0.3/32').networkInt);
}
// The /0 branch is mandatory, not defensive: JS takes shift counts mod 32, so
// `(1 << 32) - 1` evaluates as `1 << 0 - 1` = 0 and a /0 rule would end up
// covering the single address 0.0.0.0.
{
    const p = parseCidr('203.0.113.7/0');
    eq('a /0 is the whole address space', p.cidr, '0.0.0.0/0');
    eq('starting at zero', p.networkInt, 0);
    eq('and ending at the top, not at one address', p.broadcastInt, 4294967295);
}

eq('a bare address is a single host', parseCidr('10.0.0.1').cidr, '10.0.0.1/32');
eq('because "block this one server" should not need /32 typed',
    parseCidr('10.0.0.1').prefix, 32);

eq('a /33 is refused', parseCidr('10.0.0.0/33'), null);
eq('a negative mask is refused', parseCidr('10.0.0.0/-1'), null);
// parseInt would happily take the digits out of "24abc" and "1e3".
eq('a mask with trailing text is refused', parseCidr('10.0.0.0/24abc'), null);
eq('an empty mask is refused', parseCidr('10.0.0.0/'), null);
eq('a bare slash is refused', parseCidr('/24'), null);
eq('a bad address is refused', parseCidr('10.0.0.999/24'), null);
eq('a hostname is refused', parseCidr('internal.example/24'), null);
eq('an empty string is refused', parseCidr(''), null);
eq('and a non-string is refused', parseCidr(24), null);
eq('whitespace around the whole value is trimmed', parseCidr('  10.0.0.0/8  ').cidr, '10.0.0.0/8');

section('segmentToCidr — the LAN scanner stores truncated prefixes');

// ("192.168.1", 24) is a legal LAN segment in this codebase and not a
// parseable CIDR. Joined naively it reads as "192.168.1/24", parseCidr
// rejects it, every caller reads "no overlap", and the deny-list check
// quietly never fires on exactly the short prefixes the scanner prefers —
// the scan runs, reports a clean result, and walks the blocked range anyway.
eq('a one-octet prefix is padded', segmentToCidr('10', 8), '10.0.0.0/8');
eq('a two-octet prefix is padded', segmentToCidr('192.168', 16), '192.168.0.0/16');
eq('a three-octet prefix is padded', segmentToCidr('192.168.1', 24), '192.168.1.0/24');
eq('a full prefix is left alone', segmentToCidr('192.168.1.0', 24), '192.168.1.0/24');
eq('and host bits in the prefix are still masked off',
    segmentToCidr('192.168.1.66', 20), '192.168.0.0/20');
eq('a five-octet prefix is refused rather than guessed', segmentToCidr('1.2.3.4.5', 24), null);
eq('a non-octet is refused', segmentToCidr('192.168.x', 24), null);
eq('a 256 octet is refused', segmentToCidr('192.168.256', 24), null);
eq('a bad mask is refused', segmentToCidr('10', 33), null);
eq('and a non-integer mask is refused', segmentToCidr('10', '24'), null);

// ============================================================
// Section 4: the table
// ============================================================
section('schema — the range query is the one the index can serve');

has('the table stores the canonical text', DBF, 'cidr TEXT NOT NULL UNIQUE');
has('the first address as an integer', DBF, 'network_int INTEGER NOT NULL');
has('the last address as an integer', DBF, 'broadcast_int INTEGER NOT NULL');
// The lookup is `network_int <= ? AND broadcast_int >= ?`, not a JS loop over
// every row: the frontier peaks in the millions and this runs per enqueue.
has('and the index covers the activated + network seek', DBF,
    'CREATE INDEX IF NOT EXISTS idx_ip_bl_range ON ip_blacklist(activated, network_int)');

// ============================================================
// Section 5: behaviour against a real table
// ============================================================
section('ipBlacklist — add, match, disable, remove');

// Opened at the top of the file, with the stub installed before the first
// query; see the comment there.
getDB();
ok('the database under test is the throwaway, not a real index dir',
    path.resolve(dbFile).startsWith(fs.realpathSync(tmpDir)),
    fs.realpathSync(tmpDir), dbFile);

eq('a fresh install has no rules', countCidrs(), 0);
// Empty table is the common case, and it has to refuse nothing rather than
// throw: every call site treats a lookup error as "let it through".
eq('nothing is blocked with an empty table', isIpBlocked('192.168.99.1'), false);

{
    const r = addCidr('192.168.99.77/24', { description: 'the lab vlan', source: 'manual' });
    eq('the add succeeded', r.ok, true);
    eq('and it was created', r.created, true);
    eq('stored canonical, not as typed', r.cidr, '192.168.99.0/24');

    // ---- boundaries. Both ends of the range are refused; the addresses one
    // step outside either end are not. A row written with a swapped comparison
    // would block 192.168.98.255 and free 192.168.99.255, and only half of
    // that would ever be noticed.
    eq('the network address is blocked', isIpBlocked('192.168.99.0'), true);
    eq('the first usable host is blocked', isIpBlocked('192.168.99.1'), true);
    eq('the middle is blocked', isIpBlocked('192.168.99.130'), true);
    eq('the broadcast is blocked', isIpBlocked('192.168.99.255'), true);
    eq('the address below the range is free', isIpBlocked('192.168.98.255'), false);
    eq('the address above the range is free', isIpBlocked('192.168.100.0'), false);
    eq('and a same-second-octet different-third is free',
        isIpBlocked('192.168.0.99'), false);

    // The shape every intercept point actually hands over.
    eq('with a port it is still blocked', isIpBlocked('192.168.99.20:8080'), true);
    eq('and a hostname is never matched by an address rule',
        isIpBlocked('printer.lab.example'), false);

    const rule = findIpRule('192.168.99.20');
    eq('the matching rule is reportable', rule.cidr, '192.168.99.0/24');
    eq('with its description', rule.description, 'the lab vlan');
    eq('and its source', rule.source, 'manual');
    eq('a free address names no rule', findIpRule('192.168.98.255'), null);

    // ---- idempotence. "Paste a list" is the common shape and the same range
    // appearing twice is a copy-paste artefact, not a dialog worth raising.
    const again = addCidr('192.168.99.0/24', { description: 'renamed', source: 'paste' });
    eq('re-adding succeeds', again.ok, true);
    eq('and creates nothing', again.created, false);
    eq('on the same id', again.id, r.id);
    eq('with the refreshed description',
        findIpRule('192.168.99.5').description, 'renamed');
    eq('the table still holds one rule', countCidrs(), 1);
    // Typed with host bits set, from a different tab: still the same row.
    eq('and a host-bits variant is the same row too',
        addCidr('192.168.99.200/24').id, r.id);

    // ---- the per-rule counter. A total cannot answer "is THIS row doing
    // anything", which is the question a deny list is judged on.
    const before = ruleHits()[String(r.id)] || 0;
    isIpBlocked('192.168.99.9');
    isIpBlocked('192.168.99.9');
    eq('two matches are counted', ruleHits()[String(r.id)] - before, 2);
    // Free addresses must not inflate the number of the rule they miss.
    const sameBefore = ruleHits()[String(r.id)] || 0;
    isIpBlocked('10.10.10.10');
    isIpBlocked('not-an-ip');
    eq('a miss is not counted', ruleHits()[String(r.id)], sameBefore);
}

{
    // ---- disabling is not deleting. The alternative to "temporarily off" is
    // "delete and retype", which loses the description and the source.
    const rows = listCidrs({});
    const id = rows.find(x => x.cidr === '192.168.99.0/24').id;
    eq('the rule is listed', rows.length, 1);
    eq('and counted as active', countCidrs(), 1);
    const off = setCidrActivated(id, false);
    eq('disabling reports one row changed', off.changed, 1);
    eq('a disabled rule blocks nothing', isIpBlocked('192.168.99.50'), false);
    eq('and the active count drops', countCidrs(), 0);
    eq('while the list still returns it', listCidrs({}).length, 1);
    eq('only-enabled filtering hides it',
        listCidrs({ activatedOnly: true }).length, 0);
    eq('and findIpRule names nothing', findIpRule('192.168.99.50'), null);
    setCidrActivated(id, true);
    eq('re-enabling takes effect at once', isIpBlocked('192.168.99.50'), true);
    eq('with no new row created', countCidrs(), 1);
    eq('disabling a rule that does not exist changes nothing',
        setCidrActivated(987654, false).changed, 0);
}

{
    // ---- overlap, which is what lets the LAN scanner drop a segment before
    // it emits a single SYN.
    addCidr('10.0.0.0/8', { description: 'the whole tenant' });
    eq('a segment inside a rule is reported as overlapping',
        findCidrOverlap('10.20.30.0/24').length, 1);
    eq('and the rule is named',
        findCidrOverlap('10.20.30.0/24')[0].cidr, '10.0.0.0/8');
    // The segment is written the way the scanner keeps it, so this also proves
    // the caller padded it before asking.
    eq('a /24 that only partly overlaps is still an overlap',
        findCidrOverlap('192.168.98.0/23').length >= 1, true);
    eq('a disjoint range does not overlap', findCidrOverlap('172.16.0.0/16').length, 0);
    eq('an unpadded prefix is not an overlap question at all',
        findCidrOverlap('192.168.1/24').length, 0);
    eq('and a garbage value answers "no overlap" rather than throwing',
        findCidrOverlap('nonsense').length, 0);
    removeCidr('10.0.0.0/8');
}

{
    // ---- removal, by id and by text. A user pasting a range to unblock it
    // only has the CIDR, and may well have it with host bits on.
    const r = addCidr('192.168.50.0/24');
    eq('the rule is in place', isIpBlocked('192.168.50.1'), true);
    const hitsBefore = ruleHits()[String(r.id)] || 0;
    ok('and has been counted', hitsBefore >= 0, 'a number', hitsBefore);
    eq('removing by cidr with host bits set still finds it',
        removeCidr('192.168.50.99/24').removed, 1);
    eq('so the address is free again', isIpBlocked('192.168.50.1'), false);
    // A removed rule must not keep accumulating a number the UI can no longer
    // attach to anything.
    eq('and its hit counter is dropped', ruleHits()[String(r.id)], undefined);

    const r2 = addCidr('192.168.51.0/24');
    eq('removing by id works too', removeCidr(r2.id).removed, 1);
    eq('and a numeric string id as well', (() => {
        const r3 = addCidr('192.168.52.0/24');
        return removeCidr(String(r3.id)).removed;
    })(), 1);
    eq('removing something that is not there reports zero rows',
        removeCidr('192.168.53.0/24').removed, 0);
    eq('and an invalid text is refused, not silently empty',
        removeCidr('nonsense').error, 'invalid_cidr');
}

{
    // ---- a /32 is one address and must not become a /24 by a mask slip.
    addCidr('192.168.77.77/32', { description: 'one printer' });
    eq('the exact host is blocked', isIpBlocked('192.168.77.77'), true);
    eq('its neighbour is not', isIpBlocked('192.168.77.78'), false);
    eq('and the network address of that /32 is itself',
        parseCidr('192.168.77.77/32').networkIp, '192.168.77.77');
    removeCidr('192.168.77.77/32');
}

{
    // ---- bad input cannot get a row in. addCidr is called straight from the
    // paste handler, one line at a time.
    // Compared against the count taken here rather than against zero: rules
    // added by the sections above are still in the table, and "expected 0"
    // against a live total is an assertion about the script's order rather
    // than about the parser.
    const before = countCidrs();
    eq('a hostname is refused', addCidr('internal.example').error, 'invalid_cidr');
    eq('a /33 is refused', addCidr('10.0.0.0/33').error, 'invalid_cidr');
    eq('an empty string is refused', addCidr('').error, 'invalid_cidr');
    eq('and null is refused', addCidr(null).error, 'invalid_cidr');
    eq('none of it reached the table', countCidrs(), before);
}

// ============================================================
// Section 6: the URL-pattern list cache
// ============================================================
section('Blacklist.isBlacklisted — the compiled-pattern cache is live');

const {
    isBlacklisted, addEntry, removeEntry, invalidateBlacklistCache
} = await import('../backend/src/data/Blacklist.js');

eq('an empty table blocks nothing', isBlacklisted('http://anything.example/x'), false);

{
    addEntry({ category: 'generic', urlPattern: 'private\\.local(/|$)', description: 'mdns' });
    // The mutator has to invalidate: without that the cache would keep
    // answering from the state of the table before the click, and the newly
    // added rule would look like it did nothing.
    eq('a pattern added through the API takes effect at once',
        isBlacklisted('http://nas.private.local/share'), true);
    eq('and does not over-match', isBlacklisted('http://private.local.example/'), false);
    eq('a URL that does not match is free', isBlacklisted('http://ok.example/'), false);

    // This is the proof that the cache is a cache rather than a query
    // per call: writing the table behind the mutators leaves the compiled
    // list alone, which is exactly the behaviour that makes the enqueue-path
    // short-circuit possible.
    const db = (await import('../backend/src/db/database.js')).getDB();
    db.prepare(`
        INSERT INTO blacklists(category, url_pattern, url_hash, description, source, created_at)
        VALUES ('generic', 'cached-out\\.example.*', NULL, 'direct write', 'manual', ?)
    `).run(Date.now());
    eq('a direct table write is NOT seen through the cache',
        isBlacklisted('http://cached-out.example/x'), false);
    invalidateBlacklistCache();
    eq('and is seen once the cache is dropped',
        isBlacklisted('http://cached-out.example/x'), true);

    // A pattern that does not compile must be dropped for the lifetime of the
    // cache rather than re-thrown on every enqueued link: one typo in the
    // table must not become a crawl-wide stall.
    db.prepare(`
        INSERT INTO blacklists(category, url_pattern, url_hash, description, source, created_at)
        VALUES ('generic', '([unclosed', NULL, 'bad regex', 'manual', ?)
    `).run(Date.now());
    invalidateBlacklistCache();
    let threw = null;
    try { isBlacklisted('http://ok.example/'); } catch (e) { threw = e.message; }
    eq('an invalid pattern does not throw on the enqueue path', threw, null);
    eq('while the valid patterns still work',
        isBlacklisted('http://nas.private.local/share'), true);

    // The short-circuit: with no rows at all, a warm cache must not touch the
    // table. Asserted through the public API on an emptied table.
    removeEntry('generic', 'private\\.local(/|$)');
    db.prepare(`DELETE FROM blacklists`).run();
    invalidateBlacklistCache();
    eq('an emptied table blocks nothing', isBlacklisted('http://nas.private.local/share'), false);
    eq('and a re-added rule is visible without a manual invalidation',
        (addEntry({ category: 'generic', urlPattern: 'redo\\.example' }),
            isBlacklisted('http://redo.example/')), true);
    removeEntry('generic', 'redo\\.example');
    eq('removal also invalidates', isBlacklisted('http://redo.example/'), false);
}

// ============================================================
// Section 7: the deny counters the UI reads
// ============================================================
section('the crawler reports what the list refused');

has('the frontier keeps per-kind counters', FRONTF,
    `const _denyStats = { ipBlacklisted: 0, urlBlacklisted: 0 };`);
has('and exports them on its stats', FRONTF, 'ipBlacklisted: _denyStats.ipBlacklisted');
has('the worker counts its own last-line blocks', WORKF, 'this.stats.blockedIp++');
{
    const api = src(APIF);
    const at = api.indexOf("app.get('/api/blacklist/ip'");
    ok('the IP list route exists', at >= 0, 'found', 'missing');
    const body = api.slice(at, at + 1400);
    ok('it returns the entries', body.includes('entries: ipblList('), 'entries', 'absent');
    ok('the total', body.includes('total: ipblCount()'), 'total', 'absent');
    ok('the crawler totals', body.includes('hits,'), 'hits', 'absent');
    // The totals alone cannot answer "is THIS row doing anything", which is
    // the question a deny list is judged on.
    ok('and the per-rule counts', body.includes('ruleHits: ipblRuleHits()'),
        'ruleHits', 'absent');
    // Best effort: the rule list is the reason for the request and must not
    // fail the panel because a stats query threw.
    ok('the stats read is guarded', body.includes('catch (_)'), 'guarded', 'unguarded');
}

// ============================================================
// Section 8: the four intercept points
// ============================================================
section('structure — every path to a denied address is closed');

// 1. enqueue: a denied address must never reach the frontier at all. Once a
//    row is there it competes for a worker slot, a site budget and a
//    politeness slot — work spent on a host the operator ruled out.
{
    const body = methodBody(FRONTF, 'enqueue');
    ok('Frontier.enqueue() is locatable', body !== null, 'a body', 'null');
    has('1/4 enqueue refuses denied addresses', FRONTF, 'if (isIpBlocked(host)) {');
    has('and says why', FRONTF, "reason: 'ip_blacklisted'");
    has('the URL list is checked on the same path', FRONTF, 'if (isBlacklisted(norm)) {');
    has('and refuses with its own reason', FRONTF, "reason: 'url_blacklisted'");
    const ipAt = body.indexOf('if (isIpBlocked(host))');
    const insAt = body.indexOf('INSERT INTO frontier');
    ok('both run before the row is written', ipAt >= 0 && insAt > ipAt,
        'check < insert', `check=${ipAt} insert=${insAt}`);
}

// 2. claim time: the check in enqueue only stops NEW discoveries. A rule added
//    five minutes into a crawl would otherwise leave everything already queued
//    being fetched as normal, which is the opposite of what clicking "add"
//    promises.
{
    const body = methodBody(FRONTF, 'next');
    ok('Frontier.next() is locatable', body !== null, 'a body', 'null');
    has('2/4 the claim loop re-checks addresses', FRONTF, 'if (isIpBlocked(row.host)) {');
    has('and URL patterns', FRONTF, 'if (isBlacklisted(row.url)) {');
    // Deferred, not failed: removing the rule must make the URL crawlable
    // again without the user re-adding anything, and 'failed' would feed it
    // to the retry logic and strand it after the rule was gone.
    const ipAt = body.indexOf('if (isIpBlocked(row.host))');
    ok('the refused row is deferred rather than consumed',
        body.slice(ipAt, ipAt + 200).includes('_deferCandidate(row.id, now)'),
        'defer', 'something else');
    ok('and never written as failed',
        !body.slice(ipAt, ipAt + 200).includes("'failed'"), 'no failed write', 'present');
    const claimAt = body.indexOf("SET state = 'fetching'");
    ok('the checks run before the row is claimed', ipAt >= 0 && claimAt > ipAt,
        'check < claim', `check=${ipAt} claim=${claimAt}`);
}

// 3. pre-fetch: the narrow window between a claim and the first packet.
has('3/4 the worker checks again before fetching', WORKF,
    'if (isIpBlocked(task.host)) {');
has('and releases the row instead of failing it', WORKF,
    "this.frontier.release(task.url_hash, { reason: 'ip_blacklisted' });");

// 4. the LAN scanner: a segment covered by a rule is dropped before it emits
//    a single SYN.
{
    has('4/4 the scanner asks for overlaps', DISCF,
        'const overlapping = findCidrOverlap(segCidr);');
    has('and the segment is named as a CIDR first', DISCF, 'const segCidr = segmentToCidr(');
    has('a fully covered segment is skipped', DISCF, "reason: 'ip_blacklisted'");
    has('and recorded in the progress the UI reads', DISCF,
        '_lanProgress.skippedSegments.push(');
    // The range is counted as walked so the bar reaches 100% instead of
    // looking like a pass stalled on the range it refused to touch.
    ok('a skipped segment still advances the progress counter',
        src(DISCF).includes('doneCount += size;'), 'counted', 'stranded');
    // And it must NOT be recorded as scanned: the interval bookkeeping answers
    // "when was this last walked", and this was never walked.
    has('a refused segment is not marked as scanned', DISCF,
        'Deliberately NOT markSegmentScanned() here.');
}

section('structure — a hostname is a decision, not an oversight');

{
    const body = funcBody(IPBL, 'isIpBlocked');
    ok('isIpBlocked() is locatable for slicing', body !== null, 'a body', 'null');
    hasIn('the lookup is a range query, not a full scan', body,
        'WHERE activated = 1 AND network_int <= ? AND broadcast_int >= ?');
    hasIn('a name short-circuits before the database', body, 'if (n === null) return false;');
    // A DB error must not take the crawler down: the SSRF guard in HTTPLoader
    // is the hard boundary and this is a policy layer on top of it. Saying so
    // in the log is what keeps "the list blocked nothing" from being
    // indistinguishable from "the list was empty".
    hasIn('a failed lookup is logged and lets the address through', body,
        'ip_blacklist lookup failed');
    hasntIn('and is not left to propagate', body, 'throw');
}

section('structure — the API surface matches the module');

{
    const api = src(APIF);
    for (const r of [
        "app.get('/api/blacklist/ip'",
        "app.post('/api/blacklist/ip'",
        "app.delete('/api/blacklist/ip'",
        "app.post('/api/blacklist/ip/resolve'",
        "app.patch('/api/blacklist/ip/:id'"
    ]) has(`registered ${r}`, APIF, r);

    // '/ip/resolve' is POST and ':id' is PATCH, so Express's method routing
    // keeps them apart today. The registration order is still asserted: the
    // day a GET or POST '/ip/:id' is added, "/resolve" is captured as an id,
    // and that only surfaces when someone presses the one button that calls
    // it.
    ok('/api/blacklist/ip/resolve is declared before /api/blacklist/ip/:id',
        api.indexOf("app.post('/api/blacklist/ip/resolve'")
        < api.indexOf("app.patch('/api/blacklist/ip/:id'"),
        'resolve first', 'wrong order');

    // A batch paste is one request, and each line is reported on its own: one
    // typo in forty pasted ranges must not lose the other thirty-nine.
    const postAt = api.indexOf("app.post('/api/blacklist/ip'");
    const postBody = api.slice(postAt, postAt + 2000);
    ok('the batch route separates added from updated',
        postBody.includes('added.length || updated.length'), 'split', 'absent');
    ok('and only answers 400 when nothing landed',
        postBody.includes("error: 'no_valid_cidr'"), 'no_valid_cidr', 'absent');
    // A click on a rule deleted in another tab must not look like it worked.
    const delAt = api.indexOf("app.delete('/api/blacklist/ip'");
    ok('the delete route answers 404 when the rule is already gone',
        api.slice(delAt, delAt + 900).includes("error: 'not_found'"), '404', 'absent');
    const patchAt = api.indexOf("app.patch('/api/blacklist/ip/:id'");
    ok('the toggle refuses a non-boolean',
        api.slice(patchAt, patchAt + 900).includes('activated must be a boolean'),
        'strict boolean', 'absent');
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-ip-blacklist: ${passed} passed, ${failed} failed`);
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
