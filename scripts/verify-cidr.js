// scripts/verify-cidr.js
// Verifies the LAN-scan CIDR expansion handles every tier (/8 /16 /24
// /25 /26 /30 /31 /32) plus 1-/2-/3-/4-octet prefix forms. Pure function,
// no DB required.
//
// Usage:  node scripts/verify-cidr.js
//
// IMPORTANT: this script embeds a copy of `_expandCidr` / `_intToIp`
// from backend/src/crawler/AutoDiscovery.js. If you refactor the source
// you MUST update this copy and bump LAN_MAX_QUEUE_DEFAULT below to
// match. The whole reason the helper isn't `export`ed from the source
// is that it's an internal building block; mirroring it here keeps the
// production export surface clean while still giving us a deterministic
// test harness.

const LAN_MAX_QUEUE = 1024;

// ---- BEGIN COPY (keep in sync with AutoDiscovery.js) -------------------
function _intToIp(n) {
    return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

function _expandCidr(prefix, cidr) {
    if (!Number.isInteger(cidr) || cidr < 0 || cidr > 32) return [];
    const raw = (prefix || '').split('.').map(Number);
    if (raw.length < 1 || raw.length > 4) return [];
    if (raw.some((p) => !Number.isFinite(p) || p < 0 || p > 255)) return [];
    if (typeof prefix !== 'string' || !prefix.trim()) return [];
    const octets = raw.slice();
    while (octets.length < 4) octets.push(0);
    const baseInt = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const hostBits = 32 - cidr;
    const mask = hostBits === 0 ? 0xFFFFFFFF : ((0xFFFFFFFF << hostBits) >>> 0);
    const network = (baseInt & mask) >>> 0;
    const size = hostBits >= 32 ? 1 : (1 << hostBits);
    const broadcast = hostBits === 0 ? network : ((network + size - 1) >>> 0);
    let start, end;
    if (hostBits === 0) {
        start = network;
        end = network;
    } else if (hostBits === 1) {
        start = network;
        end = broadcast;
    } else {
        start = (network + 1) >>> 0;
        end = (broadcast - 1) >>> 0;
    }
    const total = end - start + 1;
    const out = [];
    const limit = Math.min(LAN_MAX_QUEUE, total);
    for (let i = 0; i < limit; i++) {
        out.push(_intToIp((start + i) >>> 0));
    }
    return out;
}
// ---- END COPY -----------------------------------------------------------

let pass = 0, fail = 0;
function eq(label, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (ok) { console.log('  ok', label); pass++; }
    else    { console.log('  FAIL', label, '\n    got :', JSON.stringify(got).slice(0, 200), '\n    want:', JSON.stringify(want).slice(0, 200)); fail++; }
}
function count(label, got, n) {
    const ok = Array.isArray(got) && got.length === n;
    if (ok) { console.log('  ok', label, '(' + n + ' entries)'); pass++; }
    else    { console.log('  FAIL', label, 'got len=', got && got.length, 'want', n); fail++; }
}

// _intToIp roundtrip
console.log('# _intToIp');
eq('0.0.0.0', _intToIp(0), '0.0.0.0');
eq('255.255.255.255', _intToIp(0xFFFFFFFF), '255.255.255.255');
eq('192.168.1.10', _intToIp(0xC0A8010A), '192.168.1.10');

// /24 — classic, must keep working
console.log('\n# /24 — original behaviour preserved');
const r24 = _expandCidr('192.168.1', 24);
count('/24 of 3-octet prefix → 254 hosts', r24, 254);
eq('first IP', r24[0], '192.168.1.1');
eq('last IP', r24[r24.length - 1], '192.168.1.254');

const r24full = _expandCidr('192.168.1.0', 24);
count('/24 of 4-octet prefix → 254 hosts (network+broadcast skipped)', r24full, 254);
eq('first IP', r24full[0], '192.168.1.1');
eq('last IP', r24full[r24full.length - 1], '192.168.1.254');

// /32 — single host
console.log('\n# /32 — single host');
const r32 = _expandCidr('192.168.1.10', 32);
eq('/32 single host', r32, ['192.168.1.10']);

// /31 — point-to-point (RFC 3021, both addresses are usable)
console.log('\n# /31 — p2p');
const r31 = _expandCidr('192.168.1.10', 31);
count('/31 returns 2 hosts (RFC 3021)', r31, 2);
eq('/31 first', r31[0], '192.168.1.10');
eq('/31 last', r31[1], '192.168.1.11');

// /30 — small subnet (skip network 192.168.1.8 and broadcast 192.168.1.11)
console.log('\n# /30');
const r30 = _expandCidr('192.168.1.10', 30);
eq('/30 returns 2 hosts (network+broadcast skipped)', r30,
    ['192.168.1.9', '192.168.1.10']);

// /16 — enterprise subnet (truncated by LAN_MAX_QUEUE)
console.log('\n# /16 — corporate / enterprise');
const r16 = _expandCidr('192.168', 16);
count('/16 capped at LAN_MAX_QUEUE=1024', r16, 1024);
eq('/16 first IP', r16[0], '192.168.0.1');
// Index 1023 starting from 192.168.0.1 (skip outer network 192.168.0.0
// and outer broadcast 192.168.255.255 only — mid-range .0 subnets are
// valid hosts when the parent prefix is /16):
//   192.168.0.1..0.254 = 254   (skip .0)
//   192.168.1.0..1.254 = 255
//   192.168.2.0..2.254 = 255
//   192.168.3.0..3.254 = 255  → ends at 254+255*3 = 1019
//   192.168.4.0..4.x  fills 1019..1023 → last = 192.168.4.0
eq('/16 last IP (1024th)', r16[1023], '192.168.4.0');

// /8 — Class A (truncated)
console.log('\n# /8 — class A');
const r8 = _expandCidr('192', 8);
count('/8 capped at LAN_MAX_QUEUE=1024', r8, 1024);
eq('/8 first IP', r8[0], '192.0.0.1');

// /25 — was supported already (now consistent: skip both network + broadcast)
console.log('\n# /25 — already-supported');
const r25 = _expandCidr('192.168.1', 25);
count('/25 → 126 hosts (skip .0 and .127)', r25, 126);
eq('/25 first', r25[0], '192.168.1.1');
eq('/25 last', r25[125], '192.168.1.126');

// /26 — was supported already (skip both network + broadcast)
console.log('\n# /26 — already-supported');
const r26 = _expandCidr('192.168.1', 26);
count('/26 → 62 hosts (skip .0 and .63)', r26, 62);
eq('/26 first', r26[0], '192.168.1.1');
eq('/26 last', r26[61], '192.168.1.62');

// Mask re-alignment: prefix with non-zero host bits should snap to network
console.log('\n# mask re-alignment');
const aligned = _expandCidr('192.168.5.123', 24);
eq('192.168.5.123/24 snaps to 192.168.5.0/24 (first host 192.168.5.1)', aligned[0], '192.168.5.1');

const aligned16 = _expandCidr('192.168.5.123', 16);
eq('192.168.5.123/16 snaps to 192.168.0.0/16 (first host 192.168.0.1)', aligned16[0], '192.168.0.1');

// Invalid inputs
console.log('\n# invalid inputs');
eq('cidr=33 → []', _expandCidr('192.168.1', 33), []);
eq('cidr=-1 → []', _expandCidr('192.168.1', -1), []);
eq('empty prefix → []', _expandCidr('', 24), []);
eq('5-octet prefix → []', _expandCidr('1.2.3.4.5', 24), []);
eq('octet > 255 → []', _expandCidr('256.0.0.1', 24), []);
eq('octet < 0 → []', _expandCidr('-1.0.0.1', 24), []);
eq('non-numeric → []', _expandCidr('abc.def.0.1', 24), []);
eq('null cidr → []', _expandCidr('192.168.1', null), []);
eq('float cidr → []', _expandCidr('192.168.1', 24.5), []);

console.log(`\n# Result: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);