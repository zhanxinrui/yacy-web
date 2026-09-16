// src/crawler/ServiceProbe.js
// Pure-Node HTTP/HTTPS service probe. Intentionally does NOT depend on
// axios so it doesn't get caught by HTTPLoader.isPrivateHost() — this
// module is *only* meant for LAN discovery where RFC1918 hosts MUST be
// reachable.
//
// The return shape mirrors what a Netryx / Scout host entry looks like:
//   { url, ip, port, scheme, status, latencyMs, title, server,
//     poweredBy, contentType, contentLength, error }
//
// Workflow per (host, port):
//   1) TCP `connect` via net.Socket with a 600 ms timeout. If the port
//      isn't open we abort early — no point firing HTTP at it.
//   2) Issue a tiny `GET /` (auto-redirect chain followed, capped at 3
//      hops) using http or https. For HTTPS we use a dedicated agent
//      with `rejectUnauthorized: false` because LAN servers typically
//      run on self-signed certs.
//   3) If the response looks like HTML, run it through HTMLToolkit so
//      the caller gets the same `title` we use everywhere else.
//
// Everything is bounded by a per-call timeout so a slow LAN host never
// stalls the whole scan queue.
import net from 'net';
import http from 'http';
import https from 'https';
import { parseHTML, extractMetadata } from '../utils/HTMLToolkit.js';

const PROBE_USER_AGENT = 'YaCy-Node/2.0 (+https://yacy.net) LAN-aware';
const TCP_CONNECT_TIMEOUT_MS = 600;
const DEFAULT_HTTP_TIMEOUT_MS = 4000;
const MAX_BODY_BYTES = 64 * 1024;   // we only need the <head> for title
const MAX_REDIRECTS = 3;

/**
 * Open a raw TCP connection to host:port with a hard timeout. Resolves
 * to { ok, latencyMs, error }. No data is read or written — we just
 * want to know whether the port answers SYN/ACK.
 */
function _tcpProbe(host, port, timeoutMs = TCP_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const socket = new net.Socket();
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            try { socket.destroy(); } catch (_) { /* ignore */ }
            resolve(result);
        };
        socket.setTimeout(timeoutMs);
        socket.once('timeout', () => finish({ ok: false, latencyMs: Date.now() - t0, error: 'tcp_timeout' }));
        socket.once('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, error: err.code || err.message }));
        socket.connect(port, host, () => finish({ ok: true, latencyMs: Date.now() - t0 }));
    });
}

/**
 * Issue a minimal HTTP/HTTPS GET against `url` and return the raw
 * response (status, headers, body buffer, responseUrl, latencyMs).
 * Auto-redirects but does NOT validate TLS — that's the whole point.
 */
function _httpGet(url, opts = {}) {
    const { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, redirects = 0, headers = {} } = opts;
    return new Promise((resolve) => {
        let parsed;
        try { parsed = new URL(url); } catch (e) {
            return resolve({ error: 'invalid_url', status: 0, latencyMs: 0 });
        }
        const isHttps = parsed.protocol === 'https:';
        const lib = isHttps ? https : http;
        const agentOpts = isHttps ? { rejectUnauthorized: false, keepAlive: false } : { keepAlive: false };
        const req = lib.request({
            method: 'GET',
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname + parsed.search,
            agent: new lib.Agent(agentOpts),
            headers: {
                'User-Agent': PROBE_USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Encoding': 'identity',
                'Connection': 'close',
                ...headers
            }
        }, (res) => {
            const chunks = [];
            let total = 0;
            res.on('data', (chunk) => {
                if (total >= MAX_BODY_BYTES) {
                    res.destroy();
                    return;
                }
                chunks.push(chunk);
                total += chunk.length;
            });
            res.on('end', () => {
                const body = Buffer.concat(chunks).slice(0, MAX_BODY_BYTES);
                const status = res.statusCode || 0;
                // Follow redirects (Location: …). We use the same agent
                // since the target is on the same LAN host usually.
                const loc = res.headers.location;
                if (status >= 300 && status < 400 && loc && redirects < MAX_REDIRECTS) {
                    let next;
                    try { next = new URL(loc, parsed).toString(); } catch (_) { next = null; }
                    if (next) {
                        return _httpGet(next, {
                            timeoutMs, redirects: redirects + 1, headers
                        }).then(resolve);
                    }
                }
                resolve({
                    status,
                    headers: res.headers,
                    body,
                    finalUrl: parsed.toString(),
                    error: null,
                    latencyMs: 0  // set by caller via Date.now()
                });
            });
            res.on('error', (err) => {
                resolve({ status: 0, headers: {}, body: Buffer.alloc(0), finalUrl: parsed.toString(), error: err.message, latencyMs: 0 });
            });
        });
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('http_timeout'));
        });
        req.on('error', (err) => {
            resolve({ status: 0, headers: {}, body: Buffer.alloc(0), finalUrl: parsed.toString(), error: err.code || err.message, latencyMs: 0 });
        });
        req.end();
    });
}

