// src/proxy/urlProxy.js
// URL proxy & HTTPS proxy. Mirrors net.yacy.http.servlets.UrlProxyServlet + HTTPDProxyHandler
import { fetchURL } from '../crawler/HTTPLoader.js';

/**
 * Fetch a URL on behalf of the client (proxy through YaCy).
 */
export async function proxyURL(url, options = {}) {
    const { timeout = 30000, maxBytes = 16 * 1024 * 1024, allowLocalhost = false } = options;
    const result = await fetchURL(url, {
        timeout,
        maxBytes,
        skipRobots: true,
        allowLocalhost,
        userAgent: 'YaCy-Proxy/2.0'
    });
    if (result.error) {
        return { success: false, error: result.error, status: 500 };
    }
    return {
        success: true,
        status: result.status,
        contentType: result.contentType,
        body: result.body,
        headers: result.headers,
        size: result.body ? result.body.length : 0
    };
}

/**
 * Convert URL to /proxy/ form for hiding the original URL.
 */
export function proxyUrlEncoded(targetUrl) {
    return '/goto_p.html?url=' + encodeURIComponent(targetUrl);
}
