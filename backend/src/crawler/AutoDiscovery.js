// src/crawler/AutoDiscovery.js
// Auto-discover pages to crawl when the user doesn't have a hand-curated
// seed list. Four signals, all feeding the global frontier:
//
//   1. Sitemap    — explicit declaration by the site owner of what they
//                   want indexed. Recursive (depth 3), gzip-aware, RSS/Atom.
//   2. LAN probe  — continuous background scan of every known segment.
//                   CIDR 8..32, streaming batches of 1024 IPs.
//   3. Re-crawl   — periodically re-fetch URLs already in the index so
//                   they stay fresh (Google's ever-fresh crawl queue).
//   4. API spec   — OpenAPI / Swagger / GraphQL endpoint discovery.
//
// Everything feeds into the global Frontier via enqueue(); the
// FrontierWorker pool does the actual fetching.
import os from 'os';
import pLimit from 'p-limit';
import { getFrontier } from './Frontier.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { eventLog, getDB } from '../db/database.js';
import { urlStats } from '../db/urlStore.js';
import { probeHost } from './ServiceProbe.js';
import { scanVHosts } from './VHostScanner.js';
import { bustDirectory } from './DirectoryBuster.js';
import { harvestLinks } from './LinkHarvester.js';
import { discoverSitemaps } from './discovery/SitemapDiscovery.js';
import { discoverApiEndpoints } from './discovery/ApiDiscovery.js';
import { discoverMdnsSites, mdnsStatus } from './discovery/MdnsDiscovery.js';
import {
    discoverSegments,
    listSegments,
    markSegmentScanned,
    recordLanHost
} from './discovery/LanSegmentDiscovery.js';
import { findCidrOverlap, parseCidr, ipToInt, segmentToCidr } from '../data/ipBlacklist.js';
import {
    parsePortSpec,
    checkCidrSize,
    isPrivateTarget,
    evaluateScanRequest,
    safetySummary,
    AUTH_CONFIG_KEY,
    DELAY_CONFIG_KEY,
    DEFAULT_PER_IP_DELAY_MS,
    MAX_SCAN_PORTS
} from './scanSafety.js';

// LAN probe tuning. Timeout is deliberately short — the typical LAN host
// either responds to a TCP open within ~100 ms or is dead. Anything past
// 800 ms is usually a network firewall silently swallowing the SYN, so
// we'd rather move on than block the queue.
const PROBE_TIMEOUT_MS = 800;
// Default probe ports. Users can override via
// autodiscovery.lanProbe.ports in yacy.conf.
const DEFAULT_COMMON_PORTS = [80, 443, 8080, 8000, 3000, 5000, 8443, 9000, 8888, 8081, 8082, 9090, 4040, 5601, 32400];
const LAN_CIDR_DEFAULT = 24;
const LAN_MAX_HOSTS = 64;       // hard cap on the in-memory `found` array, so a /16 can't melt us
// IPs per streaming batch.
//
// Sized against LAN_BATCH_TIMEOUT_MS, and the two have to agree: a batch
// of N addresses costs at worst N x ports / LAN_CONCURRENCY x
// PROBE_TIMEOUT_MS, which for a range where nothing answers at all --
// every SYN swallowed by a firewall rather than rejected -- is 1024 x 15
// / 64 x 800ms ≈ 192 s at the old size of 1024. A 90 s ceiling on top
// of that would abandon perfectly healthy ranges at the half-way mark and
// report them as unreachable, which is worse than waiting: the hosts are
// there, they simply need longer than the timeout allows. At 256 the same
// arithmetic gives ~48 s, comfortably inside the ceiling, so a skipped
// batch really does mean the range went dark rather than the timeout
// being short. Halving the batch also halves what a skip throws away.
const LAN_BATCH_SIZE = 256;
const LAN_CONCURRENCY = 64;     // probes in flight at any moment
// Default wall-clock ceiling for one batch; override per-install with
// autodiscovery.lanProbe.batchTimeoutMs in yacy.conf.
//
// Without it a single batch can pin the scan indefinitely. A batch is
// 1024 IPs x 15 ports at 64-way concurrency, so a segment where nothing
// answers costs 1024/64 x 15 x PROBE_TIMEOUT_MS -- over three minutes of
// dead waiting, and the *next* segment does not start until it is over.
// One black-holed range (a bridge interface with no route, a firewall
// that DROPs instead of REJECTs) therefore stalls the whole pass, and
// since the API call was synchronous the UI just sat there. The progress
// counter stops moving and nothing says why.
//
// The bound is generous on purpose: a healthy LAN clears a batch in a
// couple of seconds, and LAN_BATCH_SIZE is sized so that even a range
// where nothing answers clears inside it, so hitting this means the range
// really is unreachable. It is a skip, not a failure -- the batch is
// dropped, counted in `skippedBatches` so the UI can say so, and the scan
// moves to the next segment. Note that probes already in flight are not
// cancelled (the sockets are already open); the race just stops waiting
// on them, and anything they find still lands in lan_hosts.
//
// Slower links (a WiFi mesh bridging two buildings, a jumbo segment
// where hosts answer slowly) can raise it; lowering it trades coverage of
// a struggling range for a quicker pass over the rest.
const LAN_BATCH_TIMEOUT_MS = 90 * 1000;
const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1h
// Advanced probing (vhost fuzz + dir bust + link harvest) is the
// expensive half of a LAN pass — ~5 s per host, and it is the half that
// actually finds *other* sites. Cutting it at the first LAN_MAX_HOSTS
// entries meant a /24 with 80 servers silently dropped the tail on every
// single pass, while the same head 64 were re-fuzzed forever and
// everything past them got nothing. So the cap became a rotating window:
// each pass takes the next `advancedBatch` hosts and the cursor wraps, so
// coverage is fair over time instead of permanent.
const DEFAULT_ADVANCED_BATCH = 16;
let _advancedCursor = 0;

let _timer = null;
let _lastTick = 0;
// Operator-controlled kill switch. When true, runAutoDiscovery() returns
// immediately without doing any work. The setInterval keeps firing (so
// resume is instant) but the body is a no-op. Distinct from
// stopAutoDiscovery(), which tears down the timer entirely and is only
// called on shutdown.
let _paused = false;
// Last mDNS snapshot, kept so GET /api/autodiscovery/status can report
// what the channel found without re-spawning a resolver on every poll.
let _mdnsLast = null;
let _activeOptions = { sitemapRoots: [], enableLan: false, enableRecrawl: true };
let _status = {
    lastTick: 0,
    sitemapUrls: 0,
    lanHosts: 0,
    // True when the incremental LAN filter said "nothing due yet". Not an
    // error: it is the tick doing exactly what it was told.
    lanIncrementalSkip: false,
    mdnsServices: 0,
    recrawledUrls: 0,
    errors: 0
};
// Live progress for the manual "scan now" button. The periodic auto tick
// also writes here so the UI can show "scanning 67 / 254" mid-flight.
let _lanProgress = {
    scanning: false,
    startedAt: 0,
    finishedAt: 0,
    total: 0,
    done: 0,
    found: 0,
    // `found` is capped at LAN_MAX_HOSTS (what we retained for probing);
    // `foundTotal` is every HTTP endpoint the scan actually saw.
    foundTotal: 0,
    currentPrefix: '',
    currentIface: '',
    currentSegment: null,   // { prefix, cidr } currently being scanned
    lastHosts: [],          // [{ url, ip, port, status, latencyMs }]
    discoveredUrls: [],     // [{ url, type, title, status, source, ip, port, scheme }]
    // Ranges handed back to the network because they did not answer
    // within LAN_BATCH_TIMEOUT_MS. Part of a normal outcome, not an error.
    skippedBatches: 0,
    // Ranges the IP deny list took out of a pass, each naming the rule that
    // did it. Declared empty here rather than created on first skip for the
    // same reason as skippedBatches: the UI reads it unconditionally, and
    // `undefined.length` on an install that has never been scanned is a
    // crash rather than an empty list.
    skippedSegments: [],
    // Address count asked for, kept beside `done` so a partial pass reads
    // as "300 of 65536" instead of an unexplained "300".
    totalRequested: 0,
    // Outcome of the last finished pass, written by scanLanOnly and served
    // by GET /api/autodiscovery/status. A scan started from the UI now
    // runs detached, so it finishes long after the request that asked for
    // it was answered — this is the only way the client gets a result back.
    result: null,
    // Last background-scan failure, cleared when a new scan starts. Kept
    // out of `result` so the UI can distinguish "ran, found nothing" from
    // "never ran".
    error: null
};
// In-flight background scan, or null. Deliberately separate from
// `_lanProgress.scanning`: scanLanOnly does real work before it flips that
// flag (config reads, and on first boot a segment discovery), so two
// requests landing in the same tick would both pass its own guard and
// start two passes over the same addresses.
let _lanScanTask = null;

/**
 * List every IPv4 interface we might want to scan, skipping loopback
 * and obviously useless ranges. The UI gets this list verbatim so the
 * user can override (e.g. corporate /16 split into multiple /24s).
 */
export function listNetworkInterfaces() {
    const out = [];
    for (const [name, list] of Object.entries(os.networkInterfaces() || {})) {
        for (const iface of list || []) {
            if (iface.family !== 'IPv4' || iface.internal) continue;
            const parts = iface.address.split('.').map(Number);
            if (parts.length !== 4 || parts[0] === 127) continue;
            const cidr = iface.netmask ? _netmaskToCidr(iface.netmask) : LAN_CIDR_DEFAULT;
            const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
            out.push({
                name,
                address: iface.address,
                netmask: iface.netmask,
                cidr,
                prefix,
                subnetSize: Math.max(0, Math.pow(2, 32 - cidr) - 2)
            });
        }
    }
    return out;
}

/**
 * Convert "255.255.255.0" → 24. Anything weird falls back to /24 because
 * the /24 default covers 99 % of consumer/SMB LANs and we never want to
 * default-scan a public /16.
 */
function _netmaskToCidr(mask) {
    try {
        const parts = mask.split('.').map(Number);
        if (parts.length !== 4 || parts.some(p => Number.isNaN(p))) return LAN_CIDR_DEFAULT;
        let bits = 0;
        for (const p of parts) {
            bits += (p >>> 0).toString(2).split('1').length - 1;
        }
        return Math.max(8, Math.min(30, bits));
    } catch (_) { return LAN_CIDR_DEFAULT; }
}

/**
 * Generator: yield every usable host IP in a CIDR range, one at a time.
 * Never materialises the full list — a /8 yields 16M IPs without
 * allocating 16M strings.
 *
 *   for (const ip of _expandCidrGen("192.168.1", 24)) { ... }
 *   for (const ip of _expandCidrGen("10", 8)) { ... }  // streams 16M IPs
 *
 * Skips network + broadcast addresses per convention. /32 and /31 still
 * yield the canonical single host / pair so single-target LAN pings work.
 */
function* _expandCidrGen(prefix, cidr) {
    if (!Number.isInteger(cidr) || cidr < 0 || cidr > 32) return;
    const raw = (prefix || '').split('.').map(Number);
    if (raw.length < 1 || raw.length > 4) return;
    if (raw.some((p) => !Number.isFinite(p) || p < 0 || p > 255)) return;
    if (typeof prefix !== 'string' || !prefix.trim()) return;

    // Pad short prefixes ("192.168" / "192") with zeros to a full 4-octet
    // base. This is the IP we mask against — the trailing zeros mean the
    // base always sits at or below the network address, so the mask pass
    // below re-aligns it.
    const octets = raw.slice();
    while (octets.length < 4) octets.push(0);
    const baseInt = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;

    const hostBits = 32 - cidr;
    // mask = 0xFFFFFFFF << hostBits for cidr=0..31; for cidr=32 (hostBits=0)
    // we want mask = 0xFFFFFFFF so the single host survives intact.
    const mask = hostBits === 0 ? 0xFFFFFFFF : ((0xFFFFFFFF << hostBits) >>> 0);
    const network = (baseInt & mask) >>> 0;
    // /32 → size 1 (just the host). /0 would be size 2^32 which overflows
    // JS bits; we clamp to 1 to avoid enumerating 4B hosts.
    const size = hostBits >= 32 ? 1 : (1 << hostBits);
    const broadcast = hostBits === 0 ? network : ((network + size - 1) >>> 0);

    // Enumerate every usable host in [network+1, broadcast-1]. /32 returns
    // the single host verbatim; /31 follows RFC 3021 and returns both
    // addresses (no network/broadcast concept at that prefix length);
    // /30 and shorter skip network + broadcast.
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

    for (let i = 0; i < total; i++) {
        yield _intToIp((start + i) >>> 0);
    }
}

// Inverse of the standard dotted-quad parser.
function _intToIp(n) {
    return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

/**
 * Normalise one user-supplied range into `{ prefix, cidr }`.
 *
 * The UI lists interfaces as `<address>/<cidr>` -- "10.1.1.66/20" -- and
 * copying that back into the prefixes box is the obvious move. The
 * generator only understands a bare dotted prefix, so the whole string
 * used to reach it as one token, fail the octet check on the "66/20"
 * fragment and yield *nothing at all*: a scan that finished successfully
 * having visited zero addresses, and said nothing about why. Hence the
 * suffix is split off here, and anything still unusable is dropped with a
 * log line naming it instead of being swallowed.
 *
 * @param {string} spec  "192.168.2", "10.1.1.66/20", "192.168/16", ...
 * @param {number} defaultCidr  used when the spec carries no suffix
 * @returns {{prefix: string, cidr: number}|null} null when unusable
 */
function _parseSegmentSpec(spec, defaultCidr) {
    const raw = String(spec == null ? '' : spec).trim();
    if (!raw) return null;
    const slash = raw.indexOf('/');
    const prefix = (slash >= 0 ? raw.slice(0, slash) : raw).trim();
    if (!prefix) return null;
    let cidr = defaultCidr;
    if (slash >= 0) {
        const tail = raw.slice(slash + 1).trim();
        const n = parseInt(tail, 10);
        // A broken suffix is far more likely a typo than a request for a
        // default-sized range, so it is dropped rather than guessed at.
        if (!Number.isFinite(n) || n < 0 || n > 32) {
            ConcurrentLog.warn('AUTODISC', `Ignoring LAN range "${raw}": "/${tail}" is not a CIDR length`);
            return null;
        }
        cidr = n;
    }
    // The same octet test the generator runs, done here so a typo is
    // reported before the progress bar announces a total it can never
    // reach.
    const octets = prefix.split('.').map(Number);
    if (octets.length < 1 || octets.length > 4
        || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
        ConcurrentLog.warn('AUTODISC', `Ignoring LAN range "${raw}": "${prefix}" is not a dotted prefix`);
        return null;
    }
    return { prefix, cidr };
}

/**
 * Run a list of ranges through _parseSegmentSpec, accepting either plain
 * strings or already-shaped segment objects. Objects keep their extra
 * fields -- `id` in particular, so markSegmentScanned can still write
 * the pass back to the row it came from -- but get a normalised prefix
 * and cidr.
 */
function _normaliseSegments(list, defaultCidr) {
    const out = [];
    for (const item of list) {
        const isObj = item && typeof item === 'object';
        const seg = _parseSegmentSpec(
            isObj ? item.prefix : item,
            isObj && Number.isInteger(item.cidr) ? item.cidr : defaultCidr
        );
        if (seg) out.push(isObj ? { ...item, ...seg } : seg);
    }
    return out;
}

/**
 * Probe a batch of IPs concurrently. Returns the number of live hosts
 * found. Each live host is recorded in lan_hosts and enqueued into the
 * frontier.
 */
async function _probeBatch(ips, ports, frontier, progressCb, perIpDelayMs = 0) {
    const limit = pLimit(LAN_CONCURRENCY);
    let found = 0;
    const tasks = ips.map((host) => limit(async () => {
        for (let i = 0; i < ports.length; i++) {
            const port = ports[i];
            // Rate limit inside the host. The ports of one address are
            // already walked serially, so this is the only place a pause
            // changes the offered rate; LAN_CONCURRENCY cannot, because it
            // spreads the probes across different addresses.
            if (i > 0 && perIpDelayMs > 0) {
                await new Promise(r => setTimeout(r, perIpDelayMs));
            }
            const scheme = port === 443 ? 'https' : 'http';
            const t0 = Date.now();
            const r = await probeHost(host, port, { scheme, timeoutMs: PROBE_TIMEOUT_MS });
            const latencyMs = Date.now() - t0;
            if (!r || r.status < 200) continue;   // nothing listening; try next port
            const entry = {
                url: r.url,
                ip: host,
                port,
                scheme: r.scheme || scheme,
                status: r.status,
                latencyMs,
                title: r.title || null,
                server: r.server || null,
                // Did this endpoint actually earn a queue slot? A 4xx did
                // not — see below. Carried explicitly so the UI can tell
                // "found a server" from "found something to crawl".
                queued: r.status < 400
            };
            // Persist to lan_hosts so the UI can show "known hosts"
            // across restarts. Recorded for 4xx too: a 403 still means
            // "there is an HTTP service here", and that is worth keeping
            // even though it is not worth crawling.
            recordLanHost({
                ip: host,
                port,
                scheme: r.scheme || scheme,
                title: r.title || null,
                server: r.server || null,
                status: r.status,
                latencyMs
            });
            // 4xx stays out of the frontier. A 403/404 on port 8080 says
            // that service refuses the root path, not that the host is
            // empty — but queueing it would send a worker straight back
            // for the same refusal on every pass, forever, burning a site
            // budget slot on a page that cannot be fetched. We keep the
            // signal (recordLanHost, and the `found` entry so vhost
            // fuzzing can still find the real entry point on 443) and
            // move on to the host's next port.
            if (r.status >= 400) {
                if (progressCb) progressCb(entry);
                continue;
            }
            found++;
            // Enqueue the root URL into the frontier.
            frontier.enqueue(r.url, {
                discoveredVia: 'lan-scan',
                priority: 45,
                depth: 0
            });
            if (progressCb) progressCb(entry);
            return; // don't probe more ports on this host
        }
    }));
    await Promise.all(tasks);
    return found;
}

/**
 * _probeBatch with a wall-clock ceiling, so a black-holed range cannot
 * stall the pass. Returns 0 when the bound is hit, and bumps
 * `skippedBatches` so the UI can say how much was passed over instead of
 * leaving the progress bar frozen on one number.
 *
 * The abandoned batch is not cancelled -- its sockets are already open
 * and closing them mid-flight would be more code than it is worth. It
 * just stops being waited on, so late discoveries from it still land in
 * lan_hosts and the frontier; only the `found` tally for this batch is
 * lost, which is why the caller counts every IP as done either way.
 *
 * @param {number} [timeoutMs] wall-clock bound for this batch; falls
 *        back to LAN_BATCH_TIMEOUT_MS
 */
async function _probeBatchBounded(ips, ports, frontier, progressCb, timeoutMs, perIpDelayMs = 0) {
    const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : LAN_BATCH_TIMEOUT_MS;
    let timer = null;
    const expiry = new Promise((resolve) => {
        timer = setTimeout(() => resolve(-1), bound);
    });
    let found = 0;
    try {
        found = await Promise.race([
            _probeBatch(ips, ports, frontier, progressCb, perIpDelayMs),
            expiry
        ]);
    } finally {
        clearTimeout(timer);
    }
    if (found < 0) {
        _lanProgress.skippedBatches = (_lanProgress.skippedBatches || 0) + 1;
        const seg = _lanProgress.currentSegment;
        ConcurrentLog.warn('AUTODISC',
            `Skipped ${ips.length} IPs in ${seg ? `${seg.prefix}/${seg.cidr}` : 'a LAN segment'} `
            + `after ${bound}ms without a usable route — moving on to the next range.`);
        return 0;
    }
    return found;
}

/**
 * Whether active port probing has been authorised.
 *
 * Exported as its own function rather than left inside scanLanOnly()
 * because the route must answer 403 synchronously. startLanScan() claims
 * its task slot and returns `started: true` before the first await runs,
 * so a gate only inside scanLanOnly would have the HTTP call report a
 * launch that then quietly never happened -- the client polls the progress
 * object forever on a scan that refused itself.
 */
export function isLanScanAuthorized() {
    let cfg;
    try { cfg = getServerSwitch(); } catch (_) { return false; }
    const v = cfg.getConfig(AUTH_CONFIG_KEY, 'false');
    return v === 'true' || v === true;
}

/**
 * Everything the compliance card in the UI has to show: the current
 * authorisation, the rate limit in force, and the ceilings a request is
 * checked against. Read-only -- changing the first is what the authorise
 * route is for, and the limits are constants by design.
 */
export function getLanSafetyState() {
    let cfg;
    try { cfg = getServerSwitch(); } catch (_) { cfg = null; }
    const rawDelay = cfg ? cfg.getConfig(DELAY_CONFIG_KEY, String(DEFAULT_PER_IP_DELAY_MS)) : null;
    const n = parseInt(rawDelay, 10);
    return {
        authorized: isLanScanAuthorized(),
        configKey: AUTH_CONFIG_KEY,
        perIpDelayMs: Number.isFinite(n) && n >= 0 ? n : DEFAULT_PER_IP_DELAY_MS,
        ...safetySummary()
    };
}

/**
 * Turn active LAN probing on or off, and record who did it.
 *
 * The revocation path matters as much as the grant: authorisation that can
 * only be given is authorisation that stays on after the reason for it is
 * gone.
 *
 * @param {boolean} allowed
 * @param {string} operator  authenticated username, or 'api'
 */
export function setLanScanAuthorized(allowed, operator = 'api') {
    const sb = getServerSwitch();
    sb.setConfig(AUTH_CONFIG_KEY, allowed ? 'true' : 'false');
    eventLog(
        allowed ? 'lan.safety.authorized' : 'lan.safety.revoked',
        `${allowed ? 'LAN port probing authorised' : 'LAN port probing authorisation revoked'} by ${operator}`,
        { operator, allowed, configKey: AUTH_CONFIG_KEY }
    );
    return { ok: true, authorized: !!allowed };
}

/**
 * Probe the local network for HTTP servers. Streaming, batched, and
 * writes results to lan_hosts + frontier as it goes.
 *
 * @param {{cidr?: number, prefixes?: string[], segments?: Array,
 *          vhostFuzzing?: boolean, directoryBusting?: boolean,
 *          linkHarvesting?: boolean, https?: boolean,
 *          ports?: number[]}} [opts]
 */
export async function scanLanOnly(opts = {}) {
    if (_lanProgress.scanning) {
        return { skipped: true, reason: 'scan-in-progress', progress: { ..._lanProgress } };
    }

    // Resolve config before anything else, because the very first decision
    // is a policy decision and it needs to read yacy.conf.
    let cfg;
    try { cfg = getServerSwitch(); } catch (_) { cfg = null; }
    const cfgBool = (k, dflt) => {
        if (!cfg) return dflt;
        const v = cfg.getConfig(k, dflt ? 'true' : 'false');
        return v === 'true' || v === true;
    };

    // Authorization gate. Active port probing of a network the operator of
    // this process may not own is the part of the crawler that gets people
    // reported, so it is OFF until someone says otherwise on purpose -- and
    // the check lives here rather than only in the route, because the
    // periodic tick and any future caller reach scanLanOnly without going
    // through HTTP. A guard that only covers the UI path is a guard that
    // gets bypassed by the scheduler.
    //
    // Returns a `skipped` object rather than null: startLanScan() reads
    // result.skipped, so null would throw one frame away from here and
    // turn a clean refusal into a crash that also leaves the progress flag
    // stuck. Loud refusal is the requirement; the shape is theirs.
    //
    // The decision itself is evaluateScanRequest()'s, shared with the HTTP
    // handler, so "may this scan run" has one answer rather than two that
    // can drift apart.
    const verdict = evaluateScanRequest({ authorized: cfgBool(AUTH_CONFIG_KEY, false) });
    if (!verdict.ok) {
        ConcurrentLog.info('AUTODISC',
            `Skipping the active LAN scan: ${verdict.error}`);
        return { skipped: true, reason: verdict.code, error: verdict.error };
    }

    const ifaces = listNetworkInterfaces();
    const frontier = getFrontier();

    // Who asked for this pass. The route supplies the authenticated
    // username; everything else -- the periodic tick, a direct call -- is
    // the scheduler acting on its own, and the audit record has to be able
    // to tell those apart. Naming no one would make a scan log useless for
    // answering the only question an audit exists for.
    const operator = String(opts.operator || 'scheduler');

    // Resolve advanced-probe toggles next — the segment resolver below
    // needs `incremental` from the same config. yacy.conf is the
    // canonical store; per-call opts override it for the manual
    // "scan now" flow.
    const httpsEnabled = opts.https !== undefined ? !!opts.https : cfgBool('autodiscovery.lanProbe.https', true);
    const vhostEnabled = opts.vhostFuzzing !== undefined ? !!opts.vhostFuzzing : cfgBool('autodiscovery.lanProbe.vhostFuzzing', true);
    const dirBustEnabled = opts.directoryBusting !== undefined ? !!opts.directoryBusting : cfgBool('autodiscovery.lanProbe.directoryBusting', true);
    const linkHarvestEnabled = opts.linkHarvesting !== undefined ? !!opts.linkHarvesting : cfgBool('autodiscovery.lanProbe.linkHarvesting', true);
    // autoQueue used to be parsed into _resolveOptions and then never
    // read by anything — the periodic tick called scanLanOnly({}) with
    // an empty object, so every toggle above was resolved from yacy.conf
    // and the per-call option was silently dropped. Both defaults now
    // sit next to the code that consumes them.
    const autoQueue = opts.autoQueue !== undefined ? !!opts.autoQueue : cfgBool('autodiscovery.lanProbe.autoQueue', false);
    // Skip segments scanned inside their own interval (Phase 4.1).
    const incremental = opts.incremental !== undefined ? !!opts.incremental : cfgBool('autodiscovery.explore.incrementalLan', true);
    // How many of the discovered hosts get the expensive vhost/dir/link
    // treatment this pass, rotating through them across passes.
    const advancedBatch = Number.isFinite(opts.advancedBatch)
        ? Math.max(1, Math.floor(opts.advancedBatch))
        : Math.max(1, parseInt(cfg ? cfg.getConfig('autodiscovery.explore.lanAdvancedBatch', String(DEFAULT_ADVANCED_BATCH)) : String(DEFAULT_ADVANCED_BATCH), 10) || DEFAULT_ADVANCED_BATCH);
    // Probe ports, through parsePortSpec. Two things this fixes that the
    // old inline split could not: "8080-8090" used to reach parseInt and
    // quietly become port 8080, so a user who asked for a range got one
    // port and no indication; and nothing bounded the count, so the config
    // field would accept "1-65535" and hand a full port scan to the
    // scanner. Over the ceiling is a refusal of the whole pass rather than
    // a truncation, because a truncated list reports "nothing found" for
    // ports it never tried.
    //
    // Re-checked after the default substitution and the 443 append below:
    // adding https must not be the step that quietly walks past the limit
    // on its way in.
    let ports;
    {
        const raw = (Array.isArray(opts.ports) && opts.ports.length)
            ? opts.ports
            : (cfg ? (cfg.getConfig('autodiscovery.lanProbe.ports', '') || '') : '');
        const parsed = parsePortSpec(raw);
        if (!parsed.ok) {
            ConcurrentLog.warn('AUTODISC', `Refusing LAN scan: ${parsed.error}`);
            return { skipped: true, reason: 'too_many_ports', error: parsed.error };
        }
        if (parsed.rejected.length) {
            ConcurrentLog.warn('AUTODISC',
                `Ignoring ${parsed.rejected.length} unusable port specification(s): ` + parsed.rejected.map(r => `${r.token} (${r.reason})`).join(', '));
        }
        ports = parsed.ports;
        // The default set is substituted before 443 is appended, not after.
        // Done the other way round, an empty configuration -- which is what
        // a fresh yacy.conf without the key reads as -- would become [443]
        // instead of DEFAULT_COMMON_PORTS, and the scan would look for
        // nothing but HTTPS while reporting a clean pass.
        if (!ports.length) ports = DEFAULT_COMMON_PORTS.slice();
        if (httpsEnabled && !ports.includes(443)) ports = [...ports, 443];
        // Re-checked here rather than only above: neither the default set
        // nor the https append is allowed to walk past the ceiling on the
        // way in, and the result of the two is what actually gets probed.
        if (ports.length > MAX_SCAN_PORTS) {
            const msg = `Refusing LAN scan: ${ports.length} ports after adding 443 for https, the ceiling is ${MAX_SCAN_PORTS}`;
            ConcurrentLog.warn('AUTODISC', msg);
            return { skipped: true, reason: 'too_many_ports', error: msg };
        }
    }
    // Pause between the ports of one host. LAN_CONCURRENCY bounds how many
    // probes exist at once, which is a socket limit, not a rate limit: 64
    // sockets aimed at consecutive addresses still fire as fast as the loop
    // turns over, and on a switch that is traffic indistinguishable from a
    // scanner. This is what makes the pass look like someone walking their
    // own network. 0 is accepted, and means the operator asked for it.
    const perIpDelayMs = (() => {
        const raw = Number.isFinite(opts.perIpDelayMs)
            ? opts.perIpDelayMs
            : (cfg ? cfg.getConfig(DELAY_CONFIG_KEY, String(DEFAULT_PER_IP_DELAY_MS)) : null);
        const n = parseInt(raw, 10);
        return Number.isFinite(n) && n >= 0 ? n : DEFAULT_PER_IP_DELAY_MS;
    })();
    // Wall-clock bound for a single batch of addresses. Resolved here,
    // next to the port list, because the two are the same kind of knob:
    // how much of a stranger's network we are willing to spend time on.
    // The default suits a normal LAN; a slow link wants more patience, a
    // half-dead range wants less. Rejected values fall back rather than
    // disabling the bound — a zero or unparseable ceiling would bring
    // back the indefinite stall this exists to prevent.
    const batchTimeoutMs = (() => {
        const explicit = Number.isFinite(opts.batchTimeoutMs) && opts.batchTimeoutMs > 0;
        const raw = opts.batchTimeoutMs !== undefined
            ? opts.batchTimeoutMs
            : (cfg ? cfg.getConfig('autodiscovery.lanProbe.batchTimeoutMs', String(LAN_BATCH_TIMEOUT_MS)) : null);
        const n = parseInt(raw, 10);
        const configured = Number.isFinite(n) && n > 0 ? n : LAN_BATCH_TIMEOUT_MS;
        // LAN_BATCH_SIZE and this ceiling were co-sized: the comment on
        // LAN_BATCH_SIZE works out the worst case for a range where
        // nothing answers and picks a batch that fits. Adding a per-port
        // pause changes that arithmetic, and a ceiling that is now too
        // small does not fail -- it ABANDONED a healthy batch and reports
        // the range as unreachable, which is the exact failure the sizing
        // note was written to avoid. So the slowest possible batch is
        // computed from the same numbers and used as a floor.
        //
        // Only the default is raised. Someone who set batchTimeoutMs by
        // hand asked for that bound and gets it, even if it truncates.
        if (explicit) return configured;
        const waves = Math.ceil(LAN_BATCH_SIZE / LAN_CONCURRENCY);
        const slowest = waves * ports.length * (PROBE_TIMEOUT_MS + perIpDelayMs);
        return Math.max(configured, Math.ceil(slowest * 1.25));
    })();

    // Resolve which segments to scan. Priority:
    //   1. Explicit opts.segments (from the UI)
    //   2. Explicit opts.prefixes + opts.cidr (legacy API)
    //   3. All enabled segments from lan_segments table
    //   4. Auto-discover if the table is empty
    let segments = [];
    if (Array.isArray(opts.segments) && opts.segments.length) {
        segments = _normaliseSegments(opts.segments, LAN_CIDR_DEFAULT);
    } else if (Array.isArray(opts.prefixes) && opts.prefixes.length) {
        segments = _normaliseSegments(opts.prefixes, Number.isInteger(opts.cidr) ? opts.cidr : LAN_CIDR_DEFAULT);
    } else {
        segments = listSegments({ enabledOnly: true });
        if (!segments.length) {
            // First boot: auto-discover and persist.
            await discoverSegments();
            segments = listSegments({ enabledOnly: true });
        }
        // Incremental: skip segments that are not yet due.
        //
        // Without this, every hourly tick re-walked every enabled /16
        // from byte one — the same immutable ranges over and over, at 64
        // probes in flight, to rediscover the same 40 servers every hour.
        // `last_scanned_at` and `scan_interval_ms` have both been in the
        // schema since the table was created; nothing ever read them.
        //
        // Explicit opts.segments / opts.prefixes deliberately bypass this
        // filter. The user named those ranges, so quietly skipping them
        // would make a "scan" report zero work while looking successful.
        if (incremental) {
            const nowTs = Date.now();
            const before = segments.length;
            const due = segments.filter((seg) => {
                if (!seg || !seg.id) return true;                       // unsaved range: nothing to compare against
                const last = Number(seg.last_scanned_at) || 0;
                if (!last) return true;                                 // never scanned
                const intervalMs = Number(seg.scan_interval_ms) || REFRESH_INTERVAL_MS;
                return last + intervalMs <= nowTs;
            });
            if (due.length < before) {
                ConcurrentLog.info('AUTODISC',
                    `Incremental LAN: ${before - due.length}/${before} segment(s) not yet due, scanning ${due.length}`);
            }
            segments = due;
        }
    }

    // Every range is checked for the two things that make a LAN scan a
    // LAN scan rather than an attack: it is small, and it is ours.
    //
    // Placed after the whole resolution chain and not inside the table
    // branch, because the branch that used to hold it is the one an
    // automatic tick takes. opts.prefixes and opts.segments come from the
    // HTTP body -- the path someone outside this process is actually on --
    // and scoping the check to table-derived segments would have left that
    // path completely open.
    //
    // The whole pass is refused rather than the offending range dropped:
    // dropping it quietly is how a /8 sits in a config for months while the
    // UI reports "LAN discovery: active".
    {
        const violations = [];
        for (const seg of segments) {
            const size = checkCidrSize(seg.cidr);
            if (!size.ok) {
                violations.push(`${seg.prefix}/${seg.cidr}: ${size.error}`);
                continue;
            }
            const cidr = segmentToCidr(seg.prefix, seg.cidr);
            const net = cidr ? parseCidr(cidr) : null;
            if (!net) {
                violations.push(`${seg.prefix}/${seg.cidr}: not a usable IPv4 range`);
            } else if (!isPrivateTarget(net.networkIp)) {
                violations.push(`${seg.prefix}/${seg.cidr} (${net.networkIp}): not a private address range`);
            }
        }
        if (violations.length) {
            const msg = `Refusing LAN scan: ${violations.join('; ')}`;
            ConcurrentLog.warn('AUTODISC', msg);
            // Recorded, not just logged to console. "A scan was requested
            // against a public range and this process declined" is the exact
            // line a network owner asks about, and the console buffer is not
            // an audit trail.
            try {
                eventLog('lan.scan.refused', msg, { operator, violations });
            } catch (e) {
                ConcurrentLog.warn('AUTODISC', `Could not write lan.scan.refused audit record: ${e.message}`);
            }
            return { skipped: true, reason: 'range_not_permitted', error: msg, violations };
        }
    }

    // Count total IPs across all segments for progress reporting.
    let totalRequested = 0;
    for (const seg of segments) {
        const hostBits = 32 - seg.cidr;
        totalRequested += hostBits >= 32 ? 1 : (1 << hostBits);
    }

    _lanProgress = {
        scanning: true,
        startedAt: Date.now(),
        finishedAt: 0,
        total: totalRequested,
        totalRequested,
        truncated: false,
        done: 0,
        found: 0,
        // Batches given up on by _probeBatchBounded. Surfaced next to
        // the progress bar: a non-zero value means part of the range
        // was unreachable and passed over, not that the scan failed.
        skippedBatches: 0,
        // Segments the IP deny list removed from this pass, with the rule
        // that did it. Surfaced in the UI so "it found nothing" can be
        // distinguished from "it was told not to look here".
        skippedSegments: [],
        result: null,
        error: null,
        currentPrefix: segments.map(s => `${s.prefix}/${s.cidr}`).join(','),
        currentIface: (ifaces.find(i => i.prefix === segments[0]?.prefix) || {}).name || '',
        currentSegment: segments[0] || null,
        lastHosts: [],
        discoveredUrls: []
    };

    // Held in a local rather than read back off _lanProgress at the end:
    // that object is reassigned wholesale by the next pass, and a long scan
    // finishing after a restart would otherwise measure its duration against
    // a different scan's start time.
    const startedAt = _lanProgress.startedAt;

    // Audit. A record of who probed which addresses, when, and how hard --
    // written before the first packet, not only at the end, because a pass
    // that is killed halfway (process restart, a wedged socket pool) would
    // otherwise leave no trace that it happened at all. `lan.scan.finish`
    // carries the outcome and can be joined to this on the start time.
    try {
        eventLog('lan.scan.start',
            `LAN probe by ${operator}: ${segments.length} range(s) ${segments.map(s => `${s.prefix}/${s.cidr}`).join(',')}, ` +
            `${ports.length} port(s), ${totalRequested} address(es), ${perIpDelayMs}ms per address`,
            { operator, segments, ports, portCount: ports.length, addresses: totalRequested, perIpDelayMs, authorized: true }
        );
    } catch (e) {
        // The scan is already authorised and requested; failing to write
        // the log is not a reason to skip the work, but it is loud.
        ConcurrentLog.warn('AUTODISC', `Could not write lan.scan.start audit record: ${e.message}`);
    }

    const found = [];
    const discoveredUrls = [];
    let doneCount = 0;
    // Per-segment partial-overlap predicate, rebuilt for each range and
    // null when that range has no overlap. Declared out here so the loop
    // body can clear it between segments instead of it leaking from one
    // range into the next.
    let _partialDeny = null;
    // Both the UI and the advanced-probe window read `found`, so it is
    // capped at LAN_MAX_HOSTS. The uncapped tally is kept separately in
    // foundTotal: the cap is about not holding a /16's worth of results
    // in memory, not about under-reporting what we actually saw.
    let foundTotal = 0;
    const collectFound = (entry) => {
        foundTotal++;
        _lanProgress.foundTotal = foundTotal;
        if (found.length >= LAN_MAX_HOSTS) return;
        found.push(entry);
        _lanProgress.found = found.length;
        _lanProgress.lastHosts = [entry, ..._lanProgress.lastHosts].slice(0, 20);
        discoveredUrls.push({
            url: entry.url,
            type: 'root',
            title: entry.title || null,
            status: entry.status,
            source: 'tcp-probe',
            ip: entry.ip,
            port: entry.port,
            scheme: entry.scheme
        });
    };

    // Stream each segment in batches.
    for (const seg of segments) {
        _lanProgress.currentSegment = seg;
        // Re-resolved per segment, because the label names the range
        // being walked right now. It used to be resolved once for the
        // first segment and never touched again, so the UI read "en0"
        // for the whole pass -- which looks like a hang on the opening
        // range when it is really the fourth that went quiet.
        _lanProgress.currentIface = (ifaces.find(i => i.prefix === seg.prefix) || {}).name || '';

        // Deny list, at the range level and BEFORE the generator is
        // pulled. This is the only interception point that costs zero
        // packets: every other one is a decision taken after at least a
        // connection exists. A rule that overlaps this range removes it
        // wholesale, so no SYN is sent to any address in it at all.
        //
        // Partial overlap matters: a /16 containing one blocked /24 still
        // has 255 usable subnets, and dropping the whole /16 because one
        // /24 is ruled out would deny far more than the user asked for.
        // So only full containment skips; otherwise the per-address check
        // below handles the holes.
        // segmentToCidr(), not a string join: a stored prefix of
        // "192.168.1" joined with "/24" is not a parseable CIDR, parseCidr
        // returns null, null reads as "no overlap", and the range gets
        // scanned anyway -- with no error anywhere to show why.
        const segCidr = segmentToCidr(seg.prefix, seg.cidr);
        if (!segCidr) {
            ConcurrentLog.warn('AUTODISC',
                `Cannot name LAN segment ${seg.prefix}/${seg.cidr} as a CIDR; denying it blind rather than scanning past the rule`);
            _lanProgress.skippedSegments.push({
                segment: `${seg.prefix}/${seg.cidr}`,
                reason: 'unparsable_segment'
            });
            _partialDeny = null;
            // Same bookkeeping as the fully-denied branch below: the
            // pass total was computed from every segment including this
            // one, so leaving it uncounted strands the progress bar under
            // 100% for a range we deliberately refused to touch.
            const hb = 32 - seg.cidr;
            doneCount += hb >= 32 ? 1 : (1 << hb);
            _lanProgress.done = doneCount;
            continue;
        }
        const overlapping = findCidrOverlap(segCidr);
        if (overlapping.length) {
            const segRange = parseCidr(segCidr);
            const fullyCovered = overlapping.some(r => {
                const rule = parseCidr(r.cidr);
                // A rule covers this segment when the segment's first
                // and last addresses both fall inside it.
                return rule && segRange
                    && rule.networkInt <= segRange.networkInt
                    && rule.broadcastInt >= segRange.broadcastInt;
            });
            if (fullyCovered) {
                const ids = overlapping.map(r => r.cidr).join(', ');
                ConcurrentLog.info('AUTODISC', `Skipping LAN segment ${segCidr}: covered by IP deny list (${ids})`);
                _lanProgress.skippedSegments.push({ segment: segCidr, reason: 'ip_blacklisted', rules: ids });
                // Count the whole range as done so the progress bar
                // still reaches its total and the pass does not look
                // like it stalled on a segment it refused to walk.
                const hostBits = 32 - seg.cidr;
                const size = hostBits >= 32 ? 1 : (1 << hostBits);
                doneCount += size;
                _lanProgress.done = doneCount;
                // Deliberately NOT markSegmentScanned() here. The
                // interval bookkeeping is about when the range was last
                // walked; this one was not walked at all, so recording a
                // scan time would delay a legitimate rescan if the rule
                // is later removed.
                continue;
            }
            // Partial overlap: keep walking, but skip the covered
            // addresses so we do not spend packets on them.
            const rules = overlapping
                .map(r => parseCidr(r.cidr))
                .filter(Boolean)
                .map(r => [r.networkInt, r.broadcastInt]);
            const deniedInt = ip => {
                const n = ipToInt(ip);
                return n !== null && rules.some(([lo, hi]) => n >= lo && n <= hi);
            };
            ConcurrentLog.info('AUTODISC',
                `LAN segment ${segCidr} partly covered by IP deny list; skipping the denied addresses only`);
            _lanProgress.skippedSegments.push({
                segment: segCidr,
                reason: 'ip_blacklisted_partial',
                rules: overlapping.map(r => r.cidr).join(', ')
            });
            _partialDeny = deniedInt;
        } else {
            _partialDeny = null;
        }

        const gen = _expandCidrGen(seg.prefix, seg.cidr);
        let batch = [];
        let segFound = 0;
        let segDenied = 0;
        for (const ip of gen) {
            if (_partialDeny && _partialDeny(ip)) { segDenied++; continue; }
            batch.push(ip);
            if (batch.length >= LAN_BATCH_SIZE) {
                const n = await _probeBatchBounded(batch, ports, frontier, collectFound, batchTimeoutMs, perIpDelayMs);
                segFound += n;
                doneCount += batch.length;
                _lanProgress.done = doneCount;
                batch = [];
                // Brief pause between batches so a /8 scan doesn't
                // saturate the network for minutes on end.
                await new Promise(r => setTimeout(r, 1000));
            }
        }
        if (batch.length) {
            const n = await _probeBatchBounded(batch, ports, frontier, collectFound, batchTimeoutMs, perIpDelayMs);
            segFound += n;
            doneCount += batch.length;
            _lanProgress.done = doneCount;
        }
        // Persist segment scan metadata.
        if (seg.id) {
            markSegmentScanned(seg.id, segFound);
        }
        if (segDenied) {
            ConcurrentLog.info('AUTODISC',
                `LAN segment ${segCidr}: ${segDenied} address(es) skipped by the IP deny list`);
        }
    }

    // ---- Advanced probes per discovered server ----
    // We run these sequentially so they don't trample each other on
    // small LANs. The per-server budget is ~5 s; the whole pass should
    // finish in <30 s for a typical /24 of 10 hosts.
    let vhostCount = 0, hiddenCount = 0, linkCount = 0;
    // Rotating window rather than a permanent head cut. `found` itself
    // stays capped (see collectFound), but *which* entries get the
    // expensive treatment changes on every pass and the cursor wraps, so
    // over a few hours every discovered server is vhost-fuzzed, dir-busted
    // and link-harvested at least once instead of the same 64 forever.
    const advBatch = Math.max(1, Math.min(advancedBatch, LAN_MAX_HOSTS));
    const advWindow = [];
    if (found.length) {
        if (_advancedCursor >= found.length) _advancedCursor = 0;   // wrap
        // Bounded by what is *left* of the list, not by the length of
        // the list. Capping at found.length reads as the obvious thing
        // to do and is wrong: with 40 hosts and a batch of 16 the second
        // pass starts at 32, so 16 more entries run off the end and
        // advWindow collects 8 `undefined`s -- which then explode on
        // `host.url` in the loop below. Any host count that is not a
        // multiple of the batch hits this, which is nearly all of them.
        // A short final pass costs nothing: the cursor still wraps and
        // the next tick starts over at 0.
        const take = Math.min(advBatch, found.length - _advancedCursor);
        for (let i = 0; i < take; i++) advWindow.push(found[_advancedCursor + i]);
        _advancedCursor += take;
        if (_advancedCursor >= found.length) _advancedCursor = 0;
    }
    if (found.length > advWindow.length) {
        ConcurrentLog.info('AUTODISC',
            `Advanced-probe window: ${advWindow.length}/${found.length} hosts this pass, cursor at ${_advancedCursor}/${found.length}`);
    }
    for (const host of advWindow) {
        const baseUrl = host.url;
        const scheme = host.scheme || 'http';
        const [vhosts, dirs, links] = await Promise.all([
            vhostEnabled ? scanVHosts(host.ip, host.port, { scheme }).catch((e) => {
                ConcurrentLog.warn('AUTODISC', `vhost scan failed for ${host.ip}:${host.port}: ${e.message}`);
                return { candidates: [] };
            }) : Promise.resolve({ candidates: [] }),
            dirBustEnabled ? bustDirectory(baseUrl).catch((e) => {
                ConcurrentLog.warn('AUTODISC', `dir bust failed for ${baseUrl}: ${e.message}`);
                return { found: [] };
            }) : Promise.resolve({ found: [] }),
            linkHarvestEnabled ? harvestLinks(baseUrl).catch((e) => {
                ConcurrentLog.warn('AUTODISC', `link harvest failed for ${baseUrl}: ${e.message}`);
                return { entries: [] };
            }) : Promise.resolve({ entries: [] })
        ]);
        // Convert VHost candidates into discoveredUrls entries.
        for (const c of (vhosts.candidates || [])) {
            if (!c || !c.sampleUrl) continue;
            discoveredUrls.push({
                url: c.sampleUrl,
                type: 'vhost',
                title: c.title || null,
                status: c.status || 0,
                source: `vhost-fuzz:${c.hostHeader}`,
                ip: host.ip,
                port: host.port,
                scheme
            });
            vhostCount++;
            // Enqueue vhost URLs into the frontier.
            frontier.enqueue(c.sampleUrl, {
                discoveredVia: 'vhost',
                priority: 60,
                depth: 0
            });
        }
        for (const d of (dirs.found || [])) {
            discoveredUrls.push({
                url: d.url,
                type: d.path && /(\.git|\.env|backup|\.sql|\.bak)/i.test(d.path) ? 'hidden-sensitive' : 'hidden',
                title: d.title || null,
                status: d.status || 0,
                source: `dir-bust:${d.path}`,
                ip: host.ip,
                port: host.port,
                scheme
            });
            hiddenCount++;
            frontier.enqueue(d.url, {
                discoveredVia: 'dir-bust',
                priority: 70,
                depth: 0
            });
        }
        for (const l of (links.entries || [])) {
            discoveredUrls.push({
                url: l.url,
                type: 'link',
                title: null,
                status: 0,
                source: l.source || 'link-harvest',
                ip: host.ip,
                port: host.port,
                scheme
            });
            linkCount++;
            frontier.enqueue(l.url, {
                discoveredVia: 'link',
                priority: 50,
                depth: 1
            });
        }
        _lanProgress.discoveredUrls = discoveredUrls.slice();
    }

    _lanProgress.scanning = false;
    _lanProgress.finishedAt = Date.now();
    _lanProgress.found = found.length;
    _lanProgress.foundTotal = foundTotal;
    ConcurrentLog.info('AUTODISC',
        `LAN scan complete: ${foundTotal} HTTP endpoints found (${found.length} retained for probing) ` +
        `from ${segments.map(s => `${s.prefix}/${s.cidr}`).join(',')} (scanned ${doneCount} IPs); ` +
        `discovered ${discoveredUrls.length} URLs (vhosts=${vhostCount}, hidden=${hiddenCount}, links=${linkCount})` +
        `${autoQueue ? '' : ' [autoQueue off]'}`
    );
    const result = {
        skipped: false,
        total: doneCount,
        totalRequested,
        found: found.slice(),
        foundTotal,
        // True when incremental filtering left nothing due this pass. The
        // caller gets a clean "already covered" answer instead of an
        // error, and the segment cursors are still advanced so the next
        // tick does the work.
        incrementalSkip: incremental && segments.length === 0,
        discovered: discoveredUrls,
        vhostCandidates: vhostCount,
        hiddenPaths: hiddenCount,
        harvestedLinks: linkCount,
        // How much of the requested range was given up on because it did
        // not answer in time. Zero on a healthy network; non-zero is a
        // partial pass, not a failure, and the UI says so rather than
        // letting a low `found` look like a dead segment.
        skippedBatches: _lanProgress.skippedBatches || 0,
        // Copied out of the progress object for the same reason
        // skippedBatches is: a caller holding the result -- the onDone hook
        // that queues a crawl, a runAutoDiscovery tick -- should not have to
        // also read live progress to find out which ranges it was told not
        // to touch.
        skippedSegments: (_lanProgress.skippedSegments || []).slice(),
        truncated: false,
        segments: segments.map(s => ({ prefix: s.prefix, cidr: s.cidr }))
    };
    // Publish the outcome on the progress object as well as returning it.
    // startLanScan runs the pass detached, so a scan kicked off from the
    // UI finishes after that request was answered and the client is
    // polling instead; /status is then the only place an answer can come
    // from. `discovered` stays out — it is unbounded and already served
    // complete by GET /api/autodiscovery/discovered.
    const { discovered: _discovered, ...outcome } = result;
    _lanProgress.result = outcome;

    // Second half of the audit pair. Reports what was actually touched
    // rather than what was asked for: `doneCount` is short of
    // `totalRequested` whenever a deny-list rule removed a range or the
    // incremental filter deferred one, and a compliance record that
    // repeated the request would be describing a scan that did not happen.
    try {
        eventLog('lan.scan.finish',
            `LAN probe by ${operator} finished: scanned ${doneCount}/${totalRequested} address(es) on ${ports.length} port(s), ` +
            `${foundTotal} endpoint(s) found, ${_lanProgress.skippedBatches || 0} batch(es) timed out, ` +
            `${(_lanProgress.skippedSegments || []).length} range(s) denied`,
            {
                operator,
                ports,
                portCount: ports.length,
                scanned: doneCount,
                requested: totalRequested,
                found: foundTotal,
                skippedBatches: _lanProgress.skippedBatches || 0,
                skippedSegments: _lanProgress.skippedSegments || [],
                durationMs: _lanProgress.finishedAt - startedAt
            }
        );
    } catch (e) {
        ConcurrentLog.warn('AUTODISC', `Could not write lan.scan.finish audit record: ${e.message}`);
    }

    return result;
}

/**
 * Start a LAN scan without waiting for it.
 *
 * A pass over a real LAN is minutes of work: the default 15 probe ports
 * across a few thousand addresses at 64-way concurrency runs to roughly
 * a quarter of an hour. This used to be awaited inside the request
 * handler, so the client hit its own 60 s axios timeout while the server
 * kept going — the UI showed a dead progress bar and a timeout error for
 * a scan that was in fact still progressing.
 *
 * Returns as soon as the pass is launched. The caller learns how it went
 * by polling GET /api/autodiscovery/status, which carries `lan.scanning`
 * while it runs and `lan.result` once it is done.
 *
 * @param {object} [opts]  passed through to scanLanOnly
 * @param {(result: object) => object|null} [onDone]
 *        Called with the finished result; whatever it returns is merged
 *        into the progress object (the route uses it to publish a
 *        crawlId). Runs after the scan, so it may block on its own.
 * @returns {{started: boolean, skipped?: boolean, reason?: string, progress?: object}}
 */
export function startLanScan(opts = {}, onDone) {
    if (_lanScanTask) {
        return {
            started: false,
            skipped: true,
            reason: 'scan-in-progress',
            progress: { ..._lanProgress }
        };
    }
    // Claim the slot synchronously, before the first await inside the
    // task body — see the note on _lanScanTask.
    _lanScanTask = (async () => {
        try {
            const result = await scanLanOnly(opts);
            if (result.skipped) {
                // Publish the refusal. scanLanOnly returns `skipped` before
                // it replaces _lanProgress, so without this the polling
                // client keeps reading whatever the last completed pass put
                // there -- a UI that asked for a scan, was told it started,
                // and then renders yesterday's result is worse than one that
                // renders an error.
                _lanProgress.result = result;
                return result;
            }
            const patch = onDone ? onDone(result) : null;
            if (patch) Object.assign(_lanProgress, patch);
            return result;
        } catch (e) {
            // scanLanOnly owns the happy path; this is the only thing
            // that clears the flag when it dies part-way. Without it a
            // throw would leave lan.scanning true forever and every later
            // request would be told a scan is in progress.
            _lanProgress.scanning = false;
            _lanProgress.error = e.message;
            ConcurrentLog.warn('AUTODISC', `Background LAN scan failed: ${e.message}`);
            return { skipped: false, error: e.message };
        } finally {
            _lanScanTask = null;
        }
    })();
    return { started: true, skipped: false };
}

/**
 * True while a LAN pass is running. Cheap enough for a route handler to
 * use instead of a second look at the progress object.
 */
export function isLanScanning() {
    return !!_lanScanTask || !!_lanProgress.scanning;
}

/**
 * Return the most recent discovered-URL list. Backed by the same
 * module-level _lanProgress the scan writes to, so successive scans
 * just overwrite it. The frontend polls this via
 * GET /api/autodiscovery/discovered.
 */
export function getDiscoveredUrls() {
    return Array.isArray(_lanProgress.discoveredUrls) ? _lanProgress.discoveredUrls : [];
}

/**
 * Resolve the current auto-discovery config. We always read from
 * ServerSwitch / yacy.conf so that toggles saved via
 * POST /api/autodiscovery/config take effect on the next tick
 * (no restart required).
 */
function _resolveOptions(fallback = {}) {
    try {
        const sb = getServerSwitch();
        // enableLan is what lets the periodic tick reach scanLanOnly at all
        // -- with it false the scheduler sweeps sitemaps and APIs but never
        // the LAN, so "auto-discovery" silently meant "not my network".
        //
        // The old behaviour keyed it entirely off a hidden boolean
        // (autodiscovery.lanProbe, default 'false') that no UI path flipped,
        // so the LAN channel was effectively always off. It is now tri-state:
        //   * 'true'   -> explicit on (honours the UI switch),
        //   * 'false'  -> explicit off (honours a deliberate turn-off, so the
        //                 UI switch can never snap back on after being clicked
        //                 off while a segment happens to be enabled),
        //   * unset    -> derive: on when the operator has authorised active
        //                 probing AND at least one LAN segment is enabled.
        // The derive branch is the real "linkage": a machine pointed at its
        // own network and told probing is allowed discovers it automatically,
        // with no separate hidden switch to remember. The authorization gate
        // (evaluateScanRequest) is still re-checked inside scanLanOnly, so
        // this only decides *whether to try*, never whether an unauthorised
        // scan runs.
        const lanProbeFlag = String(sb.getConfig('autodiscovery.lanProbe', '') || '').trim();
        let lanAuthorized = false;
        try {
            lanAuthorized = sb.getConfig(AUTH_CONFIG_KEY, 'false') === 'true';
        } catch (_) { /* switch not ready -> treat as not authorised */ }
        let hasEnabledSegment = false;
        try {
            hasEnabledSegment = listSegments({ enabledOnly: true }).length > 0;
        } catch (_) { /* lan_segments not created yet -> nothing enabled */ }
        const enableLan = lanProbeFlag === 'true'
            ? true
            : lanProbeFlag === 'false'
                ? false
                : (lanAuthorized && hasEnabledSegment);
        const cfg = {
            sitemapRoots: (sb.getConfig('autodiscovery.sitemapRoots', '') || '')
                .split(',').map(s => s.trim()).filter(Boolean),
            enableLan,
            enableRecrawl: sb.getConfig('autodiscovery.recrawl', 'true') !== 'false',
            lanProbe: {
                https: sb.getConfig('autodiscovery.lanProbe.https', 'true') === 'true',
                vhostFuzzing: sb.getConfig('autodiscovery.lanProbe.vhostFuzzing', 'true') === 'true',
                directoryBusting: sb.getConfig('autodiscovery.lanProbe.directoryBusting', 'true') === 'true',
                linkHarvesting: sb.getConfig('autodiscovery.lanProbe.linkHarvesting', 'true') === 'true',
                ports: (sb.getConfig('autodiscovery.lanProbe.ports', '') || '')
                    .split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite),
                crawlDepth: parseInt(sb.getConfig('autodiscovery.lanProbe.crawlDepth', '3'), 10) || 3,
                maxPagesPerHost: parseInt(sb.getConfig('autodiscovery.lanProbe.maxPagesPerHost', '200'), 10) || 200,
                autoQueue: sb.getConfig('autodiscovery.lanProbe.autoQueue', 'false') === 'true',
                // Consumed by scanLanOnly, which used to be called with an
                // empty object and therefore never saw any of these.
                incremental: sb.getConfig('autodiscovery.explore.incrementalLan', 'true') !== 'false',
                advancedBatch: parseInt(sb.getConfig('autodiscovery.explore.lanAdvancedBatch', '16'), 10) || DEFAULT_ADVANCED_BATCH
            },
            // The Phase 1/3 surface, gathered in one place so
            // GET /api/autodiscovery/config reports the whole explore
            // model rather than a subset. Defaults here mirror the
            // constants at the top of Frontier.js — that file is the
            // authority, and setExploreConfig() pushes these values into
            // its in-memory cache on every call.
            explore: {
                enabled: sb.getConfig('autodiscovery.explore.enabled', 'true') !== 'false',
                mdns: sb.getConfig('autodiscovery.explore.mdns', 'true') !== 'false',
                siteBudgetNew: parseInt(sb.getConfig('autodiscovery.explore.siteBudgetNew', '30'), 10) || 30,
                siteBudgetMature: parseInt(sb.getConfig('autodiscovery.explore.siteBudgetMature', '500'), 10) || 500,
                roundMs: parseInt(sb.getConfig('autodiscovery.explore.roundMs', '600000'), 10) || 600000,
                starvationBoost: parseInt(sb.getConfig('autodiscovery.explore.starvationBoost', '15'), 10) || 15,
                                // 0 is a real value here (cap disabled), so this cannot
                                // use the `|| default` idiom the others rely on.
                                maxPendingUrls: Math.max(0, parseInt(sb.getConfig('autodiscovery.explore.maxPendingUrls', '2000000'), 10) || 0),
                crossHostSeed: sb.getConfig('autodiscovery.explore.crossHostSeed', 'true') !== 'false',
                crossHostLinksPerPage: parseInt(sb.getConfig('autodiscovery.explore.crossHostLinksPerPage', '50'), 10) || 50,
                incrementalLan: sb.getConfig('autodiscovery.explore.incrementalLan', 'true') !== 'false',
                lanAdvancedBatch: parseInt(sb.getConfig('autodiscovery.explore.lanAdvancedBatch', '16'), 10) || DEFAULT_ADVANCED_BATCH,
                knownHostLimit: parseInt(sb.getConfig('autodiscovery.explore.knownHostLimit', '200'), 10) || 200
            }
        };
        // Hand the budget knobs to the Frontier so a hot config change
        // applies to the next claim instead of after a restart.
        try {
            const frontier = getFrontier();
            if (frontier && typeof frontier.setExploreConfig === 'function') {
                frontier.setExploreConfig({
                    siteBudgetNew: cfg.explore.siteBudgetNew,
                    siteBudgetMature: cfg.explore.siteBudgetMature,
                    starvationBoost: cfg.explore.starvationBoost,
                                        maxPendingUrls: cfg.explore.maxPendingUrls
                });
            }
        } catch (_) { /* frontier not up yet — it will pick the values up next call */ }
        return cfg;
    } catch (_) {
        return fallback;
    }
}

/**
 * Run a single auto-discovery tick. Called once at startup, then
 * every REFRESH_INTERVAL_MS.
 */
export async function runAutoDiscovery(options = {}) {
    // Operator pause: skip the whole tick but leave the timer armed so
    // resume takes effect on the next scheduled fire (no restart needed).
    //
    // `force` is the escape hatch for the manual "Scan now" button. The kill
    // switch is on the *scheduler*, not on discovery itself -- without this,
    // pausing turned the manual trigger into a no-op that still answered 200,
    // which reads as "the button is broken" rather than "the scheduler is
    // paused". The interval path never passes it.
    if (_paused && !options.force) return _status;
    if (!options.force && Date.now() - _lastTick < 5 * 60 * 1000) {
        return _status;
    }
    _lastTick = Date.now();
    _status.lastTick = _lastTick;
    // enableLan is always taken from the live resolver, never from the
    // caller's snapshot: it is derived (explicit toggle OR authorised + an
    // enabled segment) and re-read every tick so a config change applies
    // without a restart. The boot/scheduler options seed it from a stale raw
    // read that would otherwise pin the derived value back to `false`.
    const resolved = _resolveOptions();
    _activeOptions = { ...resolved, ...options, enableLan: resolved.enableLan };
    const { sitemapRoots, enableLan, enableRecrawl } = _activeOptions;
    const explore = _activeOptions.explore || {};
    const exploreEnabled = explore.enabled !== false;
    const mdnsEnabled = explore.mdns !== false;
    const frontier = getFrontier();
    let queuedAny = false;

    // The order of the four channels below is not arbitrary.
    //
    // It used to be sitemap → LAN → API, which meant a site the LAN
    // scan had just found could not be sitemap-probed or API-probed
    // until the *next* tick — an hour later. And knownHosts was
    // computed up front, before LAN ran, so it could not include this
    // tick's finds even in principle.
    //
    // mDNS → LAN → sitemap → API fixes both: the two channels that
    // *find* hosts run first, the host list is read after them, and the
    // two channels that *deepen* a host run second against a list that
    // already contains everything found moments ago. mDNS leads because
    // it is by far the cheapest (one child process, no packets of our
    // own) and it is the only channel that returns names.

    // ---- 1. mDNS / Bonjour — hostnames we would never sweep for ----
    _mdnsLast = null;
    if (exploreEnabled && mdnsEnabled) {
        try {
            _mdnsLast = await discoverMdnsSites(frontier, { types: undefined });
            _status.mdnsServices = _mdnsLast.services;
            queuedAny = queuedAny || _mdnsLast.enqueued > 0;
            if (_mdnsLast.services) {
                ConcurrentLog.info('AUTODISC',
                    `mDNS: ${_mdnsLast.services} service(s), ${_mdnsLast.registered} host(s) registered, ${_mdnsLast.enqueued} enqueued`);
            }
        } catch (e) {
            // A discovery channel that fails must never abort the tick.
            _status.errors++;
            ConcurrentLog.warn('AUTODISC', `mDNS browse failed: ${e.message}`);
        }
    }

    // ---- 2. LAN probe (only when explicitly enabled) ----
    if (enableLan) {
        try {
            // Was `scanLanOnly({})` — an empty object, which meant every
            // resolved option (vhost fuzzing, dir bust, link harvesting,
            // https, ports, autoQueue) came from yacy.conf and the
            // per-call values parsed by _resolveOptions were dropped on
            // the floor. The scheduled tick now actually honours them.
            const result = await scanLanOnly(_activeOptions.lanProbe || {});
            _status.lanHosts = result.foundTotal ?? (result.found?.length || 0);
            _status.lanIncrementalSkip = !!result.incrementalSkip;
            queuedAny = queuedAny || _status.lanHosts > 0;
        } catch (e) {
            _status.errors++;
            ConcurrentLog.warn('AUTODISC', `LAN probe failed: ${e.message}`);
        }
    }

    // The host list is read *after* mDNS and LAN so that sites
    // discovered seconds ago are sitemap- and API-probed in this very
    // tick rather than an hour later.
    //
    // This used to be `SELECT DISTINCT host FROM urls ... LIMIT 20`, and
    // that is a cold-start deadlock in both directions: on a fresh
    // install `urls` is empty, so nothing is ever probed; and a host only
    // appears in `urls` *after* it has been crawled, so a site found by
    // LAN scan or mDNS could not reach the sitemap/API channels until some
    // other channel had already crawled it. `sites` is the right source —
    // every host ever enqueued is a row there from the first second, and
    // it is the same table the scheduler budgets against.
    //
    // The limit was also hardcoded to 20, i.e. at most 20 hosts per hour
    // across the entire LAN got a sitemap probe.
    const knownHostLimit = explore.knownHostLimit || 200;
    const knownHosts = (() => {
        try {
            const db = getDB();
            return db.prepare(`
                SELECT host FROM sites
                WHERE status = 'active' AND host IS NOT NULL AND host <> ''
                ORDER BY last_seen DESC
                LIMIT ?
            `).all(knownHostLimit).map(r => r.host);
        } catch (_) {
            // DB opened before the sites table existed. Fall back to the
            // old source rather than reporting "no known hosts" and
            // silently doing nothing this tick.
            try {
                const db = getDB();
                return db.prepare('SELECT DISTINCT host FROM urls WHERE host IS NOT NULL LIMIT ?')
                    .all(knownHostLimit).map(r => r.host);
            } catch (_) { return []; }
        }
    })();

    // ---- 3. Sitemap discovery ----
    if (Array.isArray(sitemapRoots) && sitemapRoots.length) {
        for (const root of sitemapRoots) {
            try {
                const res = await discoverSitemaps(root);
                _status.sitemapUrls += res.enqueued;
                queuedAny = queuedAny || res.enqueued > 0;
            } catch (e) {
                _status.errors++;
                ConcurrentLog.warn('AUTODISC', `sitemap ${root}: ${e.message}`);
            }
        }
    }
    // Also probe sitemaps on every site we know about.
    for (const host of knownHosts) {
        try {
            const res = await discoverSitemaps(`http://${host}`);
            _status.sitemapUrls += res.enqueued;
            queuedAny = queuedAny || res.enqueued > 0;
        } catch (e) {
            _status.errors++;
        }
    }

    // ---- 4. API discovery on known hosts ----
    for (const host of knownHosts) {
        try {
            const res = await discoverApiEndpoints(`http://${host}`);
            queuedAny = queuedAny || res.enqueued > 0;
        } catch (e) {
            _status.errors++;
        }
    }

    // ---- 5. Re-crawl stale URLs from our own index ----
    // The RecrawlScheduler handles this continuously; we just log
    // the current frontier stats here so the UI can show them.
    if (enableRecrawl) {
        const stats = frontier.stats({ extended: false });
        _status.recrawledUrls = stats.byState.done || 0;
    }

    if (queuedAny) {
        ConcurrentLog.config('AUTODISC', `Auto-discovery tick complete: mdns=${_status.mdnsServices}, lan=${_status.lanHosts}, sitemap=${_status.sitemapUrls}, recrawl=${_status.recrawledUrls}`);
    }
    return _status;
}

