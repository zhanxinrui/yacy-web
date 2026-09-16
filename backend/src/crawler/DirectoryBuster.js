// src/crawler/DirectoryBuster.js
// Directory/endpoint buster. Inspired by gograbber: fire a small,
// curated wordlist at a base URL and surface anything that returns a
// status other than 404 (200, 301/302, 401, 403 are all "interesting"
// — 200 means we found something, 401/403 means the server actively
// protects it which is also a signal).
//
// Wordlist is grouped by category in the UI so the user can tell at a
// glance "ah, that hit was on the API surface" vs "ah, that's a backup
// file I shouldn't have on a public server".
import pLimit from 'p-limit';
import { probeUrl } from './ServiceProbe.js';

// Built-in wordlist. The numbers next to each entry are just ordering
// hints so the UI can group them; the runtime doesn't care.
const DEFAULT_WORDLIST = [
    // ----- Infrastructure -----
    '/admin', '/login', '/dashboard', '/console', '/manage', '/manager',
    '/controlpanel', '/panel', '/portal',
    // ----- Common services / APIs -----
    '/api', '/api/v1', '/api/v2', '/graphql', '/graphql/playground',
    '/swagger', '/swagger-ui.html', '/swagger-ui/', '/redoc', '/openapi.json',
    '/openapi.yaml', '/docs', '/docs/api', '/health', '/status', '/metrics',
    '/prometheus', '/version', '/ping',
    // ----- Backup / source code leaks -----
    '/.git/', '/.git/HEAD', '/.gitignore', '/.git/config',
    '/.svn/', '/.svn/entries',
    '/.hg/',
    '/.env', '/.env.bak', '/.env.local', '/.env.production',
    '/backup.zip', '/backup.tar.gz', '/backup.tar',
    '/dump.sql', '/db.sqlite3', '/db.sqlite',
    '/wp-config.php.bak', '/web.config', '/web.config.bak',
    '/.DS_Store', '/Thumbs.db',
    // ----- CMS / application surfaces -----
    '/wp-admin/', '/wp-login.php', '/wp-json/',
    '/phpmyadmin', '/pma', '/adminer', '/adminer.php',
    '/xmlrpc.php',
    '/administrator', '/user/login', '/joomla',
    '/typo3', '/drupal',
    // ----- Meta files (often surfaced for SEO) -----
    '/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml',
    '/robots.txt', '/favicon.ico',
    '/crossdomain.xml', '/humans.txt', '/security.txt',
    '/.well-known/security.txt',
    '/manifest.json', '/service-worker.js'
];

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_CONCURRENCY = 16;
const DEFAULT_MAX_RESULTS = 200;

/**
 * Resolve which paths to probe. Always use the built-in list unless
 * the caller passes an explicit override (via yacy.conf or a UI form).
 * Strings starting with `/` are kept verbatim, everything else is
 * coerced to absolute form so a sloppy paste doesn't break us.
 */
export function resolveWordlist(custom = null) {
    if (Array.isArray(custom) && custom.length) {
        return custom
            .map(s => String(s || '').trim())
            .filter(Boolean)
            .map(s => s.startsWith('/') ? s : '/' + s);
    }
    return DEFAULT_WORDLIST.slice();
}

/**
 * Strip trailing slashes for dedup (e.g. `/api/` and `/api`).
 */
function _normalisePath(p) {
    if (!p) return '/';
    let out = String(p).trim();
    if (!out.startsWith('/')) out = '/' + out;
    if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
    return out;
}

/**
 * Decide whether a given (status, length) pair looks "interesting"
 * enough to surface to the user. We use a heuristic:
 *   - 200/301/302/401/403 → always interesting
 *   - 5xx → interesting only if length > 0 (real error page, not
 *     a generic gateway banner)
 *   - 404 → not interesting (the whole point is finding non-404s)
 */
function _isInteresting(status, length) {
    if (status >= 200 && status < 300) return true;       // 200-299
    if (status >= 300 && status < 400) return true;       // 301, 302, 303, 307, 308
    if (status === 401 || status === 403) return true;
    if (status >= 500 && status < 600 && length > 0) return true;
    return false;
}

/**
 * Bust a single base URL.
 *
 * Returns:
 *   {
 *     baseUrl, scheme, host, port,
 *     wordlistSize, found: [
 *       { path, url, status, length, title, latencyMs, category }
 *     ],
 *     durationMs, errors
 *   }
 *
 * Caller can pass a custom wordlist (overrides the built-in) and
 * override concurrency / per-request timeout.
 */
export async function bustDirectory(baseUrl, opts = {}) {
    const {
        wordlist = null,
        concurrency = DEFAULT_CONCURRENCY,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxResults = DEFAULT_MAX_RESULTS
    } = opts;
    let parsed;
    try { parsed = new URL(baseUrl); } catch (_) {
        return { baseUrl, error: 'invalid_url', found: [], durationMs: 0 };
    }
    const paths = (wordlist ? resolveWordlist(wordlist) : DEFAULT_WORDLIST)
        .map(_normalisePath)
        .filter((v, i, arr) => arr.indexOf(v) === i);     // dedupe
    const limit = pLimit(Math.max(1, Math.min(64, concurrency)));
    const startedAt = Date.now();
    // Single probeUrl call per path; everything routes through the
    // shared ServiceProbe pipeline so we get the same banner/title
    // extraction behaviour as the LAN scan.
    const tasks = paths.map((path) => limit(async () => {
        const url = new URL(path, baseUrl).toString();
        const t0 = Date.now();
        const r = await probeUrl(url, { timeoutMs });
        const latencyMs = Date.now() - t0;
        return {
            path,
            url,
            status: r.status || 0,
            length: r.contentLength || 0,
            title: r.title || null,
            latencyMs,
            server: r.server || null,
            error: r.error || null
        };
    }));
    const rawResults = await Promise.all(tasks);
    const found = [];
    let errors = 0;
    for (const r of rawResults) {
        if (!r.status || r.error) { errors++; continue; }
        if (!_isInteresting(r.status, r.length)) continue;
        if (found.length < maxResults) {
            found.push({
                path: r.path,
                url: r.url,
                status: r.status,
                length: r.length,
                title: r.title,
                latencyMs: r.latencyMs,
                server: r.server
            });
        }
    }
    return {
        baseUrl,
        scheme: parsed.protocol.slice(0, -1),
        host: parsed.hostname,
        port: parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80),
        wordlistSize: paths.length,
        found: found.sort((a, b) => (b.status - a.status) || (a.path.localeCompare(b.path))),
        durationMs: Date.now() - startedAt,
        errors
    };
}