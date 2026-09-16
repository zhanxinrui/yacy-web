// src/crawler/discovery/JsLinkExtractor.js
// Extract URLs from JavaScript source code. Google does this to
// discover API endpoints and client-side routes that never appear in
// <a> tags. We run a set of regexes over the JS text and resolve
// relative paths against the page that referenced the script.
//
// Patterns we match:
//   - fetch('/api/...') / fetch("/api/...") / fetch(`/api/...`)
//   - axios.get('/api/...') / axios.post(...) / etc.
//   - import('/path/...') / import("./path/...")
//   - "url": "/endpoint"  /  'url': '/endpoint'
//   - href="/path"  /  src="/path"  /  action="/path"
//   - window.location = '/path'  /  location.href = '/path'
//
// We deliberately do NOT execute the JS — this is a pure text scan.
// False positives are filtered by requiring the string to start with
// '/', 'http://', or 'https://'.

const PATTERNS = [
    // fetch('/api/...') / axios.get('/api/...') / import('/path/...')
    /(?:fetch|axios\.(?:get|post|put|delete|patch|head|options)|import)\s*\(\s*['"`]([^'"`]+)['"`]/g,
    // "url": "/endpoint"  /  'url': '/endpoint'
    /["']url["']\s*:\s*['"`]([^'"`]+)['"`]/g,
    // href="/path"  /  src="/path"  /  action="/path"
    /(?:href|src|action)\s*[:=]\s*['"`]([^'"`]+)['"`]/g,
    // window.location = '/path'  /  location.href = '/path'
    /(?:window\.location|location\.href)\s*=\s*['"`]([^'"`]+)['"`]/g,
    // Common SPA route definitions: path: '/foo'
    /["']path["']\s*:\s*['"`]([^'"`]+)['"`]/g
];

// Strings that look like URLs but aren't worth crawling.
const SKIP_RE = /^(?:data:|javascript:|mailto:|tel:|#|about:)/i;

/**
 * Extract candidate URLs from a JS source string.
 *
 * @param {string} jsSource  raw JS text
 * @param {string} baseUrl   URL of the page that referenced this script
 * @returns {string[]}  deduplicated absolute URLs
 */
export function extractJsLinks(jsSource, baseUrl) {
    if (!jsSource || !baseUrl) return [];
    const out = new Set();
    let base;
    try { base = new URL(baseUrl); } catch (_) { return []; }

    for (const re of PATTERNS) {
        // Reset lastIndex for global regexes
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(jsSource)) !== null) {
            const raw = m[1];
            if (!raw || SKIP_RE.test(raw)) continue;
            // Only accept absolute URLs or root-relative paths.
            // Relative paths like './foo' or 'bar' are too ambiguous.
            if (!raw.startsWith('/') && !raw.startsWith('http://') && !raw.startsWith('https://')) {
                continue;
            }
            try {
                const u = new URL(raw, base).toString();
                out.add(u);
            } catch (_) { /* ignore malformed URLs */ }
        }
    }
    return Array.from(out);
}

/**
 * Extract <script src="..."> URLs from HTML so the caller can fetch
 * them and run extractJsLinks on the response. This is a separate
 * step because the HTML parser (cheerio) already runs in the worker.
 */
export function extractScriptUrls(html, baseUrl) {
    if (!html || !baseUrl) return [];
    const out = new Set();
    let base;
    try { base = new URL(baseUrl); } catch (_) { return []; }
    // Quick regex scan — we don't need a full HTML parse here.
    const re = /<script[^>]+src\s*=\s*['"`]([^'"`]+)['"`]/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
        const raw = m[1];
        if (!raw || SKIP_RE.test(raw)) continue;
        try {
            const u = new URL(raw, base).toString();
            out.add(u);
        } catch (_) { /* ignore */ }
    }
    return Array.from(out);
}
