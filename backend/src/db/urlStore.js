// src/db/urlStore.js
// URL store: store and query URLs (hash + metadata)
// Equivalent to net.yacy.kelondro.blob.BEncodedURL or plasmaURL
import crypto from 'crypto';
import { getDB } from './database.js';
import { removeRWI } from './wordIndex.js';

// Common tracking / session parameters that real-world crawlers see
// again and again. Stripping them keeps the same content from showing
// up as "different" URLs in the index.
const DEFAULT_TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'fbclid', 'gclid', 'gclsrc', 'msclkid', 'mc_cid', 'mc_eid',
    '_ga', '_gl', 'ref', 'ref_src', 'ref_url', 'src', 'source',
    'spm', 'igshid', 'yclid', '_hsenc', '_hsmi', 'mkt_tok'
]);

/**
 * Best-effort URL canonicalisation. Returns a normalised form that's
 * safe to hash for dedup purposes — same content + same host → same
 * canonical URL → same hash, so the row collapses into one in the
 * index. Inspired by RFC 3986 normalisation plus a few pragmatic
 * tweaks (drop fragments, strip known trackers, lowercase host).
 */
export function canonicalizeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
    let s = rawUrl.trim();
    let parsed;
    try {
        parsed = new URL(s);
    } catch (_) {
        return rawUrl; // unparseable — keep the raw string
    }
    // 1. Lowercase scheme + host (case-sensitive elsewhere).
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    // 2. Drop default port for the scheme.
    if ((parsed.protocol === 'http:' && parsed.port === '80') ||
        (parsed.protocol === 'https:' && parsed.port === '443')) {
        parsed.port = '';
    }
    // 3. Drop fragment — clients don't actually fetch them.
    parsed.hash = '';
    // 4. Strip + sort query params (trackers first, then alphabetic).
    const sp = parsed.searchParams;
    for (const k of Array.from(sp.keys())) {
        if (DEFAULT_TRACKING_PARAMS.has(k.toLowerCase())) sp.delete(k);
    }
    const remaining = Array.from(sp.entries())
        .map(([k, v]) => [k, v])
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    parsed.search = '';
    for (const [k, v] of remaining) parsed.searchParams.append(k, v);
    // 5. Normalise path: collapse runs of `/` and decode then re-encode.
    let path = parsed.pathname || '/';
    path = path.replace(/\/{2,}/g, '/');
    // 6. Make sure the root has a trailing slash so /Articles and
    //    /Articles/ don't both exist for "homepage" hosts.
    if (path === '') path = '/';
    // 7. If the path has no recognised file extension (most CMS /
    //    blog URLs don't), force a trailing slash so /Articles/1083090
    //    and /Articles/1083090/ collide on the same hash. Files
    //    (.html, .pdf, .json …) keep their exact name.
    if (path !== '/' && !/\.[a-z0-9]{1,6}$/i.test(path)) {
        if (!path.endsWith('/')) path = path + '/';
    }
    parsed.pathname = path;
    return parsed.toString();
}

export function hashUrl(url) {
    // Hash the canonical form so equivalent URLs collapse onto one row.
    return crypto.createHash('sha256').update(canonicalizeUrl(url)).digest('base64').slice(0, 22);
}

export function upsertUrl(urlObj) {
    const db = getDB();
    const now = Date.now();
    const hash = urlObj.url_hash || hashUrl(urlObj.url);
    const existing = db.prepare('SELECT id FROM urls WHERE url_hash = ?').get(hash);
    const data = {
        url_hash: hash,
        url: urlObj.url,
        normalized_url: urlObj.normalized_url || urlObj.url,
        host: urlObj.host || null,
        protocol: urlObj.protocol || null,
        port: urlObj.port || null,
        title: urlObj.title || null,
        description: urlObj.description || null,
        author: urlObj.author || null,
        keywords: urlObj.keywords || null,
        content_type: urlObj.content_type || null,
        content_length: urlObj.content_length || 0,
        language: urlObj.language || null,
        charset: urlObj.charset || null,
        http_status: urlObj.http_status || 200,
        doctype: urlObj.doctype || null,
        last_crawled: urlObj.last_crawled || (existing ? undefined : now),
        last_modified: urlObj.last_modified || null,
        first_seen: existing ? undefined : now,
        crawled_count: urlObj.crawled_count ?? (existing ? undefined : 1),
        failed_count: urlObj.failed_count || 0,
        failure_reason: urlObj.failure_reason || null,
        referrer: urlObj.referrer || null,
        score: urlObj.score || 0,
        inbound_links: urlObj.inbound_links || 0,
        outbound_links: urlObj.outbound_links || 0,
        flags: urlObj.flags || 0,
        indexed: urlObj.indexed ? 1 : 0
    };
    // Strip undefined values to avoid SQL errors
    const cols = Object.entries(data).filter(([_, v]) => v !== undefined);
    if (existing) {
        const setSql = cols.filter(([k]) => k !== 'url_hash').map(([k]) => `${k} = ?`).join(', ');
        const vals = cols.filter(([k]) => k !== 'url_hash').map(([_, v]) => v);
        db.prepare(`UPDATE urls SET ${setSql} WHERE url_hash = ?`).run(...vals, hash);
    } else {
        const colList = cols.map(([k]) => k).join(', ');
        const placeholders = cols.map(() => '?').join(', ');
        const vals = cols.map(([_, v]) => v);
        db.prepare(`INSERT INTO urls(${colList}) VALUES (${placeholders})`).run(...vals);
    }
    return hash;
}

export function getUrl(urlOrHash) {
    const db = getDB();
    const row = db.prepare('SELECT * FROM urls WHERE url_hash = ? OR url = ?').get(urlOrHash, urlOrHash);
    if (!row) return null;
    let s = 'pending';
    if (row.indexed === 1) s = 'indexed';
    else if (row.http_status != null && row.http_status >= 400) s = 'failed';
    return {
        hash: row.url_hash,
        url: row.url,
        normalizedUrl: row.normalized_url,
        host: row.host,
        protocol: row.protocol,
        port: row.port,
        title: row.title,
        description: row.description,
        author: row.author,
        keywords: row.keywords,
        contentType: row.content_type,
        size: row.content_length || 0,
        language: row.language,
        charset: row.charset,
        status: s,
        httpStatus: row.http_status,
        doctype: row.doctype,
        crawledCount: row.crawled_count || 0,
        failedCount: row.failed_count || 0,
        failureReason: row.failure_reason,
        fetchedAt: row.last_crawled || null,
        lastModified: row.last_modified || null,
        firstSeen: row.first_seen || null,
        score: row.score || 0,
        inboundLinks: row.inbound_links || 0,
        outboundLinks: row.outbound_links || 0,
        referrer: row.referrer,
        indexed: !!row.indexed
    };
}

