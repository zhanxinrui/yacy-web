// src/crawler/HTTPLoader.js
// HTTP loader for the crawler. Equivalent to net.yacy.crawler.retrieval.HTTPLoader
// Handles GET/HEAD, redirects, gzip/deflate, charset, content-type detection,
// and integrates robots.txt support.
import axios from 'axios';
import { Agent } from 'http';
import { Agent as HttpsAgent } from 'https';
import robotsParser from 'robots-parser';
import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';

const httpAgent = new Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, timeout: 30000 });
const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, timeout: 30000 });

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
        const resp = await axios.get(robotsUrl, {
            timeout: 10000,
            headers: { 'User-Agent': 'YaCy/2.0 (Node)' },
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
 * Fetch a URL. Returns { status, headers, body, contentType, finalUrl, responseTime, ... }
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
        requestId = null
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

    const startedAt = Date.now();
    try {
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
                ...headers
            }
        });

        const responseTime = Date.now() - startedAt;
        const contentType = resp.headers['content-type'] || '';
        const contentEncoding = resp.headers['content-encoding'] || 'identity';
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
            contentType,
            contentLength: resp.headers['content-length'] ? parseInt(resp.headers['content-length'], 10) : (body ? body.length : 0),
            responseTime,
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
