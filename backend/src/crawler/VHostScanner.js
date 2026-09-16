// src/crawler/VHostScanner.js
// Virtual-host fuzzer. The classic Scout workflow: send the same GET /
// to a target box multiple times with different `Host:` headers, then
// surface the responses whose `<title>` (or body length / hash) differs
// from the default. Different titles almost always mean a distinct
// vhost is serving on the same IP:port.
//
// We deliberately keep the wordlist small and the request budget tight:
// LAN servers often live behind cheap firewalls and a quick burst of
// requests is enough to either reveal a vhost or get us rate-limited.
import crypto from 'crypto';
import os from 'os';
import { probeHost } from './ServiceProbe.js';

// 20 commonly-named internal subdomains + the box's own hostname.
// Anything we don't recognise just comes back with the default page so
// the diff still includes a "baseline" entry for context.
const VHOST_WORDS = [
    'localhost',
    'wiki', 'dev', 'git', 'gitea', 'gitlab', 'jira', 'confluence',
    'nas', 'synology', 'mail', 'webmail', 'roundcube',
    'crm', 'erp', 'admin', 'blog', 'shop', 'store',
    'api', 'status', 'grafana', 'prometheus', 'kibana',
    'portainer', 'homeassistant', 'router', 'gateway',
    'home', 'lan', 'intranet', 'internal'
];

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_CANDIDATES = 20;     // hard cap per scan

function _dedupeByLength(responses) {
    // Map of length → list of responses so the caller can see "two
    // answers at 5407 bytes, one at 1240" — useful as a quick eyeball
    // test before title comparison runs.
    const byLength = new Map();
    for (const r of responses) {
        const key = r.contentLength || 0;
        if (!byLength.has(key)) byLength.set(key, []);
        byLength.get(key).push(r);
    }
    return byLength;
}

function _hashBody(s) {
    return crypto.createHash('sha1').update(String(s || '')).digest('hex').slice(0, 12);
}

function _baselineHostname() {
    try {
        return os.hostname();
    } catch (_) {
        return 'host';
    }
}

/**
 * Resolve a deduplicated list of candidate Host: header values for a
 * given (host, port). We always include `localhost`, the OS hostname
 * and the literal IP, plus the curated VHOST_WORDS — anything we
 * discover at runtime (e.g. via DNS PTR, future) can be merged in.
 */
export function buildCandidateHeaders(host, port, extra = []) {
    const candidates = new Set();
    candidates.add(`localhost`);
    candidates.add(`${host}`);
    candidates.add(`localhost:${port}`);
    candidates.add(`${host}:${port}`);
    try { candidates.add(`${_baselineHostname()}`); } catch (_) { /* ignore */ }
    try { candidates.add(`${_baselineHostname()}.local`); } catch (_) { /* ignore */ }
    for (const w of VHOST_WORDS) {
        candidates.add(`${w}.local`);
        candidates.add(`${w}`);
    }
    for (const e of (extra || [])) {
        if (e && typeof e === 'string') candidates.add(e.trim());
    }
    // Drop empties and dedupe — a custom wordlist might have dupes.
    return Array.from(candidates).filter(Boolean).slice(0, DEFAULT_MAX_CANDIDATES);
}

/**
 * The main entrypoint. Fires one GET / per candidate, captures
 * (status, title, length, body-hash), and returns:
 *   {
 *     host, port, scheme,
 *     baseline: { hostHeader, status, title, length, hash, sampleUrl },
 *     candidates: [...],          // entries that differ from baseline
 *     responsesByLength: { length → count }
 *   }
 *
 * If the baseline probe itself fails we still return an empty result
 * — the caller decides whether to surface "no vhost discovered" or
 * just hide the section entirely.
 */
export async function scanVHosts(host, port, opts = {}) {
    const {
        scheme = 'http',
        timeoutMs = DEFAULT_TIMEOUT_MS,
        extraHosts = [],
        maxCandidates = DEFAULT_MAX_CANDIDATES
    } = opts;
    const headers = buildCandidateHeaders(host, port, extraHosts).slice(0, maxCandidates);
    // We always probe with the *target* host as Host: first to get a
    // baseline — that's what the server would see from a normal client
    // hitting the IP directly.
    const baselineHeader = `${host}`;
    const baselineRes = await probeHost(host, port, {
        scheme,
        timeoutMs,
        hostOverride: baselineHeader
    });
    if (!baselineRes || baselineRes.error || !baselineRes.status) {
        return {
            host, port, scheme,
            baseline: null,
            candidates: [],
            responsesByLength: {},
            error: baselineRes?.error || 'baseline_failed'
        };
    }
    const baseline = {
        hostHeader: baselineHeader,
        status: baselineRes.status,
        title: baselineRes.title || null,
        length: baselineRes.contentLength || 0,
        hash: _hashBody(baselineRes.title || '') + '-' + String(baselineRes.contentLength || 0),
        sampleUrl: baselineRes.url,
        server: baselineRes.server || null,
        contentType: baselineRes.contentType || null
    };
    // 200 ms gap between requests so even a paranoid WAF doesn't flip
    // out. The whole scan should still finish in <5 s on /24.
    const responses = [];
    for (const h of headers) {
        if (h === baselineHeader) continue;
        const r = await probeHost(host, port, { scheme, timeoutMs, hostOverride: h });
        responses.push({
            hostHeader: h,
            status: r.status,
            title: r.title || null,
            length: r.contentLength || 0,
            hash: _hashBody(r.title || '') + '-' + String(r.contentLength || 0),
            sampleUrl: r.url,
            server: r.server || null,
            contentType: r.contentType || null,
            error: r.error || null
        });
        await new Promise(res => setTimeout(res, 200));
    }
    // A response is "different" if its title or length differs from
    // baseline — those are the two signals Scout uses. We also keep
    // any response that returned an unexpected 5xx so the user can
    // see "we hit this and the server complained".
    const candidates = responses.filter(r =>
        r.title !== baseline.title ||
        r.length !== baseline.length ||
        (r.status >= 500 && r.status < 600)
    );
    // Cluster by length for a quick eyeball view; cheat by mapping to
    // a plain object so it JSON-serialises cleanly.
    const byLengthMap = _dedupeByLength(responses);
    const responsesByLength = {};
    for (const [k, v] of byLengthMap.entries()) {
        responsesByLength[String(k)] = v.length;
    }
    return {
        host, port, scheme,
        baseline,
        candidates,
        responsesByLength
    };
}