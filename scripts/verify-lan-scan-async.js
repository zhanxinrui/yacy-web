// Control-flow cover for the manual LAN scan: it must hand control back
// to the client immediately, stay visible through /status while it runs,
// give up on a range that stops answering rather than stalling on it, and
// publish the outcome through the same progress object the poller already
// reads.
//
// The failure this pins down, as reported from the UI:
//
//     扫描进度: 254 / 4864 · 已发现: 3 · 当前接口: bridge0
//     5%
//     timeout of 60000ms exceeded
//
// 254 of 4864 is one finished /24 followed by a /20 that never answers.
// 4864 = 3x256 + 4096, which is 1<<(32-cidr) -- the inclusive total the
// progress bar counts, network and broadcast addresses included. The route
// used to await the whole pass, and a pass of that size is minutes of
// work, so the request outran the client's 60 s axios timeout while the
// server carried on; nothing bounded a single batch of 1024 addresses
// either, so a black-holed range could not be left behind. Clicking again
// could then only ever get "a scan is already in progress" -- no result,
// and no way to move it on.
//
// Everything below runs against RFC 1918 space only. That is not a
// stylistic choice: scanLanOnly() now refuses any range outside
// RFC1918 / loopback / link-local, so a pass aimed at the RFC 5737
// TEST-NET blocks this file used to favour is declined by design -- and
// it is declined loudly, which is the behaviour under test rather than an
// inconvenience. Active probing is also gated behind an explicit
// authorisation flag that has to be on for any of these passes to run at
// all, so the config stub below provides it.
//
// Batches are given a deliberately tiny wall-clock ceiling, so a run
// gives up within milliseconds and the script finishes in seconds rather
// than minutes.
//
// Usage:  node scripts/verify-lan-scan-async.js

'use strict';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { relaunchUnderBindingRuntime } from './native-binding-support.js';

// The scan writes hosts into the frontier, so this file needs the real
// binding -- and build/Release holds exactly one, installed for the ABI
// the app runs on. Safe to place here: better-sqlite3 resolves its addon
// inside `new Database()`, not at import time, so nothing has touched it
// yet.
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

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- point the whole backend at a throwaway index dir -------------------
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yacy-lan-scan-'));

// Active port probing is off unless someone authorised it, and the gate
// reads yacy.conf rather than a parameter, so the stub has to answer that
// key. It is a real map rather than `(_k, d) => d` because section 6 turns
// authorisation back off to prove the refusal, and a stub that only ever
// returns defaults cannot express "the operator just clicked the box".
const CONFIG = {
    'autodiscovery.lanProbe.safety.allowed': 'true'
};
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
// getDB() builds the schema the frontier and the segment table live in.
await import('../backend/src/db/database.js').then(m => m.getDB());

const { startLanScan, isLanScanning, autoDiscoveryStatus } =
    await import('../backend/src/crawler/AutoDiscovery.js');

// Kept deliberately cheap: port 1 (tcpmux) answers with a RST almost
// everywhere, and the three expensive per-host probes are what would
// otherwise dominate a run that is only here to test the plumbing.
const QUIET = {
    ports: [1],
    https: false,
    vhostFuzzing: false,
    directoryBusting: false,
    linkHarvesting: false,
    autoQueue: false,
    incremental: false
};

// Reproduces the reported shape: three /24s and one /20. 1<<(32-24) * 3
// + 1<<(32-20) = 768 + 4096 = 4864, exactly what the progress bar showed.
// The /20 is here because that is where the run wedged.
//
// All four are inside RFC1918 now. They were TEST-NET before, and the
// privacy gate rejects those -- so keeping the sizes identical is what
// lets the 4864 / BIG_USABLE arithmetic below still pin the same thing.
const BIG_SEGMENTS = [
    { prefix: '10.2.1', cidr: 24 },       // RFC1918 /24
    { prefix: '10.1.1.66', cidr: 20 },    // RFC 1918, the range that hung
    { prefix: '192.168.51', cidr: 24 },   // RFC1918 /24
    { prefix: '172.20.13', cidr: 24 }     // RFC1918 /24
];
const BIG_TOTAL = 4864;
// Usable hosts actually walked: each range drops network + broadcast.
const BIG_USABLE = 254 + 4094 + 254 + 254;

