// src/peer/RemoteSearch.js
// YaCy-style distributed search: broadcast a query to N remote peers and
// merge their results with the local index. Mirrors the role of
// net.yacy.search.RemoteSearch in the Java reference.
//
// Protocol choices:
//   - We expose `/solr/select` as the public query endpoint (same shape as the
//     local one) so any YaCy-compatible peer can respond.
//   - We pick `remotesearch.maxcount` peers (default 10) and fan out with a
//     hard timeout of `remotesearch.maxtime` ms (default 3000). Peers that
//     don't respond in time are dropped silently — YaCy's whole-network
//     search is "best-effort, fail-open" by design.
//   - Remote docs are normalised into the same shape as local results so the
//     UI can render them without distinguishing the source. We keep a
//     `shard` field (peer hash) and `source: 'remote'` so the API client can
//     still tell them apart.
import axios from 'axios';
import https from 'https';
import { getDB } from '../db/database.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { LRUCache } from '../util/lruCache.js';

// Allow self-signed certs the same way PeerManager does.
const httpsAgent = new https.Agent({ rejectUnauthorized: false });

// In-process LRU for completed fan-outs. P2P fan-out is the most expensive
// thing the search endpoint does (network round-trips to up to 10 hosts)
// and the same query comes in many times in a session — e.g. when the user
// types into the box, hits enter, then refines. TTL defaults to 60s so the
// network has a chance to publish fresh index updates between repeats.
const _resultCache = new LRUCache({ maxEntries: 500, ttlMs: 60 * 1000 });

/** Cache inspector for the /api/search/cache endpoint. */
export function remoteSearchCacheStats() { return _resultCache.stats(); }
/** Drop all cached P2P fan-out results. */
export function clearRemoteSearchCache() { _resultCache.clear(); }

/**
 * Pick up to `maxcount` peers that have address+port and were seen in the
 * last 7 days (else we'd hammer dead hosts). Randomise order so we don't
 * keep hitting the same subset.
 */
function _pickPeers(maxcount) {
    const db = getDB();
    const since = Date.now() - 7 * 24 * 3600 * 1000;
    const rows = db.prepare(`
        SELECT id, peer_hash, peer_name, address, port
        FROM peers
        WHERE address IS NOT NULL AND address != '' AND last_seen > ?
        ORDER BY RANDOM()
        LIMIT ?
    `).all(since, Math.max(1, maxcount));
    return rows;
}

/**
 * Send a search request to one peer. Resolves to { peer, ok, items, error }.
 * Never throws — failures are returned as `{ok:false}` so the caller can
 * merge partial results.
 */
