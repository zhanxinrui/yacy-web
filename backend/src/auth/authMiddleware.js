// src/auth/authMiddleware.js
// Express middleware for authentication
import { getAuth } from './AuthService.js';
import { getServerSwitch } from '../core/serverSwitch.js';

/**
 * Always-public endpoints that must be reachable without a session:
 *   - /api/auth/login   — you can't log in if login itself requires auth
 *   - /api/auth/me      — the SPA probes it on every boot to decide whether
 *                         to render the login page or the main app
 *   - /api/status, /api/version, /api/search — basic monitoring / public search
 * Plus the static asset prefixes handled inline below.
 */
export const PUBLIC_API_PATHS = new Set([
    '/api/auth/login',
    '/api/auth/me'
]);

/**
 * Public pages that don't require auth (but rate-limited etc.)
 */
export const PUBLIC_PAGES = new Set([
    'index.html',
    'Status.html',
    'yacysearch.html',
    'yacysearch.json',
    'yacysearch.rss',
    'yacysearch.atom',
    'yacysearch.txt',
    'yacysearchitem.html',
    'yacysearchitem.json',
    'yacysearchitem.xml',
    'yacysearchitem.txt',
    'yacysearchitem.atom',
    'yacysearchpagination.html',
    'yacysearchtrailer.html',
    'yacysearchtrailer.json',
    'yacysearchtrailer.xml',
    'yacysearchtrailer.txt',
    'yacysearchlatestinfo.json',
    'ViewFile.html',
    'ViewProfile.html',
    'ViewProfile.xml',
    'Bookmarks.html',
    'Bookmarks.rss',
    'Help.html',
    'Trails.html',
    'Messages_p.rss',
    'Surftips.html',
    'Surftips.rss',
    'WikiCodeHelp.html',
    'CrawlResults.html',
    'yacychat.html',
    'News.html',
    'News.rss',
    'yacyinteractive.html',
    'rssTerminal.html',
    'Tables_p.xml',
    'yacysearch.xsl',
    'opensearchdescription.xml',
    'Networks.xml',
    'Network.json',
    'Network.xml',
    'Network.html',
    'rsync.xml',
    'robots.txt',
    'favicon.ico',
    'favicon.png',
    'favicon.bmp',
    'goto_p.html',
    'yacysearch_location.html',
    'yacysearch_location.kml',
    'yacysearch_location.rss',
    'yacysearch_location.xml',
    'VFS.html',
    'remoteCrawl_p.html',
    'rct_p.html',
    'autoconfig.pac',
    'ConfigSearchBox.html',
    'index_p.html',
    'search.html'
]);

export function isProtectedPage(pathname) {
    const last = pathname.split('/').pop();
    if (PUBLIC_PAGES.has(last)) return false;
    // _p.html suffix = protected
    if (last.endsWith('_p.html')) return true;
    // API endpoints need protection by default
    if (pathname.startsWith('/api/admin')) return true;
    if (pathname.startsWith('/api/config')) return true;
    return false;
}

export function authMiddleware(req, res, next) {
    const sb = getServerSwitch();
    const auth = getAuth();

    // Public asset paths
    if (req.path.match(/^\/(env|js|jquery|api\/status|api\/version|api\/search|favicon)/)) {
        return next();
    }

    // Populate `req.account` for every request — `/api/auth/me` needs to be
    // able to report the resolved identity even when the path itself is in
    // PUBLIC_API_PATHS. Setting it here means login endpoints and the
    // "who am I" probe both work without a separate code path.
    req.account = auth.authenticateRequest(req);

    // Compute the localhost flag early so PUBLIC_API_PATHS handlers (e.g.
    // `/api/auth/me`) can still report it back to the SPA. Without this the
    // SPA always sees `localhost: false`, which makes App.jsx redirect the
    // browser to /login on every boot — the user lands on the login page
    // even when running the Electron desktop app, which IS localhost.
    req.localhost = auth.isLocalhost(req);

    // Login + "who am I" probe are always reachable, otherwise the SPA can't
    // even render the login form. `PUBLIC_API_PATHS` is consulted first so
    // the regular /api/ auth gate below doesn't 401 a brand-new visitor.
    if (PUBLIC_API_PATHS.has(req.path)) {
        return next();
    }

    // Determine if this page requires auth
    const requiresAuth = isProtectedPage(req.path);
    const isApi = req.path.startsWith('/api/');

    // Bypass: localhost gets user-level access automatically. The Electron
    // BrowserWindow always talks to 127.0.0.1 so this keeps local desktop
    // usage frictionless. LAN / public callers always go through auth.
    if (auth.isLocalhost(req)) {
        if (!req.account) req.account = { username: 'localhost', role: 'admin', localhost: true };
        req.localhost = true;
        return next();
    }

    // Optional strict mode: when `auth.required = true` in yacy.conf, gate
    // every /api/* request on a valid Bearer/cookie/Basic session — even
    // read-only endpoints like /api/crawl/stats. Disabled by default so a
    // fresh LAN install still works as an anonymous peer.
    const authRequired = sb.getBoolean('auth.required', false);

    if (requiresAuth || (isApi && authRequired)) {
        if (!req.account) {
            // Browser basic-auth challenge for HTML, JSON 401 for API
            if (isApi || req.xhr || (req.headers.accept || '').includes('application/json')) {
                return res.status(401).json({ error: 'unauthorized' });
            }
            res.set('WWW-Authenticate', 'Basic realm="YaCy Node"');
            return res.status(401).send('Unauthorized');
        }
    }
    next();
}
