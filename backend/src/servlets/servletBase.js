// src/servlets/servletBase.js
// Base servlet framework. Mirrors net.yacy.http.servlets.YaCyDefaultServlet
import { loadTemplate, render } from '../template/TemplateEngine.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { ServerObjects } from '../core/serverObjects.js';

export class ServletBase {
    constructor() {
        this.sb = getServerSwitch();
    }

    /**
     * Subclasses can override `handle(req, res)` for full custom logic.
     * Or `populate(req, post)` to fill serverObjects and a template name.
     */
    async handle(req, res) {
        const post = this._parseRequest(req);
        const so = new ServerObjects(post);
        const templateName = this.getTemplate();
        const template = templateName ? loadTemplate(templateName) : null;
        const env = this._envFromRequest(req);
        const format = this._formatFromRequest(req, templateName);
        try {
            await this.populate(so, post, req, env);
            if (format === 'json' || (req.headers.accept || '').includes('application/json') && !templateName) {
                return res.json(this._soToJson(so, post));
            }
            if (template) {
                const html = render(template, so, {}, env);
                return res.type('text/html').send(html);
            }
            return res.json(this._soToJson(so, post));
        } catch (e) {
            res.status(500).type('text/plain').send(`Servlet error: ${e.message}\n${e.stack}`);
        }
    }

    /**
     * Override to populate ServerObjects for the template.
     */
    async populate(so, post, req, env) { /* override */ }

    /**
     * Override to return the template name (without path).
     * Default null = JSON only.
     */
    getTemplate() { return null; }

    _parseRequest(req) {
        const data = { ...(req.query || {}), ...(req.body || {}) };
        // Convert arrays
        for (const [k, v] of Object.entries(data)) {
            if (v === undefined || v === null) data[k] = '';
        }
        return data;
    }

    _envFromRequest(req) {
        const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
        const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
        const port = host.includes(':') ? parseInt(host.split(':').pop(), 10) : null;
        return {
            baseUrl: `${proto}://${host}`,
            host: host.split(':')[0],
            port: port || (proto === 'https' ? 443 : 80),
            protocol: proto
        };
    }

    _formatFromRequest(req, templateName) {
        const accept = req.headers.accept || '';
        if (req.query.format === 'json') return 'json';
        if (req.query.format === 'xml') return 'xml';
        if (req.query.format === 'rss') return 'rss';
        if (req.query.format === 'atom') return 'atom';
        if (req.query.format === 'txt') return 'txt';
        if (accept.includes('application/json')) return 'json';
        if (templateName && templateName.endsWith('.json')) return 'json';
        if (templateName && templateName.endsWith('.xml')) return 'xml';
        if (templateName && templateName.endsWith('.rss')) return 'rss';
        if (templateName && templateName.endsWith('.atom')) return 'atom';
        if (templateName && templateName.endsWith('.txt')) return 'txt';
        return 'html';
    }

    _soToJson(so, post) {
        // Combine values + lists + maps for JSON output
        return {
            values: { ...so._values },
            lists: { ...so._lists },
            maps: { ...so._maps }
        };
    }
}
