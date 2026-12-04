// src/api/apiRoutes.js
// REST API routes for everything.
import path from 'path';
import fs from 'fs';
import { getSwitchboard } from '../core/Switchboard.js';
import { getSearchEngine } from '../search/SearchEngine.js';
import { getCrawlManager } from '../crawler/CrawlSwitchboard.js';
import { getAuth } from '../auth/AuthService.js';
import { getPeerManager } from '../peer/PeerManager.js';
import { remoteSearch as remoteP2PSearch, mergeResults, remoteSearchCacheStats, clearRemoteSearchCache } from '../peer/RemoteSearch.js';
import { publicSearch, PUBLIC_SOURCES, publicSearchCacheStats, clearPublicSearchCache } from '../peer/PublicSearch.js';
import { getSolrAPI } from '../solr/solrApi.js';
import { getMCPServer } from '../mcp/mcpServer.js';
import { TOOLS as MCP_TOOLS } from '../mcp/mcpServer.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { urlStats, listUrls, deleteUrl, getUrl, findDuplicateGroups, mergeDuplicates, dedupAll } from '../db/urlStore.js';
import { indexStats, clearAllIndex } from '../db/wordIndex.js';
import { buildPrompt, answerWithRAG, buildRAGContext, getLLMConfig, listLLMModels } from '../ai/llmTools.js';
import { listMessages, messageStats, createMessage } from '../data/MessageBoard.js';
import { stats as blStats, listEntries as blList, addEntry as blAdd, removeEntry as blRemove } from '../data/Blacklist.js';
import {
    listCidrs as ipblList,
    countCidrs as ipblCount,
    addCidr as ipblAdd,
    removeCidr as ipblRemove,
    setCidrActivated as ipblSetActivated,
    resolveHost as ipblResolve,
    findIpRule as ipblFindRule,
    ruleHits as ipblRuleHits
} from '../data/ipBlacklist.js';
import { parsePortSpec, MAX_SCAN_PORTS } from '../crawler/scanSafety.js';
import { addBookmark, removeBookmark, clearBookmarks, listBookmarks, searchBookmarks } from '../data/BookmarksDB.js';
import { listCounters, getEventLog, eventLog, getDB, recordSearchQuery, topSearchQueries } from '../db/database.js';
import { proxyURL } from '../proxy/urlProxy.js';
import { escapeXml } from '../servlets/servletsIndex.js';
import { registerRecrawlRoutes } from './recrawlRoutes.js';
import { getConfig } from '../config/configManager.js';

// Snapshot of the most recent P2P distributed search. The NetworkPage
// polls `/api/search/p2p/status` to render the "live search across the
// network" indicator without firing its own remote search.
let _lastP2PSearch = {
    query: '',
    limit: 10,
    offset: 0,
    total: 0,
    remoteHits: 0,
    peersQueried: 0,
    peersOk: 0,
    peerStats: [],
    durationMs: 0,
    timedOut: false,
    disabled: false,
    lastError: null,
    updatedAt: 0
};

// ---- IP overview helpers ----
// One range table, two consumers. The classification was previously written
// three times -- SQL LIKE exclusions, _isPrivateIp, and the frontend's
// segment colouring -- and they disagreed: SQL excluded loopback only, JS
// matched CGNAT as a bare `startsWith('fc')`, and the frontend knew RFC1918
// but not CGNAT or 0.0.0.0/8. A site shown under "public" that is actually
// CGNAT, or a chart bar coloured the wrong way, is exactly the quiet lie an
// overview panel must not tell.
//
// Each entry is either a literal dotted prefix (matched as `p.` in JS, as
// `'p.%'`/`'p'` in SQL) or an octet range on a given first octet. The SQL
// half is generated from the same data, so a new range cannot be added to
// one side and forgotten in the other.
//
// Exported for scripts/verify-ip-overview.js, which asserts the SQL and the
// JS halves agree. They are internal to this file otherwise.
export const PRIVATE_RANGES = [
    { prefixes: ['10', '127', '169.254', '192.168', '0'] },
    { first: 172, lo: 16, hi: 31 },        // 172.16.0.0/12
    { first: 100, lo: 64, hi: 127 }        // 100.64.0.0/10 (CGNAT)
];
const PRIVATE_V6 = ['::1', 'fc', 'fd', 'fe80:'];

export function _ipToSlash24(ip) {
    if (typeof ip !== 'string') return null;
    const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    // All four octets are range-checked, not just the first three. The
    // rollup only names the segment after the first three, so a bare
    // slice(1, 4) would happily file 1.2.3.256 under "1.2.3" — and a
    // malformed address in a network chart is worse than a missing one,
    // because it looks like a real /24 you have touched.
    const [a, b, c, d] = m.slice(1, 5).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return null;
    return `${a}.${b}.${c}`;
}

export function _isPrivateIp(ip) {
    if (typeof ip !== 'string' || !ip) return false;
    const lower = ip.toLowerCase();
    // Any v6 form carries a colon; none of them can collide with a dotted
    // quad, so the v6 test is a separate branch rather than a prefix race.
    if (lower.includes(':')) {
        // Node reports an IPv4 peer on a dual-stack socket as ::ffff:a.b.c.d,
        // so a mapped v4 must be classified by its v4 rules, not dropped into
        // the v6 prefix list (which would call every mapped public address
        // non-local and every mapped private one non-local too).
        const mapped = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
        if (mapped) return _isPrivateIp(mapped[1]);
        return PRIVATE_V6.some((p) => lower === p || lower.startsWith(p));
    }
    for (const r of PRIVATE_RANGES) {
        if (r.prefixes && r.prefixes.some((p) => lower === p || lower.startsWith(`${p}.`))) return true;
        if (r.first !== undefined) {
            const m = lower.match(/^(\d{1,3})\.(\d{1,3})\./);
            if (m && Number(m[1]) === r.first) {
                const second = Number(m[2]);
                if (second >= r.lo && second <= r.hi) return true;
            }
        }
    }
    return false;
}

// The same table as SQLite predicates: one disjunct per range, OR-joined and
// then negated as a group. Joining the disjuncts with AND NOT instead would
// build `NOT a AND NOT b AND ...`, which is only true for an address in
// *every* range at once -- i.e. nothing is ever excluded and the filter is
// silently inert. Prefix entries need no enumeration; an octet range expands
// to one LIKE per value, which is what previously went wrong by hand (only
// 172.16-19 and 172.30-31 were written out, and CGNAT stopped at 100.6x, so
// 172.20-29 and 100.70-127 leaked).
export function _privateSqlPredicate(column) {
    const parts = [];
    for (const r of PRIVATE_RANGES) {
        if (r.prefixes) {
            for (const p of r.prefixes) parts.push(`${column} = '${p}' OR ${column} LIKE '${p}.%'`);
        } else {
            for (let v = r.lo; v <= r.hi; v++) parts.push(`${column} LIKE '${r.first}.${v}.%'`);
        }
    }
    return parts.join(' OR ');
}

// Applied to the sites query. Private rows are excluded in SQL rather than
// in JS after the LIMIT, because grouping happens under the LIMIT: filtering
// afterwards would silently shrink the public table to whatever the private
// sites happened to sort first.
//
// The predicate is one bracketed NOT over the OR-list of ranges. Written as
// `AND (NOT (a OR b OR ...))` rather than `AND NOT (...)` so the whole thing
// is a single parenthesised operand: a bare `AND NOT (a OR b)` spliced after
// other AND-ed conditions invites an edit that appends ` OR ...` at the end,
// and OR binds looser than AND -- that would re-admit rows the earlier
// conditions rejected. NULL/empty host_ip is already excluded upstream, so
// nothing here needs to re-admit it.
export const PUBLIC_IP_WHERE = `AND (NOT (${_privateSqlPredicate('host_ip')}))`;

