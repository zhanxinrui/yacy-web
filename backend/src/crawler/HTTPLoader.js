// src/crawler/HTTPLoader.js
// HTTP loader for the crawler. Equivalent to net.yacy.crawler.retrieval.HTTPLoader
// Handles GET/HEAD, redirects, gzip/deflate, charset, content-type detection,
// and integrates robots.txt support.
//
// Transport tuning (Mercator-style): a long-lived connection pool plus an
// in-process DNS cache. Both exist for the same reason — a frontier that
// keeps hitting the same 200 hosts should pay for TCP+TLS handshake and DNS
// lookup roughly once, not once per URL. On a recrawl-heavy frontier this is
// the difference between minutes and hours of wall clock.
import axios from 'axios';
import dns from 'dns';
import { Agent } from 'http';
import { Agent as HttpsAgent } from 'https';
import robotsParser from 'robots-parser';
import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';

// ---- Connection pool -------------------------------------------------
// maxSockets is the ceiling on *concurrent* sockets per origin; the old
// 32/8 pair throttled us well below the worker count on multi-host
// frontiers and left idle sockets to be torn down before they could be
// reused. maxTotalSockets caps the whole process so a pathological host
// can't starve the pool for everyone else.
//
// scheduling:'lifo' matters: with the default 'fifo' an idle socket at the
// head of the queue is picked and immediately found half-closed, so the
// request pays a fresh handshake anyway. LIFO keeps the hot socket hot.
const HTTP_POOL_DEFAULTS = {
    maxSockets: 128,
    maxFreeSockets: 32,
    maxTotalSockets: 512,
    keepAliveMsecs: 30000,
    timeout: 30000,
    scheduling: 'lifo'
};

// ---- DNS cache -------------------------------------------------------
// Bounded LRU with a TTL. Entries older than the TTL (or evicted by
// pressure) fall through to a real lookup, so a host that moves is picked
// up within `ttlMs` without ever serving a stale address forever.
const DNS_CACHE_DEFAULTS = {
    max: 4096,
    ttlMs: 5 * 60 * 1000
};

let _httpAgent = null;
let _httpsAgent = null;
let _poolCfg = null;
let _dnsCfg = null;

// Insertion-ordered Map doubling as an LRU: reading an entry re-inserts it
// at the tail, and eviction always drops the head (least recently used).
const _dnsCache = new Map();
let _dnsHits = 0;
let _dnsMisses = 0;

function _num(key, fallback) {
    const raw = process.env[key];
    const n = raw ? parseInt(raw, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function _poolConfig() {
    if (!_poolCfg) {
        _poolCfg = {
            maxSockets: _num('YACY_HTTP_MAX_SOCKETS', HTTP_POOL_DEFAULTS.maxSockets),
            maxFreeSockets: _num('YACY_HTTP_MAX_FREE_SOCKETS', HTTP_POOL_DEFAULTS.maxFreeSockets),
            maxTotalSockets: _num('YACY_HTTP_MAX_TOTAL_SOCKETS', HTTP_POOL_DEFAULTS.maxTotalSockets),
            keepAliveMsecs: HTTP_POOL_DEFAULTS.keepAliveMsecs,
            timeout: HTTP_POOL_DEFAULTS.timeout,
            scheduling: HTTP_POOL_DEFAULTS.scheduling
        };
    }
    return _poolCfg;
}

function _dnsConfig() {
    if (!_dnsCfg) {
        _dnsCfg = {
            max: _num('YACY_DNS_CACHE_MAX', DNS_CACHE_DEFAULTS.max),
            ttlMs: _num('YACY_DNS_CACHE_TTL_MS', DNS_CACHE_DEFAULTS.ttlMs)
        };
    }
    return _dnsCfg;
}

/**
 * Custom socket `lookup` handed to the agents. Node consults this instead
 * of dns.lookup, so a warm host resolves without a syscall.
 *
 * Only successful A/AAAA answers are cached. Failures always go to the
 * resolver so a host that was briefly unreachable recovers immediately
 * rather than after the TTL.
 */
function _cachedLookup(hostname, options, callback) {
    // Node may pass the family as a bare number instead of an options
    // object depending on the socket path, so normalise first.
    const opts = (typeof options === 'number') ? { family: options } : (options || {});
    // `opts.all === true` means the caller wants every address family
    // and will not accept a single {address, family} — don't poison the
    // single-answer cache with that shape.
    const wantsAll = opts.all === true;
    const cfg = _dnsConfig();
    if (!wantsAll) {
        const hit = _dnsCache.get(hostname);
        if (hit && hit.expiresAt > Date.now()) {
            // Refresh recency: delete + set moves the entry to the LRU tail.
            _dnsCache.delete(hostname);
            _dnsCache.set(hostname, hit);
            _dnsHits++;
            const family = opts.family ? opts.family : hit.family;
            callback(null, hit.address, family || 4);
            return;
        }
        if (hit) _dnsCache.delete(hostname);   // expired
    }
    _dnsMisses++;
    dns.lookup(hostname, opts, (err, address, family) => {
        if (!err && !wantsAll && address) {
            if (_dnsCache.size >= cfg.max) {
                // Drop the least-recently-used entry (Map head).
                _dnsCache.delete(_dnsCache.keys().next().value);
            }
            _dnsCache.set(hostname, { address, family: family || 4, expiresAt: Date.now() + cfg.ttlMs });
        }
        callback(err, address, family);
    });
}

function _getAgents() {
    if (!_httpAgent || !_httpsAgent) {
        const cfg = _poolConfig();
        const shared = {
            keepAlive: true,
            keepAliveMsecs: cfg.keepAliveMsecs,
            maxSockets: cfg.maxSockets,
            maxFreeSockets: cfg.maxFreeSockets,
            maxTotalSockets: cfg.maxTotalSockets,
            scheduling: cfg.scheduling,
            timeout: cfg.timeout,
            lookup: _cachedLookup
        };
        _httpAgent = new Agent(shared);
        _httpsAgent = new HttpsAgent(shared);
        ConcurrentLog.config('CRAWLER',
            `HTTP pool ready (maxSockets=${cfg.maxSockets} maxFree=${cfg.maxFreeSockets} dnsCache=${_dnsConfig().max}/${_dnsConfig().ttlMs}ms)`);
    }
    return { httpAgent: _httpAgent, httpsAgent: _httpsAgent };
}

// Per-host last-fetch timestamps (for politeness)
const lastFetchByHost = new Map();

/**
 * Get or fetch robots.txt for a host.
 */
export async function getRobotsForHost(host, baseUrl) {
    const db = getDB();
    const row = db.prepare('SELECT * FROM robots_cache WHERE host = ?').get(host);
    if (row && (Date.now() - (row.fetched_at || 0) < 24 * 3600 * 1000)) {
        return { content: row.robots_content, status: row.status };
    }
    try {
        const robotsUrl = new URL('/robots.txt', baseUrl).toString();
        const { httpAgent, httpsAgent } = _getAgents();
        const resp = await axios.get(robotsUrl, {
            timeout: 10000,
            headers: { 'User-Agent': 'YaCy/2.0 (Node)' },
            // Reuse the crawl socket pool so a robots fetch doesn't open a
            // throwaway connection to a host we're about to crawl anyway.
            httpAgent,
            httpsAgent,
            validateStatus: () => true
        });
        const content = (resp.status === 200 && resp.data) ? resp.data : '';
        const status = resp.status === 200 ? 'allow' : 'allow-no-robots';
        db.prepare(`
            INSERT INTO robots_cache(host, robots_content, fetched_at, status) VALUES (?, ?, ?, ?)
            ON CONFLICT(host) DO UPDATE SET robots_content = excluded.robots_content,
                fetched_at = excluded.fetched_at, status = excluded.status
        `).run(host, content, Date.now(), status);
        return { content, status };
    } catch (e) {
        ConcurrentLog.warn('CRAWLER', `robots.txt fetch failed for ${host}: ${e.message}`);
        const status = 'allow-no-robots';
        db.prepare(`
            INSERT INTO robots_cache(host, robots_content, fetched_at, status) VALUES (?, '', ?, ?)
            ON CONFLICT(host) DO UPDATE SET fetched_at = excluded.fetched_at, status = excluded.status
        `).run(host, Date.now(), status);
        return { content: '', status };
    }
}

/**
 * Check if the robots policy allows fetching URL.
 */
export function isAllowed(url, robotsContent, userAgent = 'YaCy') {
    if (!robotsContent) return true;
    try {
        const robots = robotsParser(url, robotsContent);
        return robots.isAllowed(url, userAgent);
    } catch (_) {
        return true;
    }
}

/**
 * Wait until it's OK to fetch from this host again (politeness).
 */
async function waitForHost(host, minDelayMs = 1000) {
    const last = lastFetchByHost.get(host) || 0;
    const elapsed = Date.now() - last;
    if (elapsed < minDelayMs) {
        await new Promise(resolve => setTimeout(resolve, minDelayMs - elapsed));
    }
    lastFetchByHost.set(host, Date.now());
}

/**
 * Parse a `Retry-After` header into milliseconds. Both forms from
 * RFC 9110 are accepted: delay-seconds and an HTTP-date. Anything
 * unparseable yields 0 so the caller falls back to its own backoff.
 */
function _retryAfterMs(headers) {
    const raw = headers && headers['retry-after'];
    if (raw === undefined || raw === null || raw === '') return 0;
    const secs = Number(String(raw).trim());
    if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
    const when = Date.parse(String(raw).trim());
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
    return 0;
}

/**
 * Fetch a URL. Returns { status, headers, body, contentType, finalUrl, responseTime, ... }
 *
 * Conditional GET: pass `ifModifiedSince` and/or `ifNoneMatch` with the
 * validators from the previous fetch. An unchanged resource then answers
 * 304 with no body, which we surface as `notModified: true` so callers
 * can skip parsing and re-indexing entirely.
 */
export async function fetchURL(url, options = {}) {
    const {
        method = 'GET',
        timeout = 30000,
        maxBytes = 32 * 1024 * 1024,
        headers = {},
        skipRobots = false,
        userAgent = 'YaCy-Node/2.0 (+https://yacy.net) LAN-aware',
        allowLocalhost = false,
        allowPrivateHosts = false,
        fetchDelay = 1000,
        requestId = null,
        ifModifiedSince = null,
        ifNoneMatch = null
    } = options;

    let host = '';
    try { host = new URL(url).host; } catch (_) { return { error: 'invalid_url', url, status: 0 }; }
    if (!allowLocalhost && (host === 'localhost' || host.startsWith('127.') || host === '::1')) {
        return { error: 'localhost_blocked', url, status: 0 };
    }

    // Check blacklist (basic SSRF protection). `allowPrivateHosts` is
    // the explicit override the LAN auto-discovery flow uses to drop
    // the RFC1918 barrier for a single crawl.
    if (isPrivateHost(host) && !allowLocalhost && !allowPrivateHosts) {
        return { error: 'private_host_blocked', url, status: 0 };
    }

    // Robots.txt check
    if (!skipRobots) {
        try {
            const baseUrl = new URL(url).origin;
            const { content } = await getRobotsForHost(host, baseUrl);
            if (content && !isAllowed(url, content, userAgent)) {
                return { error: 'robots_disallowed', url, status: 0, robots: true };
            }
        } catch (_) { /* proceed */ }
    }

    await waitForHost(host, fetchDelay);

    // Build conditional-GET headers. A 304 to a request we never
    // conditioned means the server is misbehaving, so we only send them
    // when the caller actually holds a validator.
    const condHeaders = {};
    if (ifModifiedSince) condHeaders['If-Modified-Since'] = ifModifiedSince;
    if (ifNoneMatch) condHeaders['If-None-Match'] = ifNoneMatch;

    const startedAt = Date.now();
    try {
        const { httpAgent, httpsAgent } = _getAgents();
        const resp = await axios.request({
            url,
            method,
            timeout,
            maxContentLength: maxBytes,
            maxBodyLength: maxBytes,
            maxRedirects: 5,
            validateStatus: () => true,
            responseType: 'arraybuffer',
            httpAgent,
            httpsAgent,
            headers: {
                'User-Agent': userAgent,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8',
                'Accept-Encoding': 'gzip, deflate, br',
                'Accept-Language': 'en-US,en;q=0.9,*;q=0.5',
                'Connection': 'keep-alive',
                'X-YaCy-Request': requestId || `yacy-${Date.now()}`,
                ...condHeaders,
                ...headers
            }
        });

        const responseTime = Date.now() - startedAt;
        const contentType = resp.headers['content-type'] || '';
        const contentEncoding = resp.headers['content-encoding'] || 'identity';
        const notModified = resp.status === 304;
        // Resolved peer address of the connection that served this
        // response. Under keep-alive the socket is the one axios reused,
        // which is still the address we actually reached. Surfaced so the
        // frontier worker can record it against the site (IP overview).
        const remoteAddress = resp.request?.socket?.remoteAddress
            || resp.request?.res?.socket?.remoteAddress
            || null;
        let body = resp.data;
        if (resp.data && (contentEncoding === 'gzip' || contentEncoding === 'deflate' || contentEncoding === 'br')) {
            // axios should auto-decompress; if not, the body is already decompressed
        }
        return {
            url,
            finalUrl: resp.request?.res?.responseUrl || url,
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
            body,
            notModified,
            contentType,
            // How long the origin asked us to wait, in ms. 0 when the
            // header is absent or unparseable. The frontier folds this
            // into its per-host cool-off so a 429/503 is respected
            // without dropping the URL.
            retryAfterMs: _retryAfterMs(resp.headers),
            contentLength: notModified ? 0 : (resp.headers['content-length'] ? parseInt(resp.headers['content-length'], 10) : (body ? body.length : 0)),
            responseTime,
            remoteAddress,
            error: null
        };
    } catch (e) {
        return { url, status: 0, error: e.message, responseTime: Date.now() - startedAt };
    }
}

function isPrivateHost(host) {
    if (!host) return true;
    if (host === 'localhost') return true;
    if (host.startsWith('127.')) return true;
    if (host.startsWith('10.')) return true;
    if (host.startsWith('192.168.')) return true;
    if (host.startsWith('169.254.')) return true;
    if (host.startsWith('0.')) return true;
    if (host === '::1') return true;
    if (host.startsWith('fc00:') || host.startsWith('fd')) return true;
    // 172.16.0.0/12
    const m = host.match(/^172\.(\d+)\./);
    if (m && parseInt(m[1], 10) >= 16 && parseInt(m[1], 10) <= 31) return true;
    return false;
}

// Exported so ServiceProbe / DirectoryBuster / the autodiscovery
// endpoint can apply the same SSRF guard at the discovery layer (and
// not rely on axios to enforce it for us).
export { isPrivateHost };

/**
 * Transport-layer telemetry for the crawl dashboard: how much of the
 * work is being saved by the connection pool and the DNS cache.
 */
export function httpTransportStats() {
    const cfg = _poolConfig();
    const dnsCfg = _dnsConfig();
    const hits = _dnsHits;
    const misses = _dnsMisses;
    return {
        pool: {
            maxSockets: cfg.maxSockets,
            maxFreeSockets: cfg.maxFreeSockets,
            maxTotalSockets: cfg.maxTotalSockets,
            scheduling: cfg.scheduling
        },
        dns: {
            size: _dnsCache.size,
            max: dnsCfg.max,
            ttlMs: dnsCfg.ttlMs,
            hits,
            misses,
            hitRate: hits + misses > 0 ? hits / (hits + misses) : 0
        }
    };
}

/** Drop every cached DNS entry. Used by tests and by "flush resolver". */
export function clearDnsCache() {
    const n = _dnsCache.size;
    _dnsCache.clear();
    _dnsHits = 0;
    _dnsMisses = 0;
    return n;
}

/** Tear down the socket pools so the process can exit cleanly. */
export function destroyAgents() {
    if (_httpAgent) _httpAgent.destroy();
    if (_httpsAgent) _httpsAgent.destroy();
    _httpAgent = null;
    _httpsAgent = null;
}
