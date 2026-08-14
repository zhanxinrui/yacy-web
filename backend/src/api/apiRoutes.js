// src/api/apiRoutes.js
// REST API routes for everything.
import { getSwitchboard } from '../core/Switchboard.js';
import { getSearchEngine } from '../search/SearchEngine.js';
import { getCrawlManager } from '../crawler/CrawlSwitchboard.js';
import { getAuth } from '../auth/AuthService.js';
import { getPeerManager } from '../peer/PeerManager.js';
import { getSolrAPI } from '../solr/solrApi.js';
import { getMCPServer } from '../mcp/mcpServer.js';
import { TOOLS as MCP_TOOLS } from '../mcp/mcpServer.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { urlStats, listUrls, deleteUrl, getUrl } from '../db/urlStore.js';
import { indexStats, clearAllIndex } from '../db/wordIndex.js';
import { buildPrompt, answerWithRAG, buildRAGContext } from '../ai/llmTools.js';
import { listMessages, messageStats, createMessage } from '../data/MessageBoard.js';
import { stats as blStats, listEntries as blList, addEntry as blAdd, removeEntry as blRemove } from '../data/Blacklist.js';
import { addBookmark, removeBookmark, clearBookmarks, listBookmarks, searchBookmarks } from '../data/BookmarksDB.js';
import { listCounters, getEventLog, eventLog, getDB } from '../db/database.js';
import { proxyURL } from '../proxy/urlProxy.js';
import { escapeXml } from '../servlets/servletsIndex.js';

export function setupApiRoutes(app) {
    const sb = getServerSwitch();

    // ---- Public ----
    app.get('/api/status', (req, res) => {
        const status = getSwitchboard().status();
        status.timestamp = Date.now();
        res.json(status);
    });

    app.get('/api/version', (req, res) => {
        res.json({
            name: 'YaCy Node',
            version: sb.getConfig('app.version', '2.0.0'),
            release: sb.getConfig('app.release', 'node-2.0.0'),
            nodeVersion: process.version,
            apiVersion: '1.0.0'
        });
    });

    app.get('/api/health', (req, res) => {
        res.json({ status: 'ok', uptime: process.uptime() });
    });

    app.get('/api/ping', (req, res) => {
        res.json({ pong: Date.now() });
    });

    // ---- Search ----
    app.get('/api/search', (req, res) => {
        const query = req.query.q || req.query.query || '';
        const limit = parseInt(req.query.limit || req.query.count || '10', 10);
        const offset = parseInt(req.query.offset || '0', 10);
        const contentDom = req.query.contentdom || null;
        const language = req.query.language || null;
        const search = getSearchEngine();
        const event = search.search(query, { limit, offset, contentDom, language });
        res.json({
            eventID: event.id,
            query,
            totalResults: event.results.totalCount,
            offset,
            maximumRecords: limit,
            durationMs: event.durationMs,
            results: event.results.items
        });
    });

    app.post('/api/search', (req, res) => {
        const query = req.body.q || req.body.query || '';
        const limit = parseInt(req.body.limit || '10', 10);
        const offset = parseInt(req.body.offset || '0', 10);
        const event = getSearchEngine().search(query, { limit, offset });
        res.json({ eventID: event.id, query, totalResults: event.results.totalCount, results: event.results.items });
    });

    app.get('/api/suggest', (req, res) => {
        const prefix = req.query.q || req.query.prefix || '';
        res.json({ prefix, suggestions: getSearchEngine().suggest(prefix) });
    });

    app.get('/api/didyoumean', (req, res) => {
        const q = req.query.q || req.query.query || '';
        res.json({ query: q, suggestions: getSearchEngine().didYouMean(q) });
    });

    // ---- Solr ----
    app.get('/solr/select', (req, res) => {
        res.json(getSolrAPI().select(req.query));
    });
    app.post('/solr/select', (req, res) => {
        res.json(getSolrAPI().select(req.body));
    });
    app.get('/solr/suggest', (req, res) => res.json(getSolrAPI().suggest(req.query.prefix || req.query.q)));
    app.get('/solr/schema', (req, res) => res.json(getSolrAPI().schema()));
    app.get('/solr/admin/ping', (req, res) => res.json({ status: 'OK' }));

    // ---- MCP ----
    app.post('/mcp', (req, res) => {
        const result = getMCPServer().handleRequest(req.body);
        if (result === null) return res.status(204).end();
        res.json(result);
    });
    app.get('/mcp/tools', (req, res) => res.json({ tools: MCP_TOOLS }));

    // ---- Index ----
    app.get('/api/index/stats', (req, res) => {
        res.json({
            urls: urlStats(),
            index: indexStats(),
            counters: listCounters()
        });
    });
    app.get('/api/index/urls', (req, res) => {
        const limit = parseInt(req.query.limit || '50', 10);
        const offset = parseInt(req.query.offset || '0', 10);
        res.json({ urls: listUrls({ limit, offset }) });
    });
    app.get('/api/index/url/:hash', (req, res) => {
        const url = getUrl(req.params.hash);
        if (!url) return res.status(404).json({ error: 'not_found' });
        res.json(url);
    });
    app.delete('/api/index/url/:hash', (req, res) => {
        deleteUrl(req.params.hash);
        eventLog('index.delete', `Deleted URL ${req.params.hash}`);
        res.json({ success: true });
    });
    app.post('/api/index/clear', (req, res) => {
        clearAllIndex();
        eventLog('index.clear', 'Cleared all index');
        res.json({ success: true });
    });

    // ---- Crawl ----
    app.get('/api/crawl/list', (req, res) => {
        const manager = getCrawlManager();
        const status = req.query.status || null;
        res.json({ crawls: manager.listCrawls({ status, limit: 100 }) });
    });
    app.get('/api/crawl', (req, res) => {
        const manager = getCrawlManager();
        const status = req.query.status || null;
        res.json({ crawls: manager.listCrawls({ status, limit: 100 }), stats: manager.crawlStats() });
    });
    app.get('/api/crawl/stats', (req, res) => res.json(getCrawlManager().crawlStats()));
    app.get('/api/crawl/:id', (req, res) => {
        const c = getCrawlManager().getCrawl(parseInt(req.params.id, 10));
        if (!c) return res.status(404).json({ error: 'not_found' });
        res.json(c);
    });
    app.post('/api/crawl/create', (req, res) => {
        const { url, depth, maxPages, maxPagesPerHost, maxFileSizeMb, filter } = req.body;
        if (!url) return res.status(400).json({ error: 'url required' });
        const id = getCrawlManager().createCrawl({
            name: req.body.name || `crawl-${Date.now()}`,
            baseUrl: url,
            depth: depth || 1,
            maxPages: maxPages || 100,
            maxPagesPerHost: maxPagesPerHost || 50,
            maxFileSizeMb: maxFileSizeMb || 32,
            filter: filter || null,
            initiator: req.account?.username || 'api'
        });
        eventLog('crawl.create', `Created crawl #${id} via API`);
        res.json({ crawlId: id, status: 'queued', url });
    });
    app.post('/api/crawl/:id/pause', (req, res) => {
        getCrawlManager().pauseCrawl(parseInt(req.params.id, 10));
        res.json({ success: true });
    });
    app.post('/api/crawl/:id/resume', (req, res) => {
        getCrawlManager().resumeCrawl(parseInt(req.params.id, 10));
        res.json({ success: true });
    });
    app.delete('/api/crawl/:id', (req, res) => {
        getCrawlManager().deleteCrawl(parseInt(req.params.id, 10));
        res.json({ success: true });
    });

    // ---- Auth ----
    app.post('/api/auth/login', (req, res) => {
        const { username, password } = req.body;
        const auth = getAuth();
        const account = auth.authenticate(username, password);
        if (!account) return res.status(401).json({ error: 'invalid_credentials' });
        const token = auth.issueToken(username, req.ip);
        const sessionId = auth.createSession(username, req.ip, req.headers['user-agent']);
        res.json({ success: true, token, sessionId, username: account.username, role: account.role });
    });
    app.post('/api/auth/logout', (req, res) => {
        if (req.cookies?.yacy_session) {
            getAuth().destroySession(req.cookies.yacy_session);
        }
        res.json({ success: true });
    });
    app.get('/api/auth/me', (req, res) => {
        res.json({ account: req.account || null, localhost: req.localhost || false });
    });
    app.get('/api/auth/accounts', (req, res) => res.json({ accounts: getAuth().listAccounts() }));
    app.post('/api/auth/accounts', (req, res) => {
        try {
            const id = getAuth().createAccount(req.body);
            res.json({ success: true, id });
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });
    app.delete('/api/auth/accounts/:username', (req, res) => {
        getAuth().deleteAccount(req.params.username);
        res.json({ success: true });
    });

    // ---- Peer ----
    app.get('/api/peers', (req, res) => {
        res.json({ peers: getPeerManager().listPeers({ limit: 100 }), stats: getPeerManager().peerStats() });
    });
    app.get('/api/network/stats', (req, res) => {
        const pm = getPeerManager();
        const stats = pm.peerStats();
        const myProfile = pm.myProfile();
        res.json({
            peers: stats,
            self: myProfile,
            uptime: Math.floor(process.uptime()),
            memory: process.memoryUsage(),
            platform: process.platform,
            nodeVersion: process.version
        });
    });
    app.get('/api/peers/profile', (req, res) => {
        res.json(getPeerManager().myProfile());
    });
    app.post('/api/peers/refresh', async (req, res) => {
        const count = await getPeerManager().refreshSeedList();
        res.json({ refreshed: count });
    });

    // ---- Bookmarks ----
    app.get('/api/bookmarks', (req, res) => {
        const username = req.account?.username || req.query.username || 'guest';
        res.json({ bookmarks: listBookmarks(username, { limit: 100 }) });
    });
    app.post('/api/bookmarks', (req, res) => {
        const username = req.account?.username || req.body.username || 'guest';
        const hash = addBookmark(username, req.body.url, req.body);
        res.json({ success: true, hash });
    });
    app.delete('/api/bookmarks', (req, res) => {
        const username = req.account?.username || req.body?.username || req.query?.username || 'guest';
        // Accept url from query string, body, or use 'clear' flag
        const url = req.body?.url || req.query?.url;
        if (req.query.clear === 'true' || req.body?.clear === true) {
            const n = clearBookmarks(username);
            return res.json({ success: true, deleted: n });
        }
        if (!url) {
            return res.status(400).json({ error: 'url required (or ?clear=true)' });
        }
        removeBookmark(username, url);
        res.json({ success: true });
    });

    // ---- YaCy-compatible bookmark sub-API (mirror net.yacy.htroot.api.bookmarks.*) ----
    // These endpoints are form/URL-encoded and respond in the legacy
    // prop.put(...) style (XML or JSON depending on the path). We always
    // return JSON for simplicity — the YaCy HTML pages don't depend on the
    // format of these sub-routes, only the bookmarks/posts/all output.
    const userFromReq = (req) => req.account?.username || req.body?.username || req.query?.username || 'guest';
    const requireAdmin = (req, res) => {
        const a = req.account || {};
        if (a.role === 'admin' || a.username === 'admin' || a.localhost) return true;
        res.status(401).json({ error: 'admin required' });
        return false;
    };

    // /api/bookmarks/posts/add_p — POST a new bookmark
    app.post('/api/bookmarks/posts/add_p', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const username = userFromReq(req);
        const url = req.body.url || req.query.url;
        if (!url) return res.status(400).json({ result: '0', error: 'url required' });
        const hash = addBookmark(username, url, {
            title: req.body.title || url,
            description: req.body.description || '',
            tags: req.body.tags || ''
        });
        res.json({ result: '1', hash });
    });

    // /api/bookmarks/posts/delete_p — remove a bookmark
    app.post('/api/bookmarks/posts/delete_p', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const username = userFromReq(req);
        const url = req.body.url || req.query.url;
        const urlhash = req.body.urlhash || req.query.urlhash;
        if (urlhash) {
            // direct hash deletion
            try {
                const db = getDB();
                const r = db.prepare('DELETE FROM bookmarks WHERE username = ? AND url_hash = ?').run(username, urlhash);
                return res.json({ result: r.changes > 0 ? '1' : '0' });
            } catch (e) { return res.status(500).json({ result: '0', error: e.message }); }
        }
        if (!url) return res.status(400).json({ result: '0', error: 'url or urlhash required' });
        try {
            removeBookmark(username, url);
            res.json({ result: '1' });
        } catch (e) {
            res.status(500).json({ result: '0', error: e.message });
        }
    });

    // /api/bookmarks/posts/get — return one bookmark
    app.get('/api/bookmarks/posts/get', (req, res) => {
        const username = userFromReq(req);
        const url = req.query.url;
        if (!url) return res.status(400).json({ error: 'url required' });
        const list = listBookmarks(username, { limit: 1 }).filter(b => b.url === url);
        if (!list.length) return res.json({ post: null });
        res.json({ post: list[0] });
    });

    // /api/bookmarks/posts/all — list all bookmarks
    app.get('/api/bookmarks/posts/all', (req, res) => {
        const username = userFromReq(req);
        const tag = req.query.tag;
        let list = listBookmarks(username, { limit: 1000 });
        if (tag) {
            const t = String(tag).toLowerCase();
            list = list.filter(b => String(b.tags || '').toLowerCase().split(',').includes(t));
        }
        const extended = req.query.extendedXML !== undefined;
        res.json({
            posts: list.map((b, i) => ({
                id: i,
                url: b.url,
                title: b.title,
                description: b.description,
                md5: b.url_hash,
                time: new Date(b.created_at || 0).toISOString(),
                tags: String(b.tags || '').replace(/,/g, ' '),
                isExtended: extended ? '1' : '0',
                isExtended_private: extended ? (b.public ? 'false' : 'true') : undefined
            })),
            count: list.length
        });
    });

    // /api/bookmarks/tags/getTag — list all tags
    app.get('/api/bookmarks/tags/getTag', (req, res) => {
        const username = userFromReq(req);
        const list = listBookmarks(username, { limit: 1000 });
        const counts = {};
        for (const b of list) {
            const tags = String(b.tags || '').split(',').map(s => s.trim()).filter(Boolean);
            for (const t of tags) counts[t] = (counts[t] || 0) + 1;
        }
        const tags = Object.entries(counts).map(([name, count]) => ({ name, count }));
        res.json({ tags });
    });

    // /api/bookmarks/tags/addTag_p — attach a tag to a bookmark
    app.post('/api/bookmarks/tags/addTag_p', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const username = userFromReq(req);
        const url = req.body.url || req.query.url;
        const tag = (req.body.tag || req.query.tag || '').toString().trim();
        if (!url || !tag) return res.status(400).json({ result: '0', error: 'url and tag required' });
        const list = listBookmarks(username, { limit: 1 }).filter(b => b.url === url);
        if (!list.length) return res.json({ result: '0', error: 'bookmark not found' });
        const b = list[0];
        const tags = String(b.tags || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!tags.includes(tag)) tags.push(tag);
        addBookmark(username, url, { title: b.title, description: b.description, tags: tags.join(',') });
        res.json({ result: '1' });
    });

    // /api/bookmarks/tags/editTag_p — rename a tag
    app.post('/api/bookmarks/tags/editTag_p', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const username = userFromReq(req);
        const oldTag = (req.body.old || req.query.old || '').toString().trim();
        const newTag = (req.body.new || req.query.new || '').toString().trim();
        if (!oldTag || !newTag) return res.status(400).json({ result: '0', error: 'old and new required' });
        const db = getDB();
        const rows = db.prepare('SELECT url_hash, url, title, description, tags FROM bookmarks WHERE username = ?').all(username);
        let updated = 0;
        for (const r of rows) {
            const tags = String(r.tags || '').split(',').map(s => s.trim()).filter(Boolean);
            const i = tags.indexOf(oldTag);
            if (i === -1) continue;
            tags[i] = newTag;
            addBookmark(username, r.url, { title: r.title, description: r.description, tags: tags.join(',') });
            updated++;
        }
        res.json({ result: '1', updated });
    });

    // /api/bookmarks/xbel/xbel — XBEL export
    app.get('/api/bookmarks/xbel/xbel', (req, res) => {
        const username = userFromReq(req);
        const list = listBookmarks(username, { limit: 1000 });
        const items = list.map(b => `    <book href="${escapeXml(b.url || '')}">
      <title>${escapeXml(b.title || b.url || '')}</title>
      <desc>${escapeXml(b.description || '')}</desc>
      <info>
        <metadata owner="user">${escapeXml(b.tags || '')}</metadata>
      </info>
    </book>`).join('\n');
        const xbel = `<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0">
${items}
</xbel>`;
        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.send(xbel);
    });

    // ---- Messages ----
    app.get('/api/messages', (req, res) => {
        res.json({ messages: listMessages({ limit: 100 }), stats: messageStats() });
    });
    app.post('/api/messages', (req, res) => {
        const id = createMessage(req.body);
        res.json({ success: true, id });
    });

    // ---- Blacklist ----
    app.get('/api/blacklist', (req, res) => res.json({ entries: blList({ limit: 200 }), stats: blStats() }));
    app.post('/api/blacklist', (req, res) => {
        blAdd(req.body);
        res.json({ success: true });
    });
    app.delete('/api/blacklist', (req, res) => {
        blRemove(req.body.category, req.body.urlPattern);
        res.json({ success: true });
    });

    // ---- Config ----
    app.get('/api/config', (req, res) => res.json(getServerSwitch().toJSON()));
    app.get('/api/config/:key', (req, res) => res.json({ key: req.params.key, value: getServerSwitch().getConfig(req.params.key) }));
    app.post('/api/config/:key', (req, res) => {
        getServerSwitch().setConfig(req.params.key, req.body.value);
        getServerSwitch().config.save();
        res.json({ success: true });
    });
    app.delete('/api/config/:key', (req, res) => {
        getServerSwitch().removeConfig(req.params.key);
        getServerSwitch().config.save();
        res.json({ success: true });
    });

    // ---- AI/RAG ----
    app.post('/api/ai/rag', async (req, res) => {
        const { query, limit = 5 } = req.body;
        if (!query) return res.status(400).json({ error: 'query required' });
        const ctx = buildRAGContext(query, { limit });
        res.json(ctx);
    });
    app.post('/api/ai/prompt', async (req, res) => {
        const prompt = buildPrompt(req.body.query, req.body);
        res.json(prompt);
    });
    app.post('/api/ai/answer', async (req, res) => {
        const llmCall = req.body.llmCall; // not used server-side
        const result = await answerWithRAG(req.body.query, null, req.body);
        res.json(result);
    });
    app.get('/api/ai/tools', (req, res) => {
        res.json({ tools: MCP_TOOLS, count: MCP_TOOLS.length });
    });

    // ---- Logs ----
    app.get('/api/logs', (req, res) => {
        res.json({ events: getEventLog(parseInt(req.query.limit || '100', 10), req.query.type) });
    });

    // ---- Proxy ----
    app.get('/proxy', async (req, res) => {
        const url = req.query.url;
        if (!url) return res.status(400).json({ error: 'url required' });
        try {
            const result = await proxyURL(url, { maxBytes: 8 * 1024 * 1024 });
            if (!result.success) return res.status(502).json({ error: result.error });
            res.set('Content-Type', result.contentType || 'application/octet-stream');
            return res.send(Buffer.from(result.body));
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- LLM admin passthrough proxy (Ollama / OpenAI-compatible) ----
    // Mirrors the original YaCy LLMAdminProxyServlet. The /api/tags,
    // /api/pull, /api/delete and /api/show endpoints are forwarded 1:1
    // to the hoststub provided in the request when the caller is an
    // admin. Without a hoststub we fall back to listing the YaCy-built-in
    // model names (LLM usage classes).
    const LLM_PROXY_PATHS = new Set(['/api/tags', '/api/show', '/api/pull', '/api/delete']);
    const LLM_PROBE_PATHS = new Set(['/api/tags']);

    async function llmPassthrough(req, res, targetPath) {
        const hoststub = (req.query.hoststub || req.headers['x-llm-hoststub'] || '').toString().trim().replace(/\/+$/, '');
        const isAdmin = req.account && (req.account.username === 'admin' || req.account.role === 'admin');

        // Public mode (no hoststub): return local "model" list.
        if (!hoststub) {
            const models = MCP_TOOLS.map(t => ({
                name: t.name,
                model: t.name,
                description: t.description || '',
                size: 0,
                modified_at: new Date(0).toISOString()
            }));
            res.set('Content-Type', 'application/json; charset=utf-8');
            return res.json({ models });
        }

        // Admin passthrough mode requires admin auth.
        if (!isAdmin) {
            return res.status(403).json({ error: 'Admin required for hoststub passthrough' });
        }
        if (!LLM_PROXY_PATHS.has(targetPath) && !LLM_PROBE_PATHS.has(targetPath)) {
            return res.status(403).json({ error: 'Path not allowed' });
        }

        const apiKey = sb.getConfig('llm.apiKey', '');
        const upstream = hoststub + targetPath;
        try {
            const headers = { 'Accept': req.headers.accept || 'application/json' };
            if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
            const init = { method: req.method, headers };
            if (req.method === 'POST' && req.body && Object.keys(req.body).length) {
                init.body = JSON.stringify(req.body);
                headers['Content-Type'] = 'application/json';
            }
            const r = await fetch(upstream, init);
            res.status(r.status);
            const ct = r.headers.get('content-type') || 'application/json';
            res.set('Content-Type', ct);
            if (ct.includes('ndjson') || ct.includes('json')) {
                // stream when possible so the UI gets progressive output
                const buf = await r.arrayBuffer();
                return res.send(Buffer.from(buf));
            }
            const buf = await r.arrayBuffer();
            return res.send(Buffer.from(buf));
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    }

    // GET /api/tags
    app.get('/api/tags', (req, res) => llmPassthrough(req, res, '/api/tags'));
    // POST /api/show
    app.post('/api/show', (req, res) => llmPassthrough(req, res, '/api/show'));
    // POST /api/pull (streamed back as ndjson)
    app.post('/api/pull', (req, res) => llmPassthrough(req, res, '/api/pull'));
    // DELETE /api/delete
    app.delete('/api/delete', (req, res) => llmPassthrough(req, res, '/api/delete'));

    // ---- WebSocket proxy for stats ----
    // (handled separately in index.js)
}