// Segment rollup: /24 for IPv4, computed in JS because SQLite lacks portable
// CIDR math. `count` is distinct addresses in the segment and `hosts` is site
// rows reached through them.
//
// Three things this had wrong before, all of which inflated the one number an
// operator reads as "how much of the network did we touch":
//   * lan_hosts is keyed on (ip, port), so a device answering on four ports
//     counted as four addresses.
//   * an address present in both the site table and the inventory was counted
//     by both passes.
//   * `hosts` was summed per inventory row, double-adding a public IP that
//     also appears locally.
// Addresses are therefore collected per segment in a shared set and counted
// once; site rows only come from the sites grouping. Exported so the verify
// script exercises this exact fold rather than a fourth hand copy that would
// agree with itself and disagree with the app.
export function rollupSegments(publicRows, lanHosts) {
    const segMap = new Map();
    const segIps = new Map();
    const noteSeg = (ip, isLan) => {
        const seg = _ipToSlash24(ip);
        if (!seg) return null;
        let cur = segMap.get(seg);
        if (!cur) {
            cur = { cidr: seg, kind: isLan ? 'lan' : 'public', count: 0, hosts: 0 };
            segMap.set(seg, cur);
            segIps.set(seg, new Set());
        }
        // The inventory is authoritative about locality: a segment it covers
        // is local even if a site happened to resolve there.
        if (isLan) cur.kind = 'lan';
        return cur;
    };
    for (const r of publicRows) {
        const cur = noteSeg(r.ip, _isPrivateIp(r.ip));
        if (!cur) continue;
        const ips = segIps.get(cur.cidr);
        if (!ips.has(r.ip)) { ips.add(r.ip); cur.count += 1; }
        cur.hosts += r.hostsCount;
    }
    for (const h of lanHosts) {
        const cur = noteSeg(h.ip, true);
        if (!cur) continue;
        const ips = segIps.get(cur.cidr);
        if (!ips.has(h.ip)) { ips.add(h.ip); cur.count += 1; }
    }
    return [...segMap.values()]
        .sort((a, b) => (b.count - a.count) || (b.hosts - a.hosts))
        .slice(0, 20);
}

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

    // ---- System: where the user's data actually lives ----
    // The whole point of this endpoint is to answer "where is my data
    // and will reinstalling wipe it?". Returns the absolute path,
    // whether the sqlite db was found there, and the on-disk size of
    // the most important subdirs (INDEX/SETTINGS/HTCACHE).
    app.get('/api/system/data-info', (req, res) => {
        let dataDir;
        try { dataDir = getConfig().dataDir; } catch (_) { dataDir = sb.getConfig('app.dataDir'); }
        const dbPath = path.join(dataDir, 'INDEX', 'yacy-index.db');
        const confPath = path.join(dataDir, 'SETTINGS', 'yacy.conf');
        const dbExists = fs.existsSync(dbPath);
        const confExists = fs.existsSync(confPath);
        let dbBytes = 0;
        try { dbBytes = fs.statSync(dbPath).size; } catch (_) { /* ignore */ }
        const dirSize = (dir) => {
            let total = 0;
            let count = 0;
            const walk = (p) => {
                try {
                    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
                        if (entry.isDirectory()) walk(path.join(p, entry.name));
                        else { total += entry.size || 0; count++; }
                    }
                } catch (_) { /* ignore */ }
            };
            walk(path.join(dataDir, dir));
            return { bytes: total, files: count };
        };
        res.json({
            dataDir,
            dbExists,
            confExists,
            dbBytes,
            dbPath,
            confPath,
            indexSize: dirSize('INDEX'),
            htCacheSize: dirSize('HTCACHE'),
            settingsSize: dirSize('SETTINGS'),
            // If the data dir is inside an Electron userData path,
            // explain why — that's the contract that keeps it safe
            // across reinstalls.
            insideUserData: /YaCy Node[/\\]?DATA$/i.test(dataDir)
        });
    });

    // ---- System: create a snapshot of the data dir ----
    // Copies INDEX/SETTINGS into DATA/BACKUP/<timestamp> so the user
    // can paste it back if anything goes wrong after an upgrade.
    app.post('/api/system/backup', (req, res) => {
        let dataDir;
        try { dataDir = getConfig().dataDir; } catch (_) { dataDir = sb.getConfig('app.dataDir'); }
        try {
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const target = path.join(dataDir, 'BACKUP', ts);
            fs.mkdirSync(target, { recursive: true });
            const copyDir = (sub) => {
                const src = path.join(dataDir, sub);
                if (!fs.existsSync(src)) return null;
                const dst = path.join(target, sub);
                fs.cpSync(src, dst, { recursive: true });
                return dst;
            };
            const copied = [];
            for (const sub of ['INDEX', 'SETTINGS']) {
                const p = copyDir(sub);
                if (p) copied.push(p);
            }
            res.json({ success: true, path: target, copied });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- Search ----
    app.get('/api/search', async (req, res) => {
        const query = req.query.q || req.query.query || '';
        const limit = parseInt(req.query.limit || req.query.count || '10', 10);
        const offset = parseInt(req.query.offset || '0', 10);
        const contentDom = req.query.contentdom || null;
        const language = req.query.language || null;
        const search = getSearchEngine();
        const event = search.search(query, { limit, offset, contentDom, language });
        // Run P2P fan-out and public web search fallback in parallel so
        // the user sees the union of both within `maxtime` ms, not the
        // sum of all upstreams.
        const sb = getServerSwitch();
        const wantPublic = sb.getConfig('search.public', 'true') !== 'false';
        // ?refresh=1 forces a cache miss on the public-source layer so
        // the user can re-query without waiting for the LRU TTL.
        const bypassCache = req.query.refresh === '1' || req.query.refresh === 'true';
        // Lightweight popularity log. Skip on cache hits (we don't want to
        // inflate the count of the same query every 60 seconds while it
        // lives in the LRU).
        if (!bypassCache && query && query.trim().length >= 2) {
            // Only count "real" searches, not refresh-spam.
            recordSearchQuery(query);
        }
        const p2pPromise = remoteP2PSearch(query, { limit, offset, bypassCache });
        const publicPromise = wantPublic
            ? publicSearch(query, { limit, bypassCache })
            : Promise.resolve({ items: [], sources: [], totalRemote: 0, peerCount: 0, okCount: 0, durationMs: 0, disabled: true, cacheHit: false });
        const [remote, publicRes] = await Promise.all([p2pPromise, publicPromise]);
        // Merge order: local first, then P2P, then public. The merge
        // function already dedupes by URL/hash so cross-source overlaps
        // collapse cleanly.
        const merged = mergeResults(event.results.items, remote.items, { limit });
        const withPublic = mergeResults(merged.items, publicRes.items, { limit });
        // Stash the last P2P search so the NetworkPage can render live
        // counters without doing its own fan-out.
        const peerStats = [
            ...remote.peerStats.map(p => ({ ...p, kind: 'p2p' })),
            ...publicRes.sources.map(p => ({ ...p, kind: 'public' }))
        ];
        _lastP2PSearch = {
            query,
            limit,
            offset,
            total: event.results.totalCount,
            remoteHits: merged.remoteCount + publicRes.items.length,
            peersQueried: remote.peerCount + publicRes.peerCount,
            peersOk: remote.okCount + publicRes.okCount,
            peerStats,
            durationMs: Math.max(remote.durationMs, publicRes.durationMs),
            timedOut: remote.timedOut,
            disabled: remote.disabled || publicRes.disabled || false,
            lastError: peerStats.find(p => !p.ok)?.error || null,
            publicCacheHit: publicRes.cacheHit === true,
            p2pCacheHit: remote.cacheHit === true,
            updatedAt: Date.now()
        };
        res.json({
            eventID: event.id,
            query,
            totalResults: event.results.totalCount + publicRes.totalRemote,
            offset,
            maximumRecords: limit,
            durationMs: event.durationMs,
            results: withPublic.items,
            local: {
                count: merged.localCount,
                durationMs: event.durationMs
            },
            p2p: {
                peerCount: remote.peerCount,
                okCount: remote.okCount,
                remoteCount: merged.remoteCount,
                totalRemote: remote.totalRemote,
                durationMs: remote.durationMs,
                timedOut: remote.timedOut,
                disabled: remote.disabled || false,
                peers: remote.peerStats,
                cacheHit: remote.cacheHit === true
            },
            public: {
                sources: publicRes.sources,
                peerCount: publicRes.peerCount,
                okCount: publicRes.okCount,
                remoteCount: publicRes.items.length,
                durationMs: publicRes.durationMs,
                disabled: publicRes.disabled || false,
                available: PUBLIC_SOURCES,
                cacheHit: publicRes.cacheHit === true
            }
        });
    });

    // Snapshot of the most recent distributed search. Used by the
    // NetworkPage so the user can see how many remote peers contributed to
    // the last query (and how many are currently reachable).
    app.get('/api/search/p2p/status', (req, res) => {
        res.json(_lastP2PSearch);
    });

    // Cache inspector — shows in-process LRU state. Useful for verifying
    // that repeated queries are actually being served from memory.
    app.get('/api/search/cache', (req, res) => {
        res.json({
            public: publicSearchCacheStats(),
            p2p: remoteSearchCacheStats()
        });
    });

    // Admin endpoint: drop the public-search LRU cache. Requires auth.
    app.post('/api/search/cache/clear', (req, res) => {
        const auth = getAuth();
        if (!auth.isAuthenticated(req) && !auth.isLoopback(req)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        clearPublicSearchCache();
        clearRemoteSearchCache();
        res.json({
            success: true,
            public: publicSearchCacheStats(),
            p2p: remoteSearchCacheStats()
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

    // Top trending search queries (last 24h by default). Used by the
    // empty-state landing page on the search UI to suggest "what other
    // people are searching for right now".
    app.get('/api/search/trending', (req, res) => {
        const limit = parseInt(req.query.limit || '10', 10);
        const windowHours = parseFloat(req.query.windowHours || '24');
        const windowMs = Math.max(60 * 1000, windowHours * 3600 * 1000);
        const rows = topSearchQueries({ limit, windowMs });
        // If we don't have enough history yet, fall back to the most
        // frequent words in the local index so the page never looks empty.
        let suggestions = rows.map(r => r.query);
        if (suggestions.length < limit) {
            const db = getDB();
            const needed = limit - suggestions.length;
            const existing = new Set(suggestions.map(s => s.toLowerCase()));
            const candidates = db.prepare(`
                SELECT word FROM words
                WHERE length(word) >= 4
                ORDER BY freq DESC LIMIT 50
            `).all();
            for (const c of candidates) {
                if (suggestions.length >= limit) break;
                const w = String(c.word || '').toLowerCase();
                if (existing.has(w)) continue;
                suggestions.push(c.word);
            }
        }
        res.json({
            suggestions,
            windowHours,
            count: rows.length
        });
    });

    app.get('/api/didyoumean', (req, res) => {
        const q = req.query.q || req.query.query || '';
        res.json({ query: q, suggestions: getSearchEngine().didYouMean(q) });
    });

    // ---- Solr ----
    // When called with ?shard=<peer-hash> we know this request is from a
    // remote peer in the YaCy network. We tag the response so the peer can
    // correctly attribute results to us, and avoid recursive fan-out.
    app.get('/solr/select', async (req, res) => {
        const isRemote = !!req.query.shard;
        if (isRemote) {
            req.query.distrib = 'false';
        }
        const result = getSolrAPI().select(req.query);
        if (isRemote) {
            result.responseHeader.shard = getServerSwitch().getConfig('peer.hash', '') || 'anonymous';
        }
        res.json(result);
    });
    app.post('/solr/select', async (req, res) => {
        const isRemote = !!req.body.shard;
        if (isRemote) req.body.distrib = 'false';
        const result = getSolrAPI().select(req.body);
        if (isRemote) {
            result.responseHeader.shard = getServerSwitch().getConfig('peer.hash', '') || 'anonymous';
        }
        res.json(result);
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
    // List URLs in the index with pagination + simple search. The
    // response shape is normalised for the React frontend so it can
    // render columns without doing case conversions on every row.
    app.get('/api/index/urls', (req, res) => {
        const limit = Math.max(1, Math.min(parseInt(req.query.limit || '25', 10) || 25, 500));
        const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
        const q = (req.query.q || '').toString().trim();
        const result = listUrls({ limit, offset, q: q || null });
        res.json({
            urls: result.rows,
            total: result.total,
            limit,
            offset,
            q: q || null
        });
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

    // ---- Dedup ----
    // Return groups of URL rows that canonicalise to the same value
    // (e.g. same page fetched with vs without trailing slash, or with
    // vs without UTM tracking params). Largest groups first.
    app.get('/api/index/duplicates', (req, res) => {
        try {
            const limit = Math.max(1, Math.min(parseInt(req.query.limit || '50', 10) || 50, 500));
            const groups = findDuplicateGroups({ limit });
            res.json({ groups, count: groups.length });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Merge a list of url_hashes into a single canonical row.
    // Body: { hashes: ["...", "..."] }
    app.post('/api/index/duplicates/merge', (req, res) => {
        try {
            const hashes = Array.isArray(req.body?.hashes) ? req.body.hashes : [];
            if (hashes.length < 2) {
                return res.status(400).json({ error: 'hashes[] of length >= 2 required' });
            }
            const result = mergeDuplicates(hashes);
            eventLog('index.dedup.merge', `Merged ${result.removed.length} duplicate rows`);
            res.json({ success: true, ...result });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Bulk dedup — scans every row, finds canonical duplicates, and
    // merges them. Supports ?dryRun=1 to preview without writing.
    app.post('/api/index/dedup', (req, res) => {
        try {
            const dryRun = req.body?.dryRun !== false && req.query.dryRun !== 'false';
            const result = dedupAll({ dryRun });
            if (!dryRun) {
                eventLog('index.dedup.bulk', `Bulk-deduped ${result.merged} rows (${result.groups} groups)`);
            }
            res.json({ success: true, dryRun, ...result });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- Crawl ----
    // All crawler endpoints return rows normalised to camelCase so the
    // React table columns don't have to convert every field by hand.
    // The DB columns stay snake_case; the converter below is the
    // single source of truth.
    const normalizeCrawl = (row) => row ? {
        id: row.id,
        name: row.name,
        baseUrl: row.base_url,
        depth: row.depth,
        maxPages: row.max_pages,
        maxPagesPerHost: row.max_pages_per_host,
        maxFileSize: row.max_file_size,
        pagesCrawled: row.pages_crawled || 0,
        pagesQueued: row.pages_queued || 0,
        pagesFailed: row.pages_failed || 0,
        bytesReceived: row.bytes_received || 0,
        status: row.status,
        startedAt: row.started_at || null,
        finishedAt: row.finished_at || null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
        initiator: row.initiator || null,
        filter: row.filter || null,
        mustMatch: row.must_match || null,
        mustNotMatch: row.must_not_match || null,
        crawlerTimeout: row.crawler_timeout || 30000,
        crawlOrder: row.crawl_order || 'depth_first',
        crawlType: row.crawl_type || 'url',
        error: row.error || null,
        // Heartbeat + visibility (added alongside the watchdog):
        lastActivityAt: row.last_activity_at || null,
        currentUrl: row.current_url || null,
        maxAttempts: row.max_attempts || 3,
        // Derived: seconds since last activity. Null until the
        // worker has reported at least once.
        stalledSeconds: row.last_activity_at
            ? Math.max(0, Math.floor((Date.now() - row.last_activity_at) / 1000))
            : null
    } : null;

    app.get('/api/crawl/list', (req, res) => {
        const manager = getCrawlManager();
        const status = req.query.status || null;
        res.json({
            crawls: manager.listCrawls({ status, limit: 100 }).map(normalizeCrawl)
        });
    });
    app.get('/api/crawl', (req, res) => {
        const manager = getCrawlManager();
        const status = req.query.status || null;
        res.json({
            crawls: manager.listCrawls({ status, limit: 100 }).map(normalizeCrawl),
            stats: manager.crawlStats()
        });
    });
    app.get('/api/crawl/stats', (req, res) => res.json(getCrawlManager().crawlStats()));

    // ---- IP overview ----
    // Aggregates the host_ip column captured at fetch time (sites) with
    // the LAN host inventory (lan_hosts), and rolls addresses up by /24
    // so the operator can see at a glance which segments the crawler is
    // actually touching. Declared before /api/crawl/:id so Express does
    // not try to parseInt('ip-overview').
    //
    // 30s TTL: the underlying queries scan the sites table (40K+ rows)
    // and group by host_ip; the data only moves as fast as the crawler
    // resolves new hosts, so a longer cache is invisible to the user and
    // takes the repeated full-table grouping off the hot path entirely.
    const _ipOverviewCache = { at: 0, hosts: true, data: null };
    app.get('/api/crawl/ip-overview', (req, res) => {
        try {
            const now = Date.now();
            // The per-IP host list is the one expensive part of this query:
            // GROUP_CONCAT over a 40K-row grouping is pure memory churn, and
            // the UI only ever reads it for the visible host-list column. The
            // periodic background poll passes ?hosts=0 to skip it (the panel
            // keeps the names from its last full load); an on-demand refresh
            // still pays for them.
            const wantHosts = req.query?.hosts !== '0';
            // now >= at: a backwards clock step makes the age negative, and a
            // negative age is under any TTL, which would pin this snapshot
            // forever instead of for 30s. The cache also answers only when the
            // stored shape matches the requested one, so a host-less poll
            // never serves a host-less snapshot to an on-demand refresh.
            if (now >= _ipOverviewCache.at && _ipOverviewCache.hosts === wantHosts && now - _ipOverviewCache.at < 30000) {
                return res.json(_ipOverviewCache.data);
            }
            const db = getDB();
            const limit = Math.max(1, Math.min(500, parseInt(req.query?.limit, 10) || 200));
            // Totals over the whole sites table.
            const totals = db.prepare(`
                SELECT
                    COUNT(*) AS total,
                    SUM(CASE WHEN host_ip IS NOT NULL AND host_ip <> '' THEN 1 ELSE 0 END) AS withIp,
                    SUM(CASE WHEN host_ip IS NULL OR host_ip = '' THEN 1 ELSE 0 END) AS withoutIp
                FROM sites
            `).get() || {};
            // Public IPs: group sites by host_ip, list the hosts behind
            // each. Private ranges are excluded in SQL (see PUBLIC_IP_WHERE)
            // so the LIMIT is spent on the rows this tab actually shows.
            const publicRows = db.prepare(`
                SELECT host_ip AS ip,
                       COUNT(*) AS hostsCount,
                       ${wantHosts ? "GROUP_CONCAT(host, '\n')" : "''"} AS hosts,
                       SUM(pages_fetched) AS pagesFetched,
                       MAX(last_seen) AS lastSeen
                FROM sites
                WHERE host_ip IS NOT NULL AND host_ip <> ''
                  AND host_ip NOT LIKE '%:%'
                  ${PUBLIC_IP_WHERE}
                GROUP BY host_ip
                ORDER BY hostsCount DESC, pagesFetched DESC
                LIMIT ?
            `).all(limit);
            const publicIps = publicRows.map(r => ({
                ip: r.ip,
                hostsCount: r.hostsCount,
                hosts: (r.hosts || '').split('\n').filter(Boolean).slice(0, 20),
                pagesFetched: r.pagesFetched || 0,
                lastSeen: r.lastSeen || null
            }));
            // LAN hosts: the inventory written by the LAN scanner. Joined
            // against the IP blacklist so the UI can flag a segment the
            // operator told us to skip.
            let lanHosts = [];
            try {
                lanHosts = db.prepare(`
                    SELECT ip, port, scheme, title, server, last_status AS lastStatus,
                           latency_ms AS latencyMs, first_seen AS firstSeen, last_seen AS lastSeen
                    FROM lan_hosts
                    ORDER BY last_seen DESC
                    LIMIT ?
                `).all(limit).map(h => ({
                    ...h,
                    skippedByRule: ipblFindRule(h.ip)
                }));
            } catch (_) { /* lan_hosts may not exist yet */ }
            // Segment rollup lives in rollupSegments (module scope) so the
            // verify script exercises the same fold the app runs.
            const bySegment = rollupSegments(publicRows, lanHosts);
            // Distinct LAN addresses, for the same reason the totals below
            // must not read "8" where six devices answered on eight ports.
            const lanIpCount = new Set(lanHosts.map((h) => h.ip)).size;
            const data = {
                success: true,
                totals: {
                    sites: totals.total || 0,
                    sitesWithIp: totals.withIp || 0,
                    sitesWithoutIp: totals.withoutIp || 0,
                    publicIps: publicIps.length,
                    lanIps: lanIpCount
                },
                public: publicIps,
                lan: lanHosts,
                bySegment
            };
            _ipOverviewCache.at = now;
            _ipOverviewCache.hosts = wantHosts;
            _ipOverviewCache.data = data;
            res.json(data);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Engine-level control. MUST be declared before `/api/crawl/:id`
    // below, or Express matches it first with id='control', parseInt
    // yields NaN and the caller gets a 404 that looks like a missing
    // task instead of the engine state it asked for.
    app.get('/api/crawl/control', (req, res) => {
        res.json(getCrawlManager().engineControl());
    });
    app.post('/api/crawl/control/start', (req, res) => {
        try {
            res.json(getCrawlManager().startEngine());
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
    // abortInFlight defaults to true. That is the honest meaning of
    // "stop": the frontier workers are aborted mid-request rather than
    // drained, which is the only way a stop is immediate. Passing
    // { abortInFlight: false } parks the engine without killing the
    // pool — used by the shutdown path, not by the UI button.
    app.post('/api/crawl/control/stop', (req, res) => {
        try {
            const abort = req.body?.abortInFlight !== false;
            res.json(getCrawlManager().stopEngine({ abortInFlight: abort }));
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.get('/api/crawl/:id', (req, res) => {
        const c = getCrawlManager().getCrawl(parseInt(req.params.id, 10));
        if (!c) return res.status(404).json({ error: 'not_found' });
        const norm = normalizeCrawl(c);
        // Attach queue counters + recent failure list so the UI
        // detail modal can render the full picture with one round
        // trip. Both queries are cheap (covered by idx_queue_crawl).
        const db = getDB();
        const queueCounts = db.prepare(
            `SELECT status, COUNT(*) AS c FROM crawl_queue WHERE crawl_id = ? GROUP BY status`
        ).all(c.id);
        const recentFailures = db.prepare(`
            SELECT id, url, last_error AS lastError, attempts, updated_at AS updatedAt
            FROM crawl_queue WHERE crawl_id = ? AND status = 'failed'
            ORDER BY updated_at DESC LIMIT 20
        `).all(c.id);
        // Crawl is "stalled" if its status was set that way by the
        // watchdog OR if it claims to be running but its heartbeat
        // is older than the stall threshold (90s by default). The
        // duplicate check is intentional: a network/cron hiccup
        // could miss the watchdog tick by a few seconds.
        const stallMs = 90000;
        const stalled = c.status === 'stalled' || (
            c.status === 'running' && c.last_activity_at
            && Date.now() - c.last_activity_at > stallMs
        );
        res.json({ ...norm, queueCounts, recentFailures, stalled });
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
    // Per-crawl control. All five map the manager's { ok, error } result
    // onto a real status code: a click on a task that was deleted in
    // another tab used to UPDATE zero rows and answer { success: true }.
    app.post('/api/crawl/:id/pause', (req, res) => {
        const r = getCrawlManager().pauseCrawl(parseInt(req.params.id, 10));
        if (!r.ok) return res.status(404).json({ error: r.error });
        res.json({ success: true, ...r });
    });
    app.post('/api/crawl/:id/resume', (req, res) => {
        const r = getCrawlManager().resumeCrawl(parseInt(req.params.id, 10));
        if (!r.ok) return res.status(404).json({ error: r.error });
        res.json({ success: true, ...r });
    });
    app.post('/api/crawl/:id/stop', (req, res) => {
        const r = getCrawlManager().stopCrawl(parseInt(req.params.id, 10));
        if (!r.ok) return res.status(404).json({ error: r.error });
        res.json({ success: true, ...r });
    });
    // ?retryFailed=1 also lifts the failed rows, turning a re-run into
    // a re-run-and-retry. Off by default: restarting a task against a
    // host that is hard-down would otherwise burn the backoff budget
    // again for no reason.
    app.post('/api/crawl/:id/restart', (req, res) => {
        const retryFailed = req.query.retryFailed === '1' || req.body?.retryFailed === true;
        const r = getCrawlManager().restartCrawl(parseInt(req.params.id, 10), { retryFailed });
        if (!r.ok) return res.status(404).json({ error: r.error });
        res.json({ success: true, ...r });
    });
    app.delete('/api/crawl/:id', (req, res) => {
        const r = getCrawlManager().deleteCrawl(parseInt(req.params.id, 10));
        if (!r.ok) return res.status(404).json({ error: r.error });
        res.json({ success: true, ...r });
    });

    // Reset every failed queue row back to pending so the worker
    // picks them up again. Used by the UI "Retry failed" button
    // after the user fixes an upstream issue (e.g. DNS, auth) or
    // wants to give 5xx hosts another chance.
    app.post('/api/crawl/:id/retry-failed', (req, res) => {
        const id = parseInt(req.params.id, 10);
        const db = getDB();
        // Atomically clear `next_fetch_at` so the row is immediately
        // visible to the worker's pick query (which filters on
        // `next_fetch_at <= ?`).
        const reset = db.prepare(`
            UPDATE crawl_queue SET status = 'pending',
                last_error = NULL, next_fetch_at = NULL, updated_at = ?
            WHERE crawl_id = ? AND status = 'failed'
        `).run(Date.now(), id);
        // If the parent crawl was marked 'stalled' by the watchdog,
        // bump it back to 'running' so _runTick() picks it up again.
        if (reset.changes > 0) {
            db.prepare(`UPDATE crawls SET status = 'running', error = NULL, updated_at = ? WHERE id = ?`)
                .run(Date.now(), id);
        }
        eventLog('crawl.retry-failed', `Crawl #${id}: re-queued ${reset.changes} failed URLs`);
        res.json({ success: true, reset: reset.changes });
    });

    // Lift a crawl out of the 'stalled' state. Useful when the
    // watchdog tripped on a temporarily slow host but the user
    // wants the worker to keep going. Unlike retry-failed this
    // does NOT re-queue anything; it only resets the status bit.
    app.post('/api/crawl/:id/resume-stuck', (req, res) => {
        const id = parseInt(req.params.id, 10);
        const db = getDB();
        const row = db.prepare(`SELECT status FROM crawls WHERE id = ?`).get(id);
        if (!row) return res.status(404).json({ error: 'not_found' });
        db.prepare(`UPDATE crawls SET status = 'running', error = NULL, updated_at = ? WHERE id = ?`)
            .run(Date.now(), id);
        eventLog('crawl.resume-stuck', `Crawl #${id} resumed from stuck`);
        res.json({ success: true });
    });

    // Paginated queue inspector. Default returns everything the UI
    // needs to render the "recent failures" / "in flight" panes
    // inside the crawl detail modal. Pass `?status=failed` to
    // filter.
    app.get('/api/crawl/:id/queue', (req, res) => {
        const id = parseInt(req.params.id, 10);
        const status = req.query.status || null;
        const limit = Math.max(1, Math.min(parseInt(req.query.limit || '50', 10) || 50, 500));
        const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
        const db = getDB();
        const where = status
            ? `crawl_id = ? AND status = ?`
            : `crawl_id = ?`;
        const rows = db.prepare(`
            SELECT id, url, status, depth, attempts,
                last_error AS lastError, started_at AS startedAt, updated_at AS updatedAt
            FROM crawl_queue WHERE ${where}
            ORDER BY id LIMIT ? OFFSET ?
        `).all(status ? [id, status, limit, offset] : [id, limit, offset]);
        res.json({ rows, limit, offset, status: status || 'all' });
    });

    // ---- Bootstrap (auto-crawl public feeds on startup) ----
    app.post('/api/bootstrap/run', async (req, res) => {
        try {
            const { runBootstrap, bootstrapStatus } = await import('../crawler/BootstrapCrawl.js');
            const result = await runBootstrap();
            res.json({ success: true, ...result, status: bootstrapStatus() });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
    app.get('/api/bootstrap/status', async (req, res) => {
        const { bootstrapStatus } = await import('../crawler/BootstrapCrawl.js');
        res.json(bootstrapStatus());
    });

    // ---- Auto-discovery (sitemap + LAN probe + scheduled re-crawl) ----
    // Returns the current tick stats plus the configured sitemap roots
    // and per-feature toggles so the UI can render the "auto-index"
    // card without having to hit the config endpoint separately.
    app.get('/api/autodiscovery/status', async (req, res) => {
        try {
            const { autoDiscoveryStatus } = await import('../crawler/AutoDiscovery.js');
            res.json(autoDiscoveryStatus());
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- Site registry (the scheduling unit, Phase 1) ----
    // The crawler no longer treats a URL as the unit of fairness; a site
    // is. Every host ever enqueued is a row here, and the scheduler gives
    // each one a page budget per round. This endpoint exists so the user
    // can see that budget at work instead of inferring it from a crawl
    // that looks slow.
    //
    // GET /api/autodiscovery/sites?limit=100&offset=0&sort=starved
    //   sort: starved (default) | recent | fetched | host
    //
    // 5s TTL cache keyed by (limit, offset, sort). The sites table has
    // 40K+ rows and the query does a full scan + sort; under active
    // crawling it competes with frontier worker writes for the SQLite
    // write lock and can take 7s. The UI polls this every 30s but the
    // crawl console also hits it on every section switch, so a short
    // cache absorbs the burst without making the table feel stale.
    const _sitesCache = new Map();
    app.get('/api/autodiscovery/sites', async (req, res) => {
        try {
            const limit = Math.max(1, Math.min(1000, parseInt(req.query?.limit, 10) || 100));
            const offset = Math.max(0, parseInt(req.query?.offset, 10) || 0);
            const sort = String(req.query?.sort || 'starved');
            const key = `${limit}|${offset}|${sort}`;
            const now = Date.now();
            const hit = _sitesCache.get(key);
            // now >= at: see the ip-overview guard. A negative age would make
            // this entry immortal for that one key, so a client that paged
            // once would never see refreshed site rows again.
            if (hit && now >= hit.at && now - hit.at < 5000) {
                return res.json(hit.data);
            }
            const { getFrontier } = await import('../crawler/Frontier.js');
            const frontier = getFrontier();
            const rows = frontier.listSites({ limit, offset, sort });
            // Never let the site table look like a stall: send the
            // round number and the budget next to the rows so a client
            // can render "throttled this round" instead of "not working".
            const data = {
                success: true,
                limit,
                offset,
                sort,
                round: typeof frontier.siteRound === 'function' ? frontier.siteRound() : 0,
                stats: frontier.siteStats(),
                sites: rows
            };
            // Evict oldest entries if the map grows unbounded (a client
            // cycling through many pages).
            if (_sitesCache.size > 32) {
                const oldest = [..._sitesCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
                if (oldest) _sitesCache.delete(oldest[0]);
            }
            _sitesCache.set(key, { at: now, data });
            res.json(data);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- Bulk helpers for the site scheduling table ----
    // The table pages 50 rows at a time and a "crawl these" gesture spans
    // pages, so both bulk endpoints take the same two shapes: { host } for
    // the single-row buttons and { hosts: [...] } for the selection. One
    // handler serves both, which is why the response is always the array
    // form -- a client would otherwise have to know which shape it sent to
    // know where to read the count from.
    const BULK_MAX_HOSTS = 500;
    // Per-site re-arm cap for the bulk path only. One site in one request is
    // uncapped on purpose (see Frontier.crawlSiteNow), but fifty of them
    // share a single SQLite write lock: without a cap a couple of 200k-row
    // hosts would keep the request open long enough for the HTTP client to
    // give up, and the work would still be running. A capped batch is not a
    // lossy batch -- pressing the button again picks up where this one
    // stopped, which is what aggregate.capped reports.
    const BULK_REARM_LIMIT = 2000;

    /** Normalise { host } | { hosts } into a deduped list, or null if too big. */
    function _siteHostList(body) {
        const raw = Array.isArray(body.hosts)
            ? body.hosts
            : (body.host ? [body.host] : []);
        const seen = new Set();
        const out = [];
        for (const h of raw) {
            const s = String(h == null ? '' : h).trim();
            if (!s || seen.has(s)) continue;
            seen.add(s);
            out.push(s);
        }
        return out;
    }

    /** Roll per-host results up into the numbers the UI reports. */
    function _siteAggregate(results) {
        return {
            sites: results.length,
            ok: results.filter((r) => !r.error).length,
            failed: results.filter((r) => r.error).length,
            rearmed: results.reduce((a, r) => a + (r.rearmed || 0), 0),
            capped: results.filter((r) => r.capped).length,
            errors: results.filter((r) => r.error).map((r) => r.error)
        };
    }

    // POST /api/autodiscovery/sites/reset  { host } | { hosts: [...] }
    // Clears one site's spent budget and starvation count by hand. The
    // escape hatch for "I know that site is the one I care about right
    // now" — without it, a throttled site can only wait out the round.
    app.post('/api/autodiscovery/sites/reset', async (req, res) => {
        try {
            const hosts = _siteHostList(req.body || {});
            if (!hosts.length) return res.status(400).json({ error: 'host required' });
            if (hosts.length > BULK_MAX_HOSTS) {
                return res.status(400).json({ error: `at most ${BULK_MAX_HOSTS} sites per request` });
            }
            const { getFrontier } = await import('../crawler/Frontier.js');
            const frontier = getFrontier();
            const results = hosts.map((h) => {
                const ok = frontier.resetSite(h);
                return ok ? { host: h, reset: true } : { host: h, error: `unknown site: ${h}` };
            });
            const aggregate = _siteAggregate(results);
            eventLog('autodiscovery.sites.reset',
                hosts.length === 1
                    ? `Site budget reset for ${hosts[0]}`
                    : `Site budgets reset for ${aggregate.ok} site(s)`);
            if (!aggregate.ok) {
                return res.status(404).json({ error: aggregate.errors[0], results, aggregate, stats: frontier.siteStats() });
            }
            res.json({ success: true, results, aggregate, stats: frontier.siteStats() });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/autodiscovery/sites/crawl  { host } | { hosts: [...] }
    // "Crawl this site now" -- as opposed to sites/reset, which only
    // hands the budget back and then waits for the next scheduler pass
    // to notice. Which of the three underlying operations is needed
    // depends on what the frontier already knows about the host
    // (throttled / never crawled / already finished), which is why the
    // decision lives in Frontier.crawlSiteNow rather than here: a client
    // stitching the three calls together could clear a site's budget and
    // then fail to queue anything for it to spend.
    app.post('/api/autodiscovery/sites/crawl', async (req, res) => {
        try {
            const hosts = _siteHostList(req.body || {});
            if (!hosts.length) return res.status(400).json({ error: 'host required' });
            if (hosts.length > BULK_MAX_HOSTS) {
                return res.status(400).json({ error: `at most ${BULK_MAX_HOSTS} sites per request` });
            }
            const { getFrontier } = await import('../crawler/Frontier.js');
            const frontier = getFrontier();
            const bulk = hosts.length > 1;
            const results = hosts.map((h) => ({
                host: h,
                ...frontier.crawlSiteNow(h, bulk ? { rearmLimit: BULK_REARM_LIMIT } : {})
            }));
            const aggregate = _siteAggregate(results);
            eventLog(
                'autodiscovery.sites.crawl',
                bulk
                    ? `Manual crawl for ${aggregate.ok} site(s): ${aggregate.rearmed} URL(s) re-armed` +
                      (aggregate.capped ? `, ${aggregate.capped} site(s) hit the per-site cap` : '')
                    : `Manual crawl for ${hosts[0]}: ${results[0].rearmed || 0} URL(s) re-armed`
            );
            // Every requested site was unknown: there is no partial success
            // to report, so this is the same 404 the single-site form has
            // always returned.
            if (!aggregate.ok) {
                return res.status(404).json({ error: aggregate.errors[0], results, aggregate, stats: frontier.siteStats() });
            }
            res.json({ success: true, results, aggregate, stats: frontier.siteStats() });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Manually trigger one auto-discovery tick. Useful when the user
    // adds a new sitemap root and wants to see results without waiting
    // for the 1-hour refresh interval.
    app.post('/api/autodiscovery/run', async (req, res) => {
        try {
            const { runAutoDiscovery, autoDiscoveryStatus } = await import('../crawler/AutoDiscovery.js');
            const sb = getServerSwitch();
            // Always read the *current* config so the manual tick honours
            // anything the user just saved via POST /api/autodiscovery/config.
            // `force` is what keeps "Scan now" working while the scheduler is
            // paused -- see the comment in runAutoDiscovery().
            const opts = {
                force: true,
                sitemapRoots: (sb.getConfig('autodiscovery.sitemapRoots', '') || '')
                    .split(',').map(s => s.trim()).filter(Boolean),
                enableLan: sb.getConfig('autodiscovery.lanProbe', 'false') === 'true',
                enableRecrawl: sb.getConfig('autodiscovery.recrawl', 'true') !== 'false'
            };
            const status = await runAutoDiscovery(opts);
            eventLog('autodiscovery.manual', 'Manual auto-discovery tick triggered');
            res.json({ success: true, status, opts });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- Auto-discovery scheduler pause / resume ----
    // The scheduler runs every hour in the background. Operators need a
    // way to halt it without quitting the app (e.g. during a network
    // outage or when a scan is hitting an unintended range). Pause is
    // softer than stop: the setInterval stays armed, resume is instant.
    app.post('/api/autodiscovery/pause', async (req, res) => {
        try {
            const { pauseAutoDiscovery } = await import('../crawler/AutoDiscovery.js');
            pauseAutoDiscovery();
            eventLog('autodiscovery.pause', 'Auto-discovery scheduler paused by operator');
            res.json({ success: true, paused: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/autodiscovery/resume', async (req, res) => {
        try {
            const { resumeAutoDiscovery } = await import('../crawler/AutoDiscovery.js');
            resumeAutoDiscovery();
            eventLog('autodiscovery.resume', 'Auto-discovery scheduler resumed by operator');
            res.json({ success: true, paused: false });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- LAN probe (manual trigger, NOT subject to the 5-min throttle
    //      that the auto-discovery tick is).
    //
    // Returns immediately and runs the pass in the background. It used to
    // await the whole scan, which is minutes of work — 15 probe ports
    // across a few thousand addresses at 64-way concurrency — so any real
    // LAN outran the client's 60 s timeout. The request was cut off, the
    // UI showed an error over a progress bar that was still moving, and
    // clicking again just got "a scan is already in progress" with no way
    // to see the result that was being produced anyway.
    //
    // Response: { started, skipped?, reason?, progress?, interfaces }.
    // Once `started` is true the client polls GET /api/autodiscovery/status
    // and reads `lan.result` when `lan.scanning` goes false.
    //
    // Body:
    //   { cidr?: number,        // host bits, default = first iface /24
    //     prefixes?: string[],  // explicit x.y.z prefixes, default = all ifaces
    //     queue?: boolean }     // if true (default) enqueue hosts as crawl
    app.post('/api/autodiscovery/lan/scan', async (req, res) => {
        try {
            const { startLanScan, listNetworkInterfaces, isLanScanAuthorized } = await import('../crawler/AutoDiscovery.js');

            // Refuse before anything is launched. scanLanOnly() gates itself
            // — that is the guard that covers the scheduler — but by then
            // startLanScan() has already claimed its task slot and answered
            // `started: true`, so without this check the client is told the
            // scan began and then polls a progress object for a pass that
            // refused to run. The human clicking the button needs the 403.
            //
            // A refused attempt is logged: someone trying to start a port
            // scan on an unauthorised install is the event a compliance
            // record exists to have.
            if (!isLanScanAuthorized()) {
                eventLog('lan.scan.refused',
                    `LAN port probe refused (not authorised) by ${req.account?.username || 'api'}`,
                    { operator: req.account?.username || 'api', authorized: false }
                );
                return res.status(403).json({
                    error: 'scan_not_authorized',
                    hint: 'Enable active LAN probing from the LAN panel with an explicit acknowledgement.'
                });
            }

            const body = req.body || {};
            const cidr = Number.isInteger(body.cidr) ? body.cidr : undefined;
            const prefixes = Array.isArray(body.prefixes) ? body.prefixes : undefined;
            const doQueue = body.queue !== false;
            const interfaces = listNetworkInterfaces();
            const operator = req.account?.username || 'api';

            // Queueing happens here rather than in AutoDiscovery because
            // it needs the crawl manager, and the scan is no longer on
            // this request's critical path. Whatever this returns is
            // merged into the progress object, so the polling client
            // picks up the crawlId the same way it picks up `found`.
            const launch = startLanScan({ cidr, prefixes, operator }, (result) => {
                if (!doQueue || !result.found || !result.found.length) return null;

                // No per-URL insert loop here, and there should not be one.
                //
                // Every discovered root is already enqueued into the global
                // frontier by scanLanOnly itself (discoveredVia 'lan-scan',
                // priority 45), and createCrawl() below writes its own seed row
                // into crawl_queue *and* the frontier. This block used to add a
                // third copy of the same URLs: a crawl_queue row per host, with
                // no connection to the frontier rows the FrontierWorker pool
                // actually drains. The two pipelines do not share scheduling,
                // concurrency, politeness or retry state, so the crawl_queue
                // half sat there as a phantom "pending" count in the UI while
                // nothing was ever going to fetch it through that path.
                const manager = getCrawlManager();
                const crawlId = manager.createCrawl({
                    name: `lan-scan-${new Date().toISOString().slice(0, 16)}`,
                    baseUrl: result.found[0].url,
                    depth: 2,
                    maxPages: Math.min(500, result.found.length * 10),
                    maxPagesPerHost: 10,
                    // LAN URLs are by definition private — let the
                    // worker through the SSRF guard for this crawl.
                    allowPrivateHosts: true,
                    initiator: 'autodiscovery'
                });
                eventLog('autodiscovery.lan.manual',
                    `LAN scan queued ${result.found.length} hosts as crawl #${crawlId}`);
                return { crawlId };
            });

            res.json({ success: true, ...launch, interfaces });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- LAN probe authorisation ----
    //
    // Active port probing is the one crawler feature that looks like an
    // attack to the network being probed, so it ships off and a person has
    // to turn it on deliberately. These routes are the only way to change
    // that flag, and all three of them are recorded.
    //
    // `confirm: true` is required on the grant and is not decorative: the UI
    // puts the acknowledgement text behind a checkbox and sends the flag,
    // so a stray POST (a CSRF hit, a script replaying a saved request)
    // cannot authorise a scan by itself. Revocation needs no such guard --
    // the failure mode it prevents is being stuck unable to turn it off.
    app.get('/api/lan/safety', async (req, res) => {
        try {
            const { getLanSafetyState } = await import('../crawler/AutoDiscovery.js');
            res.json(getLanSafetyState());
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/lan/safety/authorize', async (req, res) => {
        try {
            if (req.body?.confirm !== true) {
                return res.status(400).json({
                    error: 'confirm_required',
                    hint: 'send { confirm: true } to acknowledge that active LAN probing will touch every host in range'
                });
            }
            const { setLanScanAuthorized } = await import('../crawler/AutoDiscovery.js');
            const operator = req.account?.username || 'api';
            res.json({ success: true, ...setLanScanAuthorized(true, operator) });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.delete('/api/lan/safety/authorize', async (req, res) => {
        try {
            const { setLanScanAuthorized } = await import('../crawler/AutoDiscovery.js');
            const operator = req.account?.username || 'api';
            res.json({ success: true, ...setLanScanAuthorized(false, operator) });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Update auto-discovery config keys. We persist via the existing
    // ServerSwitch / yacy.conf flow so the settings are visible in the
    // config page and survive a restart.
    app.post('/api/autodiscovery/config', (req, res) => {
        const { sitemapRoots, lanProbe, recrawl, enabled, lanProbeAdvanced, explore } = req.body || {};
        const sb = getServerSwitch();
        // Things that were accepted but not stored as asked. A 2xx response
        // with a note beats a 2xx that implies nothing went wrong.
        const warnings = [];
        try {
            if (typeof sitemapRoots === 'string') {
                sb.setConfig('autodiscovery.sitemapRoots', sitemapRoots);
            }
            if (typeof lanProbe === 'boolean') {
                sb.setConfig('autodiscovery.lanProbe', lanProbe ? 'true' : 'false');
            }
            if (typeof recrawl === 'boolean') {
                sb.setConfig('autodiscovery.recrawl', recrawl ? 'true' : 'false');
            }
            if (typeof enabled === 'boolean') {
                sb.setConfig('autodiscovery.enabled', enabled ? 'true' : 'false');
            }
            // Advanced sub-keys live under autodiscovery.lanProbe.*.
            // Accept any object that targets those keys and round-trip
            // booleans to "true"/"false" (yacy.conf convention).
            if (lanProbeAdvanced && typeof lanProbeAdvanced === 'object') {
                const boolKeys = ['https', 'vhostFuzzing', 'directoryBusting', 'linkHarvesting', 'autoQueue'];
                for (const k of boolKeys) {
                    if (typeof lanProbeAdvanced[k] === 'boolean') {
                        sb.setConfig(`autodiscovery.lanProbe.${k}`, lanProbeAdvanced[k] ? 'true' : 'false');
                    }
                }
                if (typeof lanProbeAdvanced.crawlDepth === 'number') {
                    sb.setConfig('autodiscovery.lanProbe.crawlDepth', String(Math.max(0, Math.min(10, Math.floor(lanProbeAdvanced.crawlDepth)))));
                }
                if (typeof lanProbeAdvanced.maxPagesPerHost === 'number') {
                    sb.setConfig('autodiscovery.lanProbe.maxPagesPerHost', String(Math.max(1, Math.min(100000, Math.floor(lanProbeAdvanced.maxPagesPerHost)))));
                }
                if (typeof lanProbeAdvanced.ports === 'string') {
                    // Validated before it is stored, not on read. The old
                    // path wrote whatever string arrived straight into
                    // yacy.conf, so "8080-8090" survived as text and then
                    // parseInt turned it into a single port 8080 at probe
                    // time -- a user who asked for a range got one port and
                    // no indication. Over the ceiling is a 400 rather than a
                    // silent truncation, because a truncated list reports
                    // "nothing found" for the ports it never tried.
                    //
                    // Empty after trimming is accepted and means "no custom
                    // ports", which is how the UI clears the field; the
                    // scanner falls back to its default set for that.
                    const parsed = parsePortSpec(lanProbeAdvanced.ports);
                    if (!parsed.ok) {
                        return res.status(400).json({
                            error: parsed.error,
                            maxPorts: MAX_SCAN_PORTS
                        });
                    }
                    // Stored expanded and deduplicated rather than as typed,
                    // so what yacy.conf says is what the probe list will be.
                    sb.setConfig('autodiscovery.lanProbe.ports', parsed.ports.join(','));
                    // Illegal tokens do not fail the save -- "80, 443, ssh"
                    // is a person's shorthand and the two real ports are what
                    // they meant -- but they must come back in the response.
                    // Dropped quietly, the saved field reads as though it
                    // holds what was typed and the next "why didn't it try
                    // that port" has no answer.
                    if (parsed.rejected.length) {
                        warnings.push(`${parsed.rejected.length} port specification(s) ignored: ${parsed.rejected.map(r => `${r.token} (${r.reason})`).join(', ')}`);
                    }
                }
            }
            // The explore block is the site scheduler and the discovery
            // channels, all under autodiscovery.explore.*. Grouped as an
            // object so the frontend has one place to send them from; the
            // booleans and the numbers are split here because yacy.conf
            // stores everything as strings.
            //
            // Numeric keys are clamped to a sane range on the way in.
            // siteBudgetMature=0 in particular would be a self-inflicted
            // permanent stall (every site throttled from its first page),
            // and a caller sending a raw body value should not be able to
            // wedge the scheduler that way.
            if (explore && typeof explore === 'object') {
                const boolExploreKeys = ['enabled', 'mdns', 'crossHostSeed', 'incrementalLan'];
                for (const k of boolExploreKeys) {
                    if (typeof explore[k] === 'boolean') {
                        sb.setConfig(`autodiscovery.explore.${k}`, explore[k] ? 'true' : 'false');
                    }
                }
                const numExploreKeys = {
                    siteBudgetNew: [1, 100000],
                    siteBudgetMature: [1, 1000000],
                    roundMs: [30000, 86400000],
                    starvationBoost: [0, 1000],
                    crossHostLinksPerPage: [1, 10000],
                    lanAdvancedBatch: [1, 1000],
                    knownHostLimit: [1, 10000],
                    // Floor is 1000, not 1, and deliberately not 0: a cap
                    // of 0 means "no cap", which is what produced an 83M
                    // row queue in the first place. An operator who really
                    // wants that edits yacy.conf; it should not be one
                    // request body away.
                    maxPendingUrls: [1000, 50000000]
                };
                for (const [k, [lo, hi]] of Object.entries(numExploreKeys)) {
                    if (typeof explore[k] === 'number' && Number.isFinite(explore[k])) {
                        sb.setConfig(`autodiscovery.explore.${k}`, String(Math.max(lo, Math.min(hi, Math.floor(explore[k])))));
                    }
                }
            }
            sb.config.save?.();
            res.json({ success: true, warnings });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---- Advanced LAN discovery endpoints ----
    // GET /api/autodiscovery/discovered
    //   Returns the discovered-URL list produced by the most recent LAN
    //   scan. The frontend polls this every couple of seconds while a
    //   scan is in flight to render the Hosts / VHosts / Hidden tabs.
    app.get('/api/autodiscovery/discovered', async (req, res) => {
        try {
            const { getDiscoveredUrls, autoDiscoveryStatus } = await import('../crawler/AutoDiscovery.js');
            const status = autoDiscoveryStatus();
            res.json({
                urls: getDiscoveredUrls(),
                lan: status.lan,
                config: status.config
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/autodiscovery/discovered/crawl
    //   Body: { urls: string[], depth?: number, maxPagesPerHost?: number,
    //           crawlName?: string }
    //   Queues the supplied URLs as a single crawl job. The crawl is
    //   automatically granted `allowPrivateHosts=true` since the user
    //   explicitly picked them out of the LAN scan result.
    app.post('/api/autodiscovery/discovered/crawl', async (req, res) => {
        try {
            const urls = Array.isArray(req.body?.urls) ? req.body.urls : [];
            if (!urls.length) return res.status(400).json({ error: 'urls[] required' });
            const depth = Number.isInteger(req.body.depth) ? req.body.depth : 3;
            const maxPagesPerHost = Number.isInteger(req.body.maxPagesPerHost) ? req.body.maxPagesPerHost : 200;
            const maxPages = urls.length * 4 + 50;
            const manager = getCrawlManager();
            const db = getDB();
            const crawlName = (req.body.crawlName || `lan-discovered-${new Date().toISOString().slice(0, 16)}`).toString();
            const id = manager.createCrawl({
                name: crawlName,
                baseUrl: urls[0],
                depth,
                maxPages,
                maxPagesPerHost,
                // RFC1918 / loopback is fine — these URLs came from the
                // local discovery flow which only fires from localhost
                // anyway.
                allowPrivateHosts: true,
                initiator: req.account?.username || 'lan-discovery'
            });
            let added = 0;
            let skipped = 0;
            for (const u of urls) {
                try {
                    const url = String(u || '').trim();
                    if (!url) { skipped++; continue; }
                    const h = hashUrl(url);
                    const exists = db.prepare('SELECT 1 FROM urls WHERE url_hash = ?').get(h);
                    if (exists) { skipped++; continue; }
                    const inQueue = db.prepare('SELECT 1 FROM crawl_queue WHERE crawl_id = ? AND url_hash = ?').get(id, h);
                    if (inQueue) { skipped++; continue; }
                    db.prepare(`
                        INSERT INTO crawl_queue(crawl_id, url, url_hash, depth, status, discovered_at, updated_at)
                        VALUES (?, ?, ?, 0, 'pending', ?, ?)
                    `).run(id, url, h, Date.now(), Date.now());
                    added++;
                } catch (_) { skipped++; }
            }
            eventLog('autodiscovery.discovered.crawl',
                `Queued ${added}/${urls.length} discovered URLs as crawl #${id} (${skipped} skipped)`);
            res.json({ success: true, crawlId: id, added, skipped, total: urls.length });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/autodiscovery/vhost-fuzz
    //   Body: { host, port, scheme?, extraHosts? }
    //   Runs VHostScanner on demand without going through scanLanOnly.
    //   Used by the "Re-run vhost fuzz" button in the UI.
    app.post('/api/autodiscovery/vhost-fuzz', async (req, res) => {
        try {
            const host = (req.body?.host || '').toString().trim();
            const port = parseInt(req.body?.port, 10);
            if (!host || !Number.isFinite(port)) {
                return res.status(400).json({ error: 'host and port required' });
            }
            const { scanVHosts } = await import('../crawler/VHostScanner.js');
            const r = await scanVHosts(host, port, {
                scheme: req.body?.scheme || 'http',
                extraHosts: Array.isArray(req.body?.extraHosts) ? req.body.extraHosts : []
            });
            eventLog('autodiscovery.vhost_fuzz', `VHost fuzz ${host}:${port} → ${r.candidates?.length || 0} candidates`);
            res.json({ success: true, ...r });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/autodiscovery/dir-bust
    //   Body: { baseUrl, wordlist? }
    //   Runs DirectoryBuster on demand. Useful for testing a custom
    //   wordlist without kicking off a full LAN scan.
    app.post('/api/autodiscovery/dir-bust', async (req, res) => {
        try {
            const baseUrl = (req.body?.baseUrl || '').toString().trim();
            if (!baseUrl) return res.status(400).json({ error: 'baseUrl required' });
            const { bustDirectory } = await import('../crawler/DirectoryBuster.js');
            const r = await bustDirectory(baseUrl, {
                wordlist: Array.isArray(req.body?.wordlist) ? req.body.wordlist : null
            });
            eventLog('autodiscovery.dir_bust', `Dir bust ${baseUrl} → ${r.found?.length || 0} hits (${r.durationMs}ms)`);
            res.json({ success: true, ...r });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/autodiscovery/link-harvest
    //   Body: { baseUrl, sources?: string[] }
    //   Runs LinkHarvester on demand (LANscape-style deep collect).
    app.post('/api/autodiscovery/link-harvest', async (req, res) => {
        try {
            const baseUrl = (req.body?.baseUrl || '').toString().trim();
            if (!baseUrl) return res.status(400).json({ error: 'baseUrl required' });
            const { harvestLinks } = await import('../crawler/LinkHarvester.js');
            const r = await harvestLinks(baseUrl, {
                sources: Array.isArray(req.body?.sources) ? req.body.sources : null
            });
            eventLog('autodiscovery.link_harvest', `Link harvest ${baseUrl} → ${r.entries?.length || 0} URLs`);
            res.json({ success: true, ...r });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ============================================================
    // Frontier API — global URL scheduling queue
    // ============================================================

    // GET /api/frontier/stats — global frontier statistics
    app.get('/api/frontier/stats', async (req, res) => {
        try {
            const { getFrontier } = await import('../crawler/Frontier.js');
            const { frontierWorkerStats, frontierPolitenessSnapshot } = await import('../crawler/FrontierWorker.js');
            const { httpTransportStats } = await import('../crawler/HTTPLoader.js');
            res.json({
                ...getFrontier().stats(),
                workers: frontierWorkerStats(),
                // Per-host adaptive politeness: which hosts are currently
                // being throttled and for what reason.
                politeness: frontierPolitenessSnapshot(),
                // Connection pool + DNS cache effectiveness. `dns.hitRate`
                // and `conditionalGet.notModified` are the two numbers
                // that show whether the bandwidth optimisations are
                // actually paying off on this deployment.
                transport: httpTransportStats()
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // GET /api/frontier/queue — paginated queue listing
    //   Query: state?, host?, via?, limit?, offset?
    app.get('/api/frontier/queue', async (req, res) => {
        try {
            const { getFrontier } = await import('../crawler/Frontier.js');
            const limit = Math.max(1, Math.min(parseInt(req.query.limit || '50', 10) || 50, 500));
            const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
            const result = getFrontier().list({
                state: req.query.state || null,
                host: req.query.host || null,
                via: req.query.via || null,
                limit,
                offset
            });
            res.json(result);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/frontier/enqueue — manually add a URL
    //   Body: { url, priority?, depth? }
    app.post('/api/frontier/enqueue', async (req, res) => {
        try {
            const url = (req.body?.url || '').toString().trim();
            if (!url) return res.status(400).json({ error: 'url required' });
            const { getFrontier } = await import('../crawler/Frontier.js');
            const result = getFrontier().enqueue(url, {
                discoveredVia: 'manual',
                priority: Number.isFinite(req.body?.priority) ? req.body.priority : 100,
                depth: Number.isFinite(req.body?.depth) ? req.body.depth : 0
            });
            eventLog('frontier.enqueue', `Manual enqueue: ${url} (inserted=${result.inserted})`);
            res.json({ success: true, ...result });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/frontier/:urlHash/recrawl — force immediate recrawl
    app.post('/api/frontier/:urlHash/recrawl', async (req, res) => {
        try {
            const { getFrontier } = await import('../crawler/Frontier.js');
            const ok = getFrontier().scheduleRecrawl(req.params.urlHash, 10);
            if (!ok) return res.status(404).json({ error: 'not_found' });
            eventLog('frontier.recrawl', `Forced recrawl: ${req.params.urlHash}`);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // DELETE /api/frontier/:urlHash — remove from frontier
    app.delete('/api/frontier/:urlHash', async (req, res) => {
        try {
            const { getFrontier } = await import('../crawler/Frontier.js');
            const n = getFrontier().remove(req.params.urlHash);
            res.json({ success: true, deleted: n });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Bulk refresh + refresh schedules live in their own module so they can be
    // mounted on a bare Express app in tests without dragging in Solr / the peer
    // manager / the AI tooling. See backend/src/api/recrawlRoutes.js.
    registerRecrawlRoutes(app);

    // ============================================================
    // LAN segments API — auto-discovered network ranges
    // ============================================================

    // GET /api/lan/segments — list all known segments
    app.get('/api/lan/segments', async (req, res) => {
        try {
            const { listSegments } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            res.json({ segments: listSegments({ enabledOnly: req.query.enabled === 'true' }) });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/lan/segments — manually add a segment
    //   Body: { prefix, cidr, notes? }
    app.post('/api/lan/segments', async (req, res) => {
        try {
            const prefix = (req.body?.prefix || '').toString().trim();
            const cidr = parseInt(req.body?.cidr, 10);
            if (!prefix || !Number.isInteger(cidr) || cidr < 8 || cidr > 32) {
                return res.status(400).json({ error: 'prefix and cidr (8..32) required' });
            }
            const { addManualSegment } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const inserted = addManualSegment(prefix, cidr, req.body?.notes || null);
            eventLog('lan.segment.add', `Manual segment: ${prefix}/${cidr}`);
            res.json({ success: true, inserted });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // PATCH /api/lan/segments/:id — enable/disable or update scan interval
    //   Body: { enabled?, scanIntervalMs?, notes? }
    app.patch('/api/lan/segments/:id', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const { setSegmentEnabled } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const db = getDB();
            if (typeof req.body?.enabled === 'boolean') {
                setSegmentEnabled(id, req.body.enabled);
            }
            if (Number.isFinite(req.body?.scanIntervalMs)) {
                db.prepare('UPDATE lan_segments SET scan_interval_ms = ?, updated_at = ? WHERE id = ?')
                    .run(req.body.scanIntervalMs, Date.now(), id);
            }
            if (typeof req.body?.notes === 'string') {
                db.prepare('UPDATE lan_segments SET notes = ?, updated_at = ? WHERE id = ?')
                    .run(req.body.notes, Date.now(), id);
            }
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // DELETE /api/lan/segments/:id — delete a segment
    app.delete('/api/lan/segments/:id', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const { deleteSegment } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const n = deleteSegment(id);
            res.json({ success: true, deleted: n });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/lan/segments/:id/scan — immediately scan this segment
    app.post('/api/lan/segments/:id/scan', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const db = getDB();
            const seg = db.prepare('SELECT * FROM lan_segments WHERE id = ?').get(id);
            if (!seg) return res.status(404).json({ error: 'not_found' });
            const { scanLanOnly, isLanScanAuthorized } = await import('../crawler/AutoDiscovery.js');
            // Same gate as POST /api/autodiscovery/lan/scan, and the reason
            // it has to be repeated here is that this is a second entrance
            // to the same probe. scanLanOnly refuses on its own, but this
            // handler answers `scan_started` without looking at what came
            // back -- so unauthorised, the UI is told a scan started, sees a
            // progress bar that never moves, and has no way to learn the
            // request was declined.
            if (!isLanScanAuthorized()) {
                return res.status(403).json({
                    error: 'scan_not_authorized',
                    hint: 'Enable active LAN probing from the LAN panel with an explicit acknowledgement.'
                });
            }
            // Fire-and-forget: the scan runs in the background and the
            // UI polls /api/autodiscovery/status for progress.
            scanLanOnly({ segments: [seg], operator: req.account?.username || 'api' }).catch(e => {
                ConcurrentLog.warn('LANSEG', `Manual scan of ${seg.prefix}/${seg.cidr} failed: ${e.message}`);
            });
            res.json({ success: true, message: 'scan_started' });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // POST /api/lan/segments/discover — run auto-discovery now
    app.post('/api/lan/segments/discover', async (req, res) => {
        try {
            const { discoverSegments } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const discovered = await discoverSegments();
            eventLog('lan.segment.discover', `Auto-discovered ${discovered.length} segment(s)`);
            res.json({ success: true, discovered });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ============================================================
    // LAN hosts API — known live HTTP/HTTPS services
    // ============================================================

    // GET /api/lan/hosts — list all known live hosts
    //   Query: limit?, offset?
    app.get('/api/lan/hosts', async (req, res) => {
        try {
            const { listLanHosts } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const limit = Math.max(1, Math.min(parseInt(req.query.limit || '100', 10) || 100, 1000));
            const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
            res.json(listLanHosts({ limit, offset }));
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // GET /api/lan/hosts/:ip — single host detail (all ports)
    app.get('/api/lan/hosts/:ip', async (req, res) => {
        try {
            const { getLanHost } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const rows = getLanHost(req.params.ip);
            if (!rows.length) return res.status(404).json({ error: 'not_found' });
            res.json({ ip: req.params.ip, ports: rows });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // DELETE /api/lan/hosts/:ip — delete a host record (all ports or specific port)
    //   Query: port?
    app.delete('/api/lan/hosts/:ip', async (req, res) => {
        try {
            const { deleteLanHost } = await import('../crawler/discovery/LanSegmentDiscovery.js');
            const port = req.query.port ? parseInt(req.query.port, 10) : null;
            const n = deleteLanHost(req.params.ip, port);
            res.json({ success: true, deleted: n });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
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
    // Generic account update — only role/enabled/properties for now.
    // Password changes go through the dedicated endpoint below so we can
    // enforce auth (admin can change anyone; users can only change their
    // own and must verify the old password).
    app.patch('/api/auth/accounts/:username', (req, res) => {
        const target = req.params.username;
        const isSelf = req.account && req.account.username === target;
        const isAdmin = req.account && (req.account.role === 'admin' || req.account.localhost);
        if (!isSelf && !isAdmin) return res.status(403).json({ error: 'forbidden' });
        try {
            getAuth().updateAccount(target, req.body || {});
            res.json({ success: true });
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    // Change password.
    //   - Self-service: provide { currentPassword, newPassword }; user must
    //     already be authenticated as :username.
    //   - Admin reset: any admin can change anyone's password by omitting
    //     currentPassword.
    app.put('/api/auth/accounts/:username/password', (req, res) => {
        const target = req.params.username;
        const isSelf = req.account && req.account.username === target;
        const isAdmin = req.account && (req.account.role === 'admin' || req.account.localhost);
        if (!isSelf && !isAdmin) return res.status(403).json({ error: 'forbidden' });
        if (!req.body || !req.body.newPassword) {
            return res.status(400).json({ error: 'newPassword required' });
        }
        try {
            getAuth().changePassword({
                username: target,
                currentPassword: req.body.currentPassword || null,
                newPassword: req.body.newPassword,
                actorRole: isAdmin ? 'admin' : (req.account?.role || null)
            });
            eventLog('auth.password_change', `Password changed for ${target} by ${req.account?.username || 'anonymous'}`);
            res.json({ success: true });
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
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

    // ---- IP range deny list ----
    //
    // A separate resource from the URL-pattern list above, because the two
    // answer different questions ("is this destination address in a range"
    // vs "does this URL match a pattern") and a caller needs to know which
    // one refused it. The crawler consults both; see Frontier.enqueue().
    //
    // No collision today: '/ip/resolve' is POST and ':id' is PATCH, so
    // Express's method routing keeps them apart regardless of order. The
    // order is still worth keeping, because Express matches within a method
    // in registration order -- the day a GET or POST '/ip/:id' is added,
    // "/resolve" would be captured as an id, and that failure surfaces
    // only when someone clicks the one button that calls it.
    app.get('/api/blacklist/ip', async (req, res) => {
        const limit = Math.min(2000, Math.max(1, parseInt(req.query.limit, 10) || 500));
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const activatedOnly = req.query.activated === 'true';
        // Deny counts collected by the crawler this process run, so the UI
        // can show that a rule is doing something rather than asking the
        // user to trust it. Best-effort: the rule list is the reason for
        // the request and must not fail because a stats query did.
        let hits = null;
        try {
            const { getFrontier } = await import('../crawler/Frontier.js');
            hits = getFrontier().stats().denyList;
        } catch (_) { /* leave null; the UI shows "no data" */ }
        res.json({
            entries: ipblList({ limit, offset, activatedOnly }),
            total: ipblCount(),
            hits,
            // Per-rule match counts, keyed by id as a string because that is
            // what survives a JSON round trip into an object key. The totals
            // above cannot answer "is THIS row doing anything", which is the
            // question a deny list is judged on.
            ruleHits: ipblRuleHits()
        });
    });

    // Accepts one range or a list, because "paste the block list I got
    // from abuse@" is the common shape and making it one request per line
    // turns a partial failure into N dialogs. Each line is reported on its
    // own: one typo in forty pasted ranges must not lose the other
    // thirty-nine.
    app.post('/api/blacklist/ip', (req, res) => {
        const body = req.body;
        // {items: [...]} is the documented shape; a bare array is accepted
        // too because that is what a client posts when it forgets the
        // wrapper, and treating it as one malformed entry would throw away
        // the whole paste.
        const raw = Array.isArray(body?.items) ? body.items
            : Array.isArray(body) ? body
            : [body?.cidr ?? body];
        const added = [];
        const updated = [];
        const errors = [];
        for (const item of raw) {
            const cidr = typeof item === 'string' ? item : item?.cidr;
            const description = typeof item === 'string' ? null : (item?.description ?? null);
            const r = ipblAdd(cidr, {
                description,
                source: (typeof item === 'string' ? null : item?.source) || 'manual'
            });
            if (!r.ok) errors.push({ input: String(cidr == null ? '' : cidr), error: r.error });
            else if (r.created) added.push(r.cidr);
            else updated.push(r.cidr);
        }
        if (added.length || updated.length) {
            eventLog('blacklist.ip.add', `${added.length} new / ${updated.length} existing: ${[...added, ...updated].slice(0, 20).join(', ')}`);
        }
        // 400 only when NOTHING landed. A batch with three typos in forty
        // good lines is a success with a report, not a failure that
        // discards the forty.
        if (!added.length && !updated.length && errors.length) {
            return res.status(400).json({ error: 'no_valid_cidr', added, updated, errors });
        }
        res.json({ success: true, added, updated, errors });
    });

    // id or CIDR, matching removeCidr()'s own tolerance: the UI has the id
    // but a user pasting a range to unblock it only has the CIDR.
    app.delete('/api/blacklist/ip', (req, res) => {
        const target = req.body?.id ?? req.body?.cidr ?? req.query.id ?? req.query.cidr;
        if (target == null || target === '') return res.status(400).json({ error: 'id or cidr required' });
        const r = ipblRemove(target);
        if (!r.ok) return res.status(400).json({ error: r.error });
        // 404 rather than a success with removed:0, so a click on a rule
        // that was deleted in another tab does not look like it worked.
        if (!r.removed) return res.status(404).json({ error: 'not_found' });
        eventLog('blacklist.ip.remove', `Removed ${typeof target === 'string' ? target : `id ${target}`}`);
        res.json({ success: true, removed: r.removed });
    });

    // Pin a hostname's addresses into the deny list. This is the deliberate
    // counterpart to the crawler's no-DNS-on-enqueue rule: resolving every
    // discovered name would put a DNS lookup on the path of every one of a
    // million enqueues, so the lookup happens once, here, because a person
    // asked for it.
    app.post('/api/blacklist/ip/resolve', async (req, res) => {
        const host = String(req.body?.host || '').trim();
        if (!host) return res.status(400).json({ error: 'host required' });
        const r = await ipblResolve(host, {
            description: req.body?.description ?? null,
            ipVersion: req.body?.ipVersion === 6 ? 6 : 4
        });
        if (!r.ok) {
            return res.status(r.error === 'dns_failed' ? 502 : 400).json({
                error: r.error, host, errors: r.errors || []
            });
        }
        if (!r.added.length) {
            return res.status(404).json({ error: 'no_addresses', host, addresses: r.addresses });
        }
        eventLog('blacklist.ip.resolve', `${host} -> ${r.added.join(', ')}`);
        // The TTL caveat is the user's to know about: a pinned address is a
        // snapshot, and a CDN behind round-robin DNS will move to addresses
        // this rule does not name. Answering with the address list makes
        // that visible instead of implying a permanent block.
        res.json({ success: true, host, addresses: r.addresses, added: r.added, errors: r.errors });
    });

    // Toggle one rule without deleting it. Exists because the alternative
    // to "temporarily off" is "delete and retype", which loses the
    // description and the source.
    app.patch('/api/blacklist/ip/:id', (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid id' });
        const activated = req.body?.activated;
        if (activated !== true && activated !== false) {
            return res.status(400).json({ error: 'activated must be a boolean' });
        }
        const r = ipblSetActivated(id, activated);
        if (!r.ok) return res.status(500).json({ error: r.error });
        if (!r.changed) return res.status(404).json({ error: 'not_found' });
        eventLog('blacklist.ip.toggle', `id ${id} ${activated ? 'enabled' : 'disabled'}`);
        res.json({ success: true, id, activated });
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
        const result = await answerWithRAG(req.body.query, null, req.body);
        res.json(result);
    });
    app.get('/api/ai/tools', (req, res) => {
        res.json({ tools: MCP_TOOLS, count: MCP_TOOLS.length });
    });

    // ---- LLM configuration (OpenAI-compatible providers) ----
    // The API key is never echoed back in cleartext; the GET endpoint
    // returns whether one is configured, plus the base URL and model.
    app.get('/api/llm/config', (req, res) => {
        const cfg = getLLMConfig();
        res.json({
            enabled: cfg.enabled,
            baseUrl: cfg.baseUrl,
            model: cfg.model,
            timeoutMs: cfg.timeoutMs,
            apiKeyConfigured: Boolean(cfg.apiKey),
            apiKeyMasked: cfg.apiKey ? cfg.apiKey.slice(0, 4) + '…' + cfg.apiKey.slice(-2) : ''
        });
    });
    app.put('/api/llm/config', (req, res) => {
        const sw = getServerSwitch();
        const updates = req.body || {};
        if (typeof updates.enabled === 'boolean') sw.setConfig('llm.enabled', updates.enabled ? 'true' : 'false');
        if (typeof updates.baseUrl === 'string') sw.setConfig('llm.baseUrl', updates.baseUrl.replace(/\/+$/, ''));
        if (typeof updates.model === 'string') sw.setConfig('llm.model', updates.model);
        if (typeof updates.timeoutMs === 'number') sw.setConfig('llm.timeoutMs', String(updates.timeoutMs));
        if (typeof updates.apiKey === 'string') sw.setConfig('llm.apiKey', updates.apiKey);
        sw.config.save();
        res.json({ success: true, config: getLLMConfig() });
    });
    app.get('/api/llm/models', async (req, res) => {
        const cfg = getLLMConfig();
        try {
            const models = await listLLMModels({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, timeoutMs: cfg.timeoutMs });
            res.json({ models });
        } catch (e) {
            res.status(502).json({ error: e.message, models: [] });
        }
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