async function _queryPeer(peer, query, { limit = 10, offset = 0, timeoutMs = 3000 } = {}) {
    const protocol = peer.port === 443 ? 'https' : 'http';
    const url = `${protocol}://${peer.address}:${peer.port || 8090}/solr/select`;
    const t0 = Date.now();
    try {
        const resp = await axios.get(url, {
            timeout: timeoutMs,
            httpsAgent,
            validateStatus: () => true,
            // YaCy peers identify themselves via ?shard= so the remote can
            // record who pings it; we use our own peer hash.
            params: {
                q: query,
                rows: limit,
                start: offset,
                wt: 'json',
                shard: getServerSwitch().getConfig('peer.hash', '') || 'anonymous',
                distrib: 'false',
                time: timeoutMs
            }
        });
        const dt = Date.now() - t0;
        if (resp.status !== 200 || !resp.data) {
            return { peer, ok: false, items: [], error: `HTTP ${resp.status}`, durationMs: dt };
        }
        const docs = (resp.data?.response?.docs) || [];
        const items = docs.map((d, i) => ({
            rank: offset + i + 1,
            urlHash: d.id || null,
            title: d.title || d.url || '',
            url: d.url || '',
            host: d.host || '',
            snippet: d.description || d.snippet || '',
            description: d.description || null,
            language: d.language || null,
            doctype: d.doctype || null,
            author: d.author || null,
            contentLength: d.content_length || null,
            lastModified: d.last_modified ? Date.parse(d.last_modified) : null,
            freshDate: d.fresh_date ? Date.parse(d.fresh_date) : null,
            score: typeof d.score === 'number' ? d.score : 1.0 - i * 0.05,
            // P2P attribution — YaCy tag-style
            source: 'remote',
            shard: peer.peer_hash,
            peer: peer.peer_name,
            peerAddress: `${peer.address}:${peer.port}`,
            favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(d.host || '')}`
        }));
        return { peer, ok: true, items, totalRemote: resp.data?.response?.numFound || items.length, durationMs: dt };
    } catch (e) {
        return { peer, ok: false, items: [], error: e.message, durationMs: Date.now() - t0 };
    }
}

/**
 * Fan out a query to N remote peers in parallel, returning merged items.
 * Never throws.
 *
 * @returns {{ items: object[], peerStats: object[], totalRemote: number,
 *             peerCount: number, okCount: number, durationMs: number,
 *             timedOut: boolean, query: string, limit: number, offset: number }}
 */
export async function remoteSearch(query, { limit = 10, offset = 0, bypassCache = false } = {}) {
    const sb = getServerSwitch();
    const maxcount = sb.getInt('remotesearch.maxcount', 10);
    // P2P fan-out budget. Lowered from 3000ms to 1200ms so the search
    // waterfall completes well within 2 seconds total: most peers that
    // are alive respond in <500ms, and slow peers don't drag the whole
    // request out. Configurable via server.switch (`remotesearch.maxtime`).
    const maxtime = sb.getInt('remotesearch.maxtime', 1200);
    // Per-peer HTTP timeout. We make it slightly less than maxtime so
    // axios reports a clear timeout error before the caller gives up.
    const perPeerTimeout = Math.max(500, maxtime - 100);
    const enabled = sb.getConfig('search.global', 'true') !== 'false' &&
        sb.getConfig('allowReceiveIndex.search', 'true') !== 'false';

    const t0 = Date.now();
    if (!enabled || !query || !query.trim()) {
        return {
            items: [], peerStats: [], totalRemote: 0, peerCount: 0, okCount: 0,
            durationMs: Date.now() - t0, timedOut: false,
            query, limit, offset, disabled: !enabled
        };
    }

    // Cache hit path. Skipped when the caller passes `bypassCache: true`
    // (e.g. the explicit `?refresh=1` flag from the UI).
    if (!bypassCache) {
        const hit = _resultCache.get([query, limit, offset]);
        if (hit) {
            return { ...hit, durationMs: Date.now() - t0, cacheHit: true };
        }
    }

    const peers = _pickPeers(maxcount);
    if (peers.length === 0) {
        return {
            items: [], peerStats: [], totalRemote: 0, peerCount: 0, okCount: 0,
            durationMs: Date.now() - t0, timedOut: false,
            query, limit, offset
        };
    }

    // Fan out — Promise.allSettled so a single slow peer doesn't kill the rest.
    const settled = await Promise.allSettled(
        peers.map(p => _queryPeer(p, query, { limit, offset, timeoutMs: perPeerTimeout }))
    );

    const peerStats = [];
    const allItems = [];
    let okCount = 0;
    for (let i = 0; i < settled.length; i++) {
        const r = settled[i];
        const peer = peers[i];
        if (r.status === 'fulfilled' && r.value) {
            const v = r.value;
            peerStats.push({
                peer: peer.peer_name,
                peerHash: peer.peer_hash,
                address: `${peer.address}:${peer.port}`,
                ok: v.ok,
                items: v.items.length,
                totalRemote: v.totalRemote,
                durationMs: v.durationMs,
                error: v.error || null
            });
            if (v.ok) {
                okCount++;
                for (const item of v.items) allItems.push(item);
            }
        } else {
            peerStats.push({
                peer: peer.peer_name,
                peerHash: peer.peer_hash,
                address: `${peer.address}:${peer.port}`,
                ok: false,
                items: 0,
                totalRemote: 0,
                durationMs: Date.now() - t0,
                error: r.reason?.message || 'unknown'
            });
        }
    }

    // Deduplicate by URL (or by urlHash when present). Remote hits often
    // overlap with each other when many peers index the same popular site.
    const seen = new Map();
    for (const item of allItems) {
        const key = item.urlHash || item.url || item.title;
        if (!key) continue;
        if (!seen.has(key)) seen.set(key, item);
    }
    const deduped = Array.from(seen.values());
    // Stable order: keep the order remote peers reported them in; the
    // caller can re-rank with their own scoring pass.
    deduped.sort((a, b) => (b.score || 0) - (a.score || 0));

    const durationMs = Date.now() - t0;
    const timedOut = durationMs >= maxtime && okCount < peers.length;
    if (okCount > 0) {
        ConcurrentLog.info(
            'REMOTESEARCH',
            `q="${query}" → ${okCount}/${peers.length} peers, ${deduped.length} unique items in ${durationMs}ms`
        );
    }
    const result = {
        items: deduped,
        peerStats,
        totalRemote: deduped.length,
        peerCount: peers.length,
        okCount,
        durationMs,
        timedOut,
        query,
        limit,
        offset
    };
    // Cache successful fan-outs (even okCount===0 — a fresh empty result is
    // still useful to short-circuit retries for the next minute).
    _resultCache.set([query, limit, offset], { ...result });
    return { ...result, cacheHit: false };
}

/**
 * Convenience wrapper: merge a local result list with a remote result list.
 *
 * YaCy's strategy (mirrors net.yacy.search.Switchboard.searchQuery):
 *   - Split the result budget roughly evenly between local and remote
 *     (default ~50/50) so the user actually sees both.
 *   - Each side is sorted by its own score first; local hits then have
 *     `source:'local'` attached.
 *   - We dedupe across sides by URL/hash (local preferred on collisions).
 *
 * @returns {{ items, localCount, remoteCount }}
 */
export function mergeResults(localItems, remoteItems, { limit = 10 } = {}) {
    const half = Math.ceil(limit / 2);
    // Score side A: local
    const localSeed = (localItems || []).slice();
    localSeed.sort((a, b) => (b.score || 0) - (a.score || 0));
    const localRanked = localSeed.slice(0, half).map(it => ({ ...it, source: 'local' }));
    // Score side B: remote
    const remoteSeed = (remoteItems || []).slice();
    remoteSeed.sort((a, b) => (b.score || 0) - (a.score || 0));
    const remoteRanked = remoteSeed.slice(0, limit - half).map(it => ({ ...it, source: it.source || 'remote' }));

    // Interleave by score (YaCy plasmaSearchResults style). Both arrays are
    // pre-sorted desc by score so we walk each with a cursor and pick the
    // higher of the two at every step.
    const out = [];
    const seen = new Set();
    let i = 0, j = 0;
    let localCount = 0;
    let remoteCount = 0;
    while (out.length < limit && (i < localRanked.length || j < remoteRanked.length)) {
        const a = localRanked[i];
        const b = remoteRanked[j];
        let pick = null;
        if (a && b) {
            const sa = a.score || 0;
            const sb = b.score || 0;
            // YaCy tie-break: prefer local so the originating peer is canonical.
            pick = sa >= sb ? a : b;
        } else {
            pick = a || b;
        }
        const key = pick.urlHash || pick.url || pick.title;
        if (key && !seen.has(key)) {
            seen.add(key);
            out.push(pick);
            if (pick.source === 'local') localCount++; else remoteCount++;
        }
        // advance whichever pointer produced the pick (or both on collisions)
        if (pick === a) i++; else j++;
        if (!a || !b) {
            if (!a) i = Infinity;
            if (!b) j = Infinity;
        }
    }
    // Top-up with anything still pending (covers dedup drops).
    for (const it of [...localRanked.slice(i), ...remoteRanked.slice(j)]) {
        if (out.length >= limit) break;
        const key = it.urlHash || it.url || it.title;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(it);
        if (it.source === 'local') localCount++; else remoteCount++;
    }
    const ranked = out.map((it, i) => ({ ...it, rank: i + 1 }));
    return { items: ranked, localCount, remoteCount };
}