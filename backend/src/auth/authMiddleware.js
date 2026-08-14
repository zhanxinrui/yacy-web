// src/auth/authMiddleware.js
// Express middleware for authentication
import { getAuth } from './AuthService.js';
import { getServerSwitch } from '../core/serverSwitch.js';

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

    // Determine if this page requires auth
    const requiresAuth = isProtectedPage(req.path);
    const isApi = req.path.startsWith('/api/');

    const account = auth.authenticateRequest(req);
    req.account = account;

    // Bypass: localhost gets user-level access automatically
    if (auth.isLocalhost(req)) {
        if (!req.account) req.account = { username: 'localhost', role: 'admin', localhost: true };
        req.localhost = true;
        return next();
    }

    if (requiresAuth || isApi) {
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