export function startAutoDiscovery(options = {}) {
    _activeOptions = {
        sitemapRoots: Array.isArray(options.sitemapRoots) ? options.sitemapRoots : [],
        enableLan: !!options.enableLan,
        enableRecrawl: options.enableRecrawl !== false
    };
    if (_timer) return;
    // First tick after a short delay so the rest of the boot can
    // settle (DB, switchboard, etc.) before we start hitting the
    // network.
    setTimeout(() => {
        runAutoDiscovery(_activeOptions).catch(err => ConcurrentLog.warn('AUTODISC', err.message));
    }, 30 * 1000);
    _timer = setInterval(() => {
        runAutoDiscovery(_activeOptions).catch(err => ConcurrentLog.warn('AUTODISC', err.message));
    }, REFRESH_INTERVAL_MS);
    ConcurrentLog.config('AUTODISC', `Auto-discovery scheduler started (every ${Math.round(REFRESH_INTERVAL_MS / 60000)}m)`);
}

export function stopAutoDiscovery() {
    if (_timer) {
        clearInterval(_timer);
        _timer = null;
    }
}

/**
 * Pause the auto-discovery scheduler without tearing it down. The next
 * scheduled tick returns immediately; in-flight work finishes naturally.
 * Resume is instant because the setInterval is still armed.
 */
