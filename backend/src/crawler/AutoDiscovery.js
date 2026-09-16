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
import {
    discoverSegments,
    listSegments,
    markSegmentScanned,
    recordLanHost
} from './discovery/LanSegmentDiscovery.js';

// LAN probe tuning. Timeout is deliberately short — the typical LAN host
// either responds to a TCP open within ~100 ms or is dead. Anything past
// 800 ms is usually a network firewall silently swallowing the SYN, so
// we'd rather move on than block the queue.
const PROBE_TIMEOUT_MS = 800;
// Default probe ports. Users can override via
// autodiscovery.lanProbe.ports in yacy.conf.
const DEFAULT_COMMON_PORTS = [80, 443, 8080, 8000, 3000, 5000, 8443, 9000, 8888, 8081, 8082, 9090, 4040, 5601, 32400];
const LAN_CIDR_DEFAULT = 24;
const LAN_MAX_HOSTS = 64;       // hard cap so we don't melt a /16
const LAN_BATCH_SIZE = 1024;    // IPs per streaming batch
const LAN_CONCURRENCY = 64;     // probes in flight at any moment
const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1h

let _timer = null;
let _lastTick = 0;
let _activeOptions = { sitemapRoots: [], enableLan: false, enableRecrawl: true };
let _status = {
    lastTick: 0,
    sitemapUrls: 0,
    lanHosts: 0,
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
    currentPrefix: '',
    currentIface: '',
    currentSegment: null,   // { prefix, cidr } currently being scanned
    lastHosts: [],          // [{ url, ip, port, status, latencyMs }]
    discoveredUrls: []      // [{ url, type, title, status, source, ip, port, scheme }]
};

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
 * Probe a batch of IPs concurrently. Returns the number of live hosts
 * found. Each live host is recorded in lan_hosts and enqueued into the
 * frontier.
 */
