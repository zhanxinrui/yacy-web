// src/crawler/discovery/ApiDiscovery.js
// API endpoint discovery. Many LAN services (routers, NAS boxes,
// CI servers, monitoring dashboards) expose a machine-readable API
// spec at a well-known path. We probe those paths and, if we find
// an OpenAPI / Swagger spec, extract every endpoint into the frontier.
//
// Probed paths:
//   /openapi.json / /openapi.yaml / /swagger.json / /swagger.yaml
//   /api/docs / /api/v1/openapi.json / /api/v2/openapi.json
//   /graphql (POST introspection query)
//   /redoc / /swagger-ui.html / /swagger-ui/ (HTML pages that reference the spec)
import axios from 'axios';
import { getFrontier } from '../Frontier.js';
import { ConcurrentLog } from '../../log/ConcurrentLog.js';

const DEFAULT_TIMEOUT_MS = 5000;
const USER_AGENT = 'YaCy-Node/2.0 (+https://yacy.net) ApiDiscovery';

// Well-known API spec paths, in order of likelihood.
const SPEC_PATHS = [
    '/openapi.json',
    '/openapi.yaml',
    '/swagger.json',
    '/swagger.yaml',
    '/api/openapi.json',
    '/api/v1/openapi.json',
    '/api/v2/openapi.json',
    '/api/v3/openapi.json',
    '/v1/openapi.json',
    '/v2/openapi.json',
    '/api-docs',
    '/api/docs',
    '/docs/openapi.json'
];

/**
 * Try to parse a response body as OpenAPI / Swagger. Returns the
 * parsed object or null.
 */
function _parseSpec(body, contentType) {
    if (!body) return null;
    // JSON first
    if (/json/i.test(contentType) || body.trim().startsWith('{')) {
        try {
            const obj = JSON.parse(body);
            if (obj.openapi || obj.swagger) return obj;
        } catch (_) { /* ignore */ }
    }
    // YAML: we don't ship a YAML parser, so we do a crude regex scan
    // for "paths:" followed by indented keys. Good enough for the
    // common case where the spec is served as YAML but we only need
    // the endpoint list.
    if (/yaml/i.test(contentType) || /^\s*(openapi|swagger):/im.test(body)) {
        const paths = [];
        const pathRe = /^\s{2,}([\/][^\s:]+)\s*:/gm;
        let m;
        while ((m = pathRe.exec(body)) !== null) {
            paths.push(m[1]);
        }
        if (paths.length) return { paths: Object.fromEntries(paths.map(p => [p, {}])) };
    }
    return null;
}

/**
 * Extract endpoint URLs from an OpenAPI spec and enqueue them.
 * We only enqueue GET endpoints — POST/PUT/DELETE are not crawlable.
 */
function _enqueueSpecPaths(spec, baseUrl) {
    const frontier = getFrontier();
    let enqueued = 0;
    const paths = spec.paths || {};
    for (const [path, methods] of Object.entries(paths)) {
        // Only enqueue if there's a GET operation (or no methods
        // specified, which is ambiguous but worth a probe).
        const hasGet = !methods || typeof methods !== 'object' ||
            Object.keys(methods).some(m => m.toLowerCase() === 'get');
        if (!hasGet) continue;
        try {
            const url = new URL(path, baseUrl).toString();
            const r = frontier.enqueue(url, {
                discoveredVia: 'api',
                priority: 85,
                depth: 1
            });
            if (r.inserted) enqueued++;
        } catch (_) { /* ignore malformed path */ }
    }
    return enqueued;
}

/**
 * Probe a single base URL for API specs. Returns the number of
 * endpoints enqueued.
 */
export async function discoverApiEndpoints(baseUrl) {
    const frontier = getFrontier();
    let enqueued = 0;
    const foundSpecs = [];

    for (const path of SPEC_PATHS) {
        const url = new URL(path, baseUrl).toString();
        try {
            const r = await axios.get(url, {
                timeout: DEFAULT_TIMEOUT_MS,
                headers: { 'User-Agent': USER_AGENT },
                validateStatus: () => true,
                responseType: 'text',
                transformResponse: x => x
            });
            if (r.status !== 200) continue;
            const spec = _parseSpec(String(r.data || ''), r.headers['content-type'] || '');
            if (!spec) continue;
            foundSpecs.push(url);
            enqueued += _enqueueSpecPaths(spec, baseUrl);
            // Don't break — a server might expose multiple versions.
        } catch (_) { /* ignore */ }
    }

    // GraphQL introspection: POST a minimal query to /graphql.
    // We only enqueue the endpoint itself, not the schema — the
    // point is to surface "there's a GraphQL API here" in the index.
    try {
        const graphqlUrl = new URL('/graphql', baseUrl).toString();
        const r = await axios.post(graphqlUrl, {
            query: '{ __schema { queryType { name } } }'
        }, {
            timeout: DEFAULT_TIMEOUT_MS,
            headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json' },
            validateStatus: () => true
        });
        if (r.status === 200 && r.data && r.data.data) {
            const res = frontier.enqueue(graphqlUrl, {
                discoveredVia: 'api',
                priority: 85,
                depth: 1
            });
            if (res.inserted) enqueued++;
            foundSpecs.push(graphqlUrl);
        }
    } catch (_) { /* ignore */ }

    if (foundSpecs.length) {
        ConcurrentLog.info('API', `discoverApiEndpoints(${baseUrl}): enqueued=${enqueued} specs=${foundSpecs.join(',')}`);
    }
    return { enqueued, foundSpecs };
}