export function pauseAutoDiscovery() {
    _paused = true;
    ConcurrentLog.config('AUTODISC', 'Auto-discovery paused by operator');
}

export function resumeAutoDiscovery() {
    _paused = false;
    ConcurrentLog.config('AUTODISC', 'Auto-discovery resumed by operator');
}

export function autoDiscoveryStatus() {
    const frontier = getFrontier();
    // Site-level scheduler view. `throttled` in particular is the number
    // that used to look like a bug: a site is "throttled" when it has
    // spent its page budget for the current round, which is the intended
    // behaviour, not a stall. The UI must render it as such.
    let sites = null;
    try {
        sites = typeof frontier.siteStats === 'function' ? frontier.siteStats() : null;
    } catch (e) {
        sites = { error: e.message };
    }
    return {
        ..._status,
        running: !!_timer && !_paused,
        paused: _paused,
        config: getAutoDiscoveryConfig(),
        frontier: frontier.stats({ extended: false }),
        sites,
        // `running` is always false: the mDNS channel is a one-shot
        // snapshot per tick, not a resident child process. Kept in the
        // shape the UI expects so adding a resident mode later does not
        // change the contract.
        mdns: mdnsStatus(_mdnsLast),
        lan: {
            ..._lanProgress,
            interfaces: listNetworkInterfaces(),
            segments: listSegments({ enabledOnly: false })
        },
        // On the one status endpoint the LAN panel already polls, rather
        // than making the UI discover a second call at the moment it needs
        // to explain why "scan now" came back 403.
        safety: getLanSafetyState()
    };
}

export function getAutoDiscoveryConfig() {
    return { ..._resolveOptions(_activeOptions) };
}