async function _probeBatch(ips, ports, frontier, progressCb) {
    const limit = pLimit(LAN_CONCURRENCY);
    let found = 0;
    const tasks = ips.map((host) => limit(async () => {
        for (const port of ports) {
            const scheme = port === 443 ? 'https' : 'http';
            const t0 = Date.now();
            const r = await probeHost(host, port, { scheme, timeoutMs: PROBE_TIMEOUT_MS });
            const latencyMs = Date.now() - t0;
            if (r && r.status >= 200 && r.status < 500) {
                found++;
                const entry = {
                    url: r.url,
                    ip: host,
                    port,
                    scheme: r.scheme || scheme,
                    status: r.status,
                    latencyMs,
                    title: r.title || null,
                    server: r.server || null
                };
                // Persist to lan_hosts so the UI can show "known hosts"
                // across restarts.
                recordLanHost({
                    ip: host,
                    port,
                    scheme: r.scheme || scheme,
                    title: r.title || null,
                    server: r.server || null,
                    status: r.status,
                    latencyMs
                });
                // Enqueue the root URL into the frontier.
                frontier.enqueue(r.url, {
                    discoveredVia: 'lan-scan',
                    priority: 45,
                    depth: 0
                });
                if (progressCb) progressCb(entry);
                return; // don't probe more ports on this host
            }
        }
    }));
    await Promise.all(tasks);
    return found;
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
    const ifaces = listNetworkInterfaces();
    const frontier = getFrontier();

    // Resolve which segments to scan. Priority:
    //   1. Explicit opts.segments (from the UI)
    //   2. Explicit opts.prefixes + opts.cidr (legacy API)
    //   3. All enabled segments from lan_segments table
    //   4. Auto-discover if the table is empty
    let segments = [];
    if (Array.isArray(opts.segments) && opts.segments.length) {
        segments = opts.segments;
    } else if (Array.isArray(opts.prefixes) && opts.prefixes.length) {
        const cidr = Number.isInteger(opts.cidr) ? opts.cidr : LAN_CIDR_DEFAULT;
        segments = opts.prefixes.map(p => ({ prefix: p.trim(), cidr })).filter(s => s.prefix);
    } else {
        segments = listSegments({ enabledOnly: true });
        if (!segments.length) {
            // First boot: auto-discover and persist.
            await discoverSegments();
            segments = listSegments({ enabledOnly: true });
        }
    }

    // Resolve advanced-probe toggles. yacy.conf is the canonical store;
    // per-call opts override it for the manual "scan now" flow.
    let cfg;
    try { cfg = getServerSwitch(); } catch (_) { cfg = null; }
    const cfgBool = (k, dflt) => {
        if (!cfg) return dflt;
        const v = cfg.getConfig(k, dflt ? 'true' : 'false');
        return v === 'true' || v === true;
    };
    const httpsEnabled = opts.https !== undefined ? !!opts.https : cfgBool('autodiscovery.lanProbe.https', true);
    const vhostEnabled = opts.vhostFuzzing !== undefined ? !!opts.vhostFuzzing : cfgBool('autodiscovery.lanProbe.vhostFuzzing', true);
    const dirBustEnabled = opts.directoryBusting !== undefined ? !!opts.directoryBusting : cfgBool('autodiscovery.lanProbe.directoryBusting', true);
    const linkHarvestEnabled = opts.linkHarvesting !== undefined ? !!opts.linkHarvesting : cfgBool('autodiscovery.lanProbe.linkHarvesting', true);
    let ports;
    if (Array.isArray(opts.ports) && opts.ports.length) {
        ports = opts.ports.map(p => parseInt(p, 10)).filter(Number.isFinite);
    } else if (cfg) {
        ports = (cfg.getConfig('autodiscovery.lanProbe.ports', '') || '')
            .split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite);
    }
    if (!ports || !ports.length) ports = DEFAULT_COMMON_PORTS.slice();
    if (httpsEnabled && !ports.includes(443)) ports = [...ports, 443];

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
        currentPrefix: segments.map(s => `${s.prefix}/${s.cidr}`).join(','),
        currentIface: (ifaces.find(i => i.prefix === segments[0]?.prefix) || {}).name || '',
        currentSegment: segments[0] || null,
        lastHosts: [],
        discoveredUrls: []
    };

    const found = [];
    const discoveredUrls = [];
    let doneCount = 0;

    // Stream each segment in batches.
    for (const seg of segments) {
        _lanProgress.currentSegment = seg;
        const gen = _expandCidrGen(seg.prefix, seg.cidr);
        let batch = [];
        let segFound = 0;
        for (const ip of gen) {
            batch.push(ip);
            if (batch.length >= LAN_BATCH_SIZE) {
                const n = await _probeBatch(batch, ports, frontier, (entry) => {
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
                });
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
            const n = await _probeBatch(batch, ports, frontier, (entry) => {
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
            });
            segFound += n;
            doneCount += batch.length;
            _lanProgress.done = doneCount;
        }
        // Persist segment scan metadata.
        if (seg.id) {
            markSegmentScanned(seg.id, segFound);
        }
    }

    // ---- Advanced probes per discovered server ----
    // We run these sequentially so they don't trample each other on
    // small LANs. The per-server budget is ~5 s; the whole pass should
    // finish in <30 s for a typical /24 of 10 hosts.
    let vhostCount = 0, hiddenCount = 0, linkCount = 0;
    for (const host of found.slice(0, LAN_MAX_HOSTS)) {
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
    const capped = found.slice(0, LAN_MAX_HOSTS);
    ConcurrentLog.info('AUTODISC',
        `LAN scan complete: ${found.length} hosts found (capped to ${capped.length}) ` +
        `from ${segments.map(s => `${s.prefix}/${s.cidr}`).join(',')} (scanned ${doneCount} IPs); ` +
        `discovered ${discoveredUrls.length} URLs (vhosts=${vhostCount}, hidden=${hiddenCount}, links=${linkCount})`
    );
    return {
        skipped: false,
        total: doneCount,
        totalRequested,
        found: capped,
        discovered: discoveredUrls,
        vhostCandidates: vhostCount,
        hiddenPaths: hiddenCount,
        harvestedLinks: linkCount,
        truncated: false,
        segments: segments.map(s => ({ prefix: s.prefix, cidr: s.cidr }))
    };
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
        const cfg = {
            sitemapRoots: (sb.getConfig('autodiscovery.sitemapRoots', '') || '')
                .split(',').map(s => s.trim()).filter(Boolean),
            enableLan: sb.getConfig('autodiscovery.lanProbe', 'false') === 'true',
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
                autoQueue: sb.getConfig('autodiscovery.lanProbe.autoQueue', 'false') === 'true'
            }
        };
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
    if (Date.now() - _lastTick < 5 * 60 * 1000) {
        return _status;
    }
    _lastTick = Date.now();
    _status.lastTick = _lastTick;
    _activeOptions = { ..._resolveOptions(), ...options };
    const { sitemapRoots, enableLan, enableRecrawl } = _activeOptions;
    const frontier = getFrontier();
    let queuedAny = false;

    // ---- 1. Sitemap discovery ----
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
    // Also probe sitemaps on hosts we already know about.
    const knownHosts = (() => {
        try {
            const db = getDB();
            return db.prepare('SELECT DISTINCT host FROM urls WHERE host IS NOT NULL LIMIT 20').all().map(r => r.host);
        } catch (_) { return []; }
    })();
    for (const host of knownHosts) {
        try {
            const res = await discoverSitemaps(`http://${host}`);
            _status.sitemapUrls += res.enqueued;
            queuedAny = queuedAny || res.enqueued > 0;
        } catch (e) {
            _status.errors++;
        }
    }

    // ---- 2. LAN probe (only when explicitly enabled) ----
    if (enableLan) {
        try {
            const result = await scanLanOnly({});
            _status.lanHosts = result.found?.length || 0;
            queuedAny = queuedAny || _status.lanHosts > 0;
        } catch (e) {
            _status.errors++;
            ConcurrentLog.warn('AUTODISC', `LAN probe failed: ${e.message}`);
        }
    }

    // ---- 3. API discovery on known hosts ----
    for (const host of knownHosts) {
        try {
            const res = await discoverApiEndpoints(`http://${host}`);
            queuedAny = queuedAny || res.enqueued > 0;
        } catch (e) {
            _status.errors++;
        }
    }

    // ---- 4. Re-crawl stale URLs from our own index ----
    // The RecrawlScheduler handles this continuously; we just log
    // the current frontier stats here so the UI can show them.
    if (enableRecrawl) {
        const stats = frontier.stats();
        _status.recrawledUrls = stats.byState.done || 0;
    }

    if (queuedAny) {
        ConcurrentLog.config('AUTODISC', `Auto-discovery tick complete: sitemap=${_status.sitemapUrls}, lan=${_status.lanHosts}, recrawl=${_status.recrawledUrls}`);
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

export function autoDiscoveryStatus() {
    const frontier = getFrontier();
    return {
        ..._status,
        running: !!_timer,
        config: getAutoDiscoveryConfig(),
        frontier: frontier.stats(),
        lan: {
            ..._lanProgress,
            interfaces: listNetworkInterfaces(),
            segments: listSegments({ enabledOnly: false })
        }
    };
}

export function getAutoDiscoveryConfig() {
    return { ..._resolveOptions(_activeOptions) };
}