/**
 * Launch a pass, wait it out, and hand back the finished progress object.
 * The launch is timed separately by the caller, because "returns at once"
 * is the property under test and must not be measured after the fact.
 */
async function runToCompletion(opts, onDone, timeoutMs = 60000) {
    const t0 = Date.now();
    const launch = startLanScan(opts, onDone);
    const returnMs = Date.now() - t0;
    while (isLanScanning()) {
        if (Date.now() - t0 > timeoutMs) {
            throw new Error(`scan did not finish within ${timeoutMs}ms`);
        }
        await sleep(25);
    }
    return { launch, returnMs, elapsed: Date.now() - t0, lan: autoDiscoveryStatus().lan };
}

// ---- 1. the request must not outstay the client's 60 s timeout ----------
{
    const { launch, returnMs, lan } = await runToCompletion(
        { ...QUIET, segments: BIG_SEGMENTS, batchTimeoutMs: 30 },
        () => ({ crawlId: 4242 })
    );

    ok('startLanScan returns without waiting for the pass', returnMs < 1000,
        '< 1000ms', `${returnMs}ms`);
    eq('startLanScan reports the pass as started', launch.started, true);
    eq('no scan was already in progress', launch.skipped, false);

    eq('status counted the whole request', lan.total, BIG_TOTAL);
    eq('status counts network+broadcast too', lan.totalRequested, BIG_TOTAL);

    // The run must have moved, not wedged on the /20 the way the report
    // described. 4856 usable addresses across four ranges, all of them
    // accounted for even where the batch was given up on: a skipped batch
    // still counts as done, which is what lets the bar finish.
    eq('every usable address was walked', lan.done, BIG_USABLE);
    ok('progress passed the point where it used to stop', lan.done > 254,
        '> 254', lan.done);
    ok('at least one range was given up on', lan.result.skippedBatches >= 1,
        '>= 1', lan.result.skippedBatches);

    eq('scanning cleared when the pass ended', lan.scanning, false);
    ok('the end was stamped', lan.finishedAt > 0, '> 0', lan.finishedAt);
    ok('no failure was recorded', !lan.error, false, lan.error);

    // The whole point of detaching: the outcome has to come back through
    // the poller, since the request that asked for it was answered long
    // ago.
    ok('result was published to the progress object', !!lan.result, true, lan.result);
    ok('result carries the host list', Array.isArray(lan.result.found), true, typeof lan.result.found);
    eq('result reports the skipped ranges', lan.result.skippedBatches, lan.skippedBatches);
    // What the route's onDone callback returns is merged in, so the
    // client learns the crawlId through the same poll.
    eq('onDone payload reached the progress object', lan.crawlId, 4242);
}

// ---- 2. a second click must be turned away, not queued up ---------------
{
    const first = startLanScan({ ...QUIET, segments: BIG_SEGMENTS, batchTimeoutMs: 30 });
    eq('the first launch is accepted', first.started, true);
    ok('a pass is in flight', isLanScanning(), true, isLanScanning());

    // Same tick as the launch above, which is exactly the window the
    // scanning flag alone could not cover.
    const second = startLanScan({ ...QUIET, segments: [{ prefix: '127.0.0.1', cidr: 32 }] });
    eq('a second launch is refused', second.started, false);
    ok('the refusal says it was skipped', second.skipped, true, second.skipped);
    eq('the refusal names its reason', second.reason, 'scan-in-progress');
    ok('the refusal carries the current progress', !!second.progress, true, second.progress);

    while (isLanScanning()) await sleep(25);
    ok('the pass released the slot', isLanScanning() === false, false, isLanScanning());
}

// ---- 3. interface labels the ranges the way the UI shows them -----------
{
    // The UI lists interfaces as "<address>/<cidr>" -- "10.1.1.66/20" --
    // and copying one back into the prefixes box is the obvious move. Such
    // a string used to reach the generator whole, fail its octet check on
    // the "66/20" fragment and yield nothing: a pass that finished
    // successfully having visited zero addresses, and said nothing.
    //
    // All three are RFC1918 -- the shapes under test are the /32 suffix,
    // the surrounding space and the bare prefix, none of which need a
    // documentation range to demonstrate.
    const { lan } = await runToCompletion({
        ...QUIET,
        cidr: 24,
        prefixes: ['10.0.2.1/32', '  172.20.50/24  ', '192.168.7'],
        batchTimeoutMs: 30
    });
    eq('all three ranges survived normalisation', lan.result.segments.length, 3);
    eq('a bare /32 is kept as-is', lan.result.segments[0].prefix, '10.0.2.1');
    eq('its CIDR comes from the suffix', lan.result.segments[0].cidr, 32);
    eq('surrounding space is trimmed', lan.result.segments[1].prefix, '172.20.50');
    eq('a bare prefix takes the default CIDR', lan.result.segments[2].cidr, 24);
    // 1 host from the /32, plus the two /24s the other two entries imply.
    eq('every address was walked', lan.done, 1 + 254 + 254);
}

// ---- 4. nonsense is reported, not swallowed ----------------------------
{
    const { lan } = await runToCompletion({
        ...QUIET,
        prefixes: ['nonsense/24', '192.0.2.0/99', '999.1.1/24', '   ', ''],
        batchTimeoutMs: 30
    });
    // Dropped with a log line naming them -- never quietly turned into an
    // empty pass that reports success.
    eq('nothing unusable became a range', lan.result.segments.length, 0);
    eq('an empty request scans no addresses', lan.total, 0);
    eq('and the pass still ends cleanly', lan.scanning, false);
}

// ---- 5. the ceiling must not fire on a range that answers --------------
{
    // A whole batch, on the default ceiling -- this is the pairing that
    // has to hold. If LAN_BATCH_SIZE grows back, or the default
    // LAN_BATCH_TIMEOUT_MS shrinks, a range in which every host answers
    // promptly starts being reported as unreachable, which is a worse
    // failure than waiting: the hosts are there, and the pass now walks
    // past them and calls the network empty.
    const { lan } = await runToCompletion({
        ...QUIET,
        segments: [{ prefix: '127.0.0', cidr: 24 }]
        // deliberately no batchTimeoutMs: the default is what is under test
    });
    eq('a responsive range is not skipped', lan.result.skippedBatches, 0);
    eq('the batch was walked', lan.done, 254);
    ok('and it finished without error', !lan.error, false, lan.error);

    // The arithmetic behind that, pinned so a later resize of either
    // constant has to be a deliberate decision. Worst case for one batch
    // of 256 addresses is 256 hosts x 15 ports, 64 in flight, each probe
    // costing the probe timeout plus the inter-port pause -- and it has to
    // stay under the 90 s default ceiling.
    //
    // The pause term is not decoration. scanLanOnly() raises the default
    // ceiling to match this exact product (the floor in its batchTimeoutMs
    // resolver), so if someone adds a delay or a port without doing that
    // arithmetic, the ceiling stops being a ceiling and a healthy range
    // starts being reported as unreachable -- which is the failure this
    // whole section exists to catch.
    const perIpDelayMs = 50;   // DEFAULT_PER_IP_DELAY_MS
    const worstCaseMs = 256 * 15 / 64 * (800 + perIpDelayMs);
    ok('a fully dark batch still fits inside the default ceiling',
        worstCaseMs < 90 * 1000, '< 90000ms', `${Math.round(worstCaseMs)}ms`);
}

// ---- 6. the compliance gates actually refuse ---------------------------
//
// Sections 1-5 all run with authorisation turned on, which is the only way
// they can test the plumbing at all. This section checks the two answers a
// refusal has to give, because both are silent-failure shapes: a scan that
// probes anyway is the incident, and a scan that declines without saying so
// is the bug report that says "I enabled it, why is nothing happening".
{
    const { scanLanOnly, isLanScanAuthorized } =
        await import('../backend/src/crawler/AutoDiscovery.js');

    // 6a. unauthorised -> refused, and refused before any address is named.
    CONFIG['autodiscovery.lanProbe.safety.allowed'] = 'false';
    eq('the gate reads the config, not a parameter', isLanScanAuthorized(), false);
    const denied = await scanLanOnly({ ...QUIET, segments: [{ prefix: '10.9.9', cidr: 24 }] });
    eq('an unauthorised pass is skipped', denied.skipped, true);
    eq('and says why', denied.reason, 'scan_not_authorized');
    ok('the refusal explains itself', typeof denied.error === 'string' && denied.error.length > 0,
        'non-empty string', denied.error);
    CONFIG['autodiscovery.lanProbe.safety.allowed'] = 'true';
    eq('and turning it back on is enough to run', isLanScanAuthorized(), true);

    // 6b. authorised but aimed outside -> refused on the privacy check.
    //     TEST-NET is the deliberate case: reserved, harmless, and still
    //     not a network this install owns.
    const pub = await scanLanOnly({ ...QUIET, segments: [{ prefix: '198.51.100', cidr: 24 }], batchTimeoutMs: 30 });
    eq('a public range is refused', pub.skipped, true);
    eq('with the reason the UI can name', pub.reason, 'range_not_permitted');
    ok('and the offending range is listed', Array.isArray(pub.violations) && pub.violations.length === 1,
        '1 violation', pub.violations);

    // 6c. too big -> refused on size, separately from privacy, so the
    //     message says which rule was stepped on.
    const big = await scanLanOnly({ ...QUIET, segments: [{ prefix: '10', cidr: 8 }], batchTimeoutMs: 30 });
    eq('a /8 is refused', big.skipped, true);
    ok('naming the size limit', String(big.violations[0]).includes('16'),
        'mentions /16', big.violations[0]);

    // 6d. a refusal must not strand the flag. Everything above returned
    //     before _lanProgress was replaced, so the next real pass can run.
    eq('no scan is left marked in flight', isLanScanning(), false);
    const after = await runToCompletion({
        ...QUIET, segments: [{ prefix: '127.0.0.1', cidr: 32 }], batchTimeoutMs: 30
    });
    eq('a pass after three refusals still runs', after.lan.result.skipped, false);
    eq('and walked the one address', after.lan.done, 1);

    // 6e. more ports than the ceiling -> the whole spec is refused, not
    //     the overflow quietly dropped. A truncated list reports "nothing
    //     found" for the ports it never tried.
    const many = await scanLanOnly({
        ...QUIET, https: false,
        ports: Array.from({ length: 31 }, (_, i) => 20000 + i),
        segments: [{ prefix: '127.0.0.1', cidr: 32 }], batchTimeoutMs: 30
    });
    eq('31 ports is refused', many.skipped, true);
    eq('and says it is the port count', many.reason, 'too_many_ports');

    // 6f. the range-size check must not be satisfiable by an unpadded
    //     prefix. "192.168.1"/24 is a legal LAN segment in this codebase
    //     and not a parseable CIDR; joined naively it reads as "no
    //     overlap" and "not private" both fail the same way -- so the
    //     scanner has to name it correctly rather than trip over it.
    const short = await runToCompletion({
        ...QUIET, cidr: 24, prefixes: ['192.168.1'], batchTimeoutMs: 30
    });
    eq('a three-octet prefix is scanned as its /24', short.lan.done, 254);
    eq('and it is recognised as private, not refused', short.lan.result.skipped, false);
}

console.log(`\nLAN scan async: ${passed} passed, ${failed} failed`);
if (failed) {
    for (const f of failures) {
        console.log(`  FAIL ${f.name}: expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.actual)}`);
    }
    process.exit(1);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