export function listUrls({ limit = 100, offset = 0, host = null, indexed = null, status = null, q = null } = {}) {
    const db = getDB();
    // We do two queries: a SELECT for the page and a COUNT(*) for the
    // total. We could use a windowed COUNT() OVER() and do it in one
    // round-trip, but COUNT(*) on urls.id is cheap (PK lookup) and
    // splitting the queries lets the query planner cache them
    // independently across paginated calls.
    const where = [];
    const params = [];
    if (host) { where.push('host = ?'); params.push(host); }
    if (indexed !== null) { where.push('indexed = ?'); params.push(indexed ? 1 : 0); }
    if (status) { where.push('http_status = ?'); params.push(status); }
    if (q) {
        // FTS5 keeps the search cheap on large indexes; fall back to
        // LIKE when the FTS table is empty (first run, after a clear,
        // or for CJK queries that don't tokenise into FTS terms).
        // Escape `%` and `_` in the user query so a literal `_` in a
        // hostname doesn't accidentally act as a wildcard. We use `|`
        // as the ESCAPE char because it never appears in a URL or
        // title and SQLite is happy with any single character.
        const like = `%${q.replace(/[|%_]/g, ch => '|' + ch)}%`;
        where.push("(url LIKE ? ESCAPE '|' OR title LIKE ? ESCAPE '|' OR host LIKE ? ESCAPE '|')");
        params.push(like, like, like);
    }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    let total = 0;
    try {
        total = db.prepare(`SELECT COUNT(*) AS c FROM urls ${whereSql}`).get(...params).c;
    } catch (_) { total = 0; }

    const rows = db.prepare(`
        SELECT * FROM urls ${whereSql}
        ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    // Synthesize a friendly `status` field and rename snake_case columns
    // to camelCase so the frontend can render columns without doing
    // case conversions on every row.
    const normalised = rows.map((r) => {
        let s = 'pending';
        if (r.indexed === 1) s = 'indexed';
        else if (r.http_status != null && r.http_status >= 400) s = 'failed';
        return {
            hash: r.url_hash,
            url: r.url,
            normalizedUrl: r.normalized_url,
            host: r.host,
            protocol: r.protocol,
            port: r.port,
            title: r.title,
            description: r.description,
            author: r.author,
            keywords: r.keywords,
            contentType: r.content_type,
            size: r.content_length || 0,
            language: r.language,
            charset: r.charset,
            status: s,
            httpStatus: r.http_status,
            doctype: r.doctype,
            crawledCount: r.crawled_count || 0,
            failedCount: r.failed_count || 0,
            failureReason: r.failure_reason,
            fetchedAt: r.last_crawled || null,
            lastModified: r.last_modified || null,
            firstSeen: r.first_seen || null,
            score: r.score || 0,
            inboundLinks: r.inbound_links || 0,
            outboundLinks: r.outbound_links || 0,
            indexed: !!r.indexed
        };
    });
    return { rows: normalised, total };
}

export function deleteUrl(urlOrHash) {
    const db = getDB();
    const hash = (typeof urlOrHash === 'string' && urlOrHash.length === 22) ? urlOrHash : hashUrl(urlOrHash);
    db.prepare('DELETE FROM urls WHERE url_hash = ?').run(hash);
    // removeRWI owns the rwi/rwi_fts teardown: it deletes the FTS5 rows
    // by rowid instead of `WHERE url_hash = ?`, which FTS5 answers with a
    // full scan of the table. Duplicating that DELETE here is what made
    // purging a URL cost more the longer the instance had been running.
    removeRWI(hash);
    db.prepare('DELETE FROM citations WHERE url_hash = ?').run(hash);
}

export function urlStats() {
    const db = getDB();
    const total = db.prepare('SELECT COUNT(*) AS c FROM urls').get().c;
    const indexed = db.prepare('SELECT COUNT(*) AS c FROM urls WHERE indexed = 1').get().c;
    const failed = db.prepare('SELECT COUNT(*) AS c FROM urls WHERE http_status >= 400').get().c;
    const hosts = db.prepare('SELECT COUNT(DISTINCT host) AS c FROM urls').get().c;
    const bytes = db.prepare('SELECT COALESCE(SUM(content_length), 0) AS s FROM urls').get().s;
    // Status breakdown — synthesized from indexed + http_status columns
    const byStatus = {
        indexed,
        failed,
        pending: Math.max(0, total - indexed - failed)
    };
    // Citations
    const citations = db.prepare('SELECT COUNT(*) AS c FROM citations').get().c;
    return { total, indexed, failed, hosts, bytes, citations, byStatus };
}

export function markIndexed(urlHash) {
    const db = getDB();
    db.prepare('UPDATE urls SET indexed = 1 WHERE url_hash = ?').run(urlHash);
}

// ---- Dedup --------------------------------------------------------------
// The url_hash column is now derived from canonicalizeUrl(), so a fresh
// insert with `https://Example.com/Page/` and `https://example.com/Page`
// collide on the same row. But rows that were inserted *before* the
// canonicalisation change still carry their old (raw-URL) hash, so we
// can find pre-existing near-duplicates by re-hashing everything on the
// fly and grouping by the canonical hash.

/**
 * Find groups of URL rows that map to the same canonical URL. Returns
 * the largest groups first so the UI can show the user the most
 * impactful merges at the top.
 *
 * @param {{limit?: number}} [opts]
 */
export function findDuplicateGroups({ limit = 50 } = {}) {
    const db = getDB();
    const rows = db.prepare(`
        SELECT id, url_hash, url, normalized_url, host, title, http_status,
               crawled_count, last_crawled, first_seen, content_length
        FROM urls
    `).all();
    // Bucket by canonical hash. Keep the row's original hash around so
    // we can still merge using the existing FK references.
    const buckets = new Map();
    for (const r of rows) {
        try {
            const canon = canonicalizeUrl(r.url);
            const key = hashUrl(canon);
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push({ ...r, canonicalUrl: canon });
        } catch (_) { /* skip malformed URLs */ }
    }
    const groups = [];
    for (const [canonHash, items] of buckets) {
        if (items.length < 2) continue;
        // Only count "near-duplicates" — same host, similar URL (i.e.
        // hash collision on different paths is treated as a false
        // positive and not shown). This avoids surfacing SHA-256 22-char
        // collisions on totally unrelated URLs.
        const byHost = new Map();
        for (const it of items) {
            const h = (it.host || '').toLowerCase();
            if (!byHost.has(h)) byHost.set(h, []);
            byHost.get(h).push(it);
        }
        for (const [host, list] of byHost) {
            if (list.length < 2) continue;
            list.sort((a, b) => (b.last_crawled || 0) - (a.last_crawled || 0));
            groups.push({
                canonicalUrl: list[0].canonicalUrl,
                canonicalHash: canonHash,
                host,
                count: list.length,
                // Keep the row that was most recently touched as the
                // "winner" so the index keeps the freshest metadata.
                winnerHash: list[0].url_hash,
                items: list.map((it) => ({
                    hash: it.url_hash,
                    url: it.url,
                    title: it.title,
                    httpStatus: it.http_status,
                    crawledCount: it.crawled_count || 0,
                    lastCrawled: it.last_crawled || null,
                    firstSeen: it.first_seen || null,
                    size: it.content_length || 0
                }))
            });
        }
    }
    // Largest groups first so the user sees the biggest wins.
    groups.sort((a, b) => b.count - a.count);
    return groups.slice(0, limit);
}

/**
 * Merge a list of url_hashes into a single canonical row. The first
 * hash in the list is treated as the winner (its row is kept and its
 * url_hash is rewritten to the canonical hash); the rest are deleted
 * after their child references in rwi / citations / rwi_fts are
 * re-pointed at the winner.
 *
 * Returns { winnerHash, removed: [{ from, to }] }.
 */
export function mergeDuplicates(hashes) {
    if (!Array.isArray(hashes) || hashes.length < 2) {
        return { winnerHash: hashes?.[0] || null, removed: [] };
    }
    const db = getDB();
    const rows = hashes.map((h) => db.prepare('SELECT * FROM urls WHERE url_hash = ?').get(h)).filter(Boolean);
    if (rows.length < 2) {
        return { winnerHash: rows[0]?.url_hash || null, removed: [] };
    }
    // Winner = the most recently crawled row.
    rows.sort((a, b) => (b.last_crawled || 0) - (a.last_crawled || 0));
    const winner = rows[0];
    const losers = rows.slice(1);
    // Compute the canonical hash from any row (they all canonicalise
    // to the same value, modulo malformed URLs).
    const canonicalHash = hashUrl(canonicalizeUrl(winner.url));
    const removed = [];
    const tx = db.transaction(() => {
        for (const loser of losers) {
            if (loser.url_hash === canonicalHash) {
                // The loser already carries the canonical hash — only
                // need to delete it.
                removed.push({ from: loser.url_hash, to: winner.url_hash, note: 'loser already canonical' });
                db.prepare('DELETE FROM urls WHERE url_hash = ?').run(loser.url_hash);
                continue;
            }
            if (winner.url_hash !== canonicalHash) {
                // Rewrite the winner's url_hash to the canonical hash
                // so future inserts collide on it. We update in two
                // steps because the urls row has FK references.
                db.prepare('UPDATE rwi SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, winner.url_hash);
                db.prepare('UPDATE rwi_fts SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, winner.url_hash);
                db.prepare('UPDATE citations SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, winner.url_hash);
                db.prepare('UPDATE urls SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, winner.url_hash);
                removed.push({ from: winner.url_hash, to: canonicalHash, note: 'winner re-keyed' });
            }
            // Re-point the loser's FK rows to the canonical hash, then
            // delete the loser row. We do this even if winner was
            // already canonical — its url_hash is still the canonical
            // one.
            db.prepare('UPDATE rwi SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, loser.url_hash);
            db.prepare('UPDATE rwi_fts SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, loser.url_hash);
            db.prepare('UPDATE citations SET url_hash = ? WHERE url_hash = ?').run(canonicalHash, loser.url_hash);
            db.prepare('DELETE FROM urls WHERE url_hash = ?').run(loser.url_hash);
            removed.push({ from: loser.url_hash, to: canonicalHash, note: 'loser merged' });
        }
        // If the winner row was re-keyed, refresh our local reference
        // so the return value reflects the final hash.
        if (winner.url_hash !== canonicalHash) {
            winner.url_hash = canonicalHash;
        }
    });
    tx();
    return { winnerHash: canonicalHash, removed };
}

/**
 * Bulk dedup: scan the whole table for canonical duplicates and merge
 * every group it finds. Used by the "一键去重" button.
 */
export function dedupAll({ dryRun = true } = {}) {
    const groups = findDuplicateGroups({ limit: 10000 });
    if (dryRun) {
        return {
            groups: groups.length,
            totalDuplicates: groups.reduce((s, g) => s + (g.count - 1), 0),
            preview: groups.slice(0, 10).map((g) => ({
                canonicalUrl: g.canonicalUrl,
                host: g.host,
                count: g.count
            }))
        };
    }
    // Count deletions, not merge operations. mergeDuplicates() also
    // reports a 'winner re-keyed' entry when the surviving row was still
    // carrying a pre-canonicalisation hash, and that entry removes
    // nothing. Counting it would report more rows deleted than the table
    // can lose -- which is exactly the kind of number a "duplicates must
    // not be counted twice" tool must never print.
    let removed = 0;
    let rekeyed = 0;
    for (const g of groups) {
        const result = mergeDuplicates(g.items.map((it) => it.hash));
        for (const entry of result.removed) {
            if (entry.note === 'winner re-keyed') rekeyed++;
            else removed++;
        }
    }
    return { groups: groups.length, merged: removed, removed, rekeyed };
}