/**
 * Probe a single (host, port). The `scheme` hint tells us whether to
 * try HTTPS or HTTP first; we always upgrade on a redirect so the
 * returned `url` matches what we *actually* spoke to.
 *
 * Returns the canonical shape documented at the top of this file plus an
 * optional `body` Buffer when `includeBody=true` (used by callers that
 * want to parse the HTML themselves, e.g. LinkHarvester). Default is
 * false so a /24 scan doesn't accumulate megabytes of bodies in RAM.
 */
export async function probeHost(host, port, opts = {}) {
    const {
        scheme = 'http',
        hostOverride = null,        // for vhost fuzzing
        timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
        includeBody = false
    } = opts;
    const ip = host;
    const url = `${scheme}://${host}:${port}/`;
    // 1) TCP pre-check so we don't waste HTTP timeouts on closed ports.
    const tcp = await _tcpProbe(host, port, TCP_CONNECT_TIMEOUT_MS);
    if (!tcp.ok) {
        return {
            url, ip, port, scheme, status: 0, latencyMs: tcp.latencyMs,
            title: null, server: null, poweredBy: null,
            contentType: null, contentLength: 0, error: tcp.error || 'tcp_failed'
        };
    }
    // 2) HTTP(S) probe
    const t0 = Date.now();
    const headers = {};
    if (hostOverride) headers['Host'] = hostOverride;
    const r = await _httpGet(url, { timeoutMs, headers });
    const latencyMs = Date.now() - t0;
    if (r.error || !r.status) {
        return {
            url, ip, port, scheme, status: 0, latencyMs,
            title: null, server: null, poweredBy: null,
            contentType: null, contentLength: 0, error: r.error || 'http_failed'
        };
    }
    // 3) Pull the bits we care about out of the response.
    const finalUrl = r.finalUrl || url;
    const finalScheme = (() => { try { return new URL(finalUrl).protocol.slice(0, -1); } catch (_) { return scheme; } })();
    const server = r.headers['server'] || null;
    const poweredBy = r.headers['x-powered-by'] || null;
    const contentType = r.headers['content-type'] || null;
    const contentLengthRaw = r.headers['content-length'];
    const contentLength = contentLengthRaw ? parseInt(contentLengthRaw, 10) : (r.body ? r.body.length : 0);
    // Title extraction only makes sense for HTML-ish responses.
    let title = null;
    if (contentType && /html/i.test(contentType) && r.body && r.body.length > 0) {
        try {
            const $ = parseHTML(r.body.toString('utf8'), finalUrl);
            const meta = extractMetadata($, finalUrl);
            title = meta.title || null;
        } catch (_) { /* cheerio never throws on broken HTML */ }
    }
    const result = {
        url: finalUrl, ip, port, scheme: finalScheme,
        status: r.status, latencyMs: latencyMs + tcp.latencyMs,
        title, server, poweredBy, contentType, contentLength,
        error: null
    };
    if (includeBody) result.body = r.body;
    return result;
}

/**
 * Convenience wrapper: probe a single `baseUrl`. We parse it and route
 * to probeHost() so the shared TCP/HTML pipeline is identical.
 */
export async function probeUrl(baseUrl, opts = {}) {
    let parsed;
    try { parsed = new URL(baseUrl); } catch (_) {
        return { url: baseUrl, error: 'invalid_url', status: 0 };
    }
    const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
    return probeHost(parsed.hostname, port, { ...opts, scheme: parsed.protocol.slice(0, -1) });
}