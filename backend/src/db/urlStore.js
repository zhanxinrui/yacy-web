// src/db/urlStore.js
// URL store: store and query URLs (hash + metadata)
// Equivalent to net.yacy.kelondro.blob.BEncodedURL or plasmaURL
import crypto from 'crypto';
import { getDB } from './database.js';

export function hashUrl(url) {
    return crypto.createHash('sha256').update(url).digest('base64').slice(0, 22);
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
    return row || null;
}

export function listUrls({ limit = 100, offset = 0, host = null, indexed = null, status = null } = {}) {
    const db = getDB();
    let sql = 'SELECT * FROM urls WHERE 1=1';
    const params = [];
    if (host) { sql += ' AND host = ?'; params.push(host); }
    if (indexed !== null) { sql += ' AND indexed = ?'; params.push(indexed ? 1 : 0); }
    if (status) { sql += ' AND http_status = ?'; params.push(status); }
    sql += ' ORDER BY id DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);
    return db.prepare(sql).all(...params);
}

export function deleteUrl(urlOrHash) {
    const db = getDB();
    const hash = (typeof urlOrHash === 'string' && urlOrHash.length === 22) ? urlOrHash : hashUrl(urlOrHash);
    db.prepare('DELETE FROM urls WHERE url_hash = ?').run(hash);
    db.prepare('DELETE FROM rwi WHERE url_hash = ?').run(hash);
    db.prepare('DELETE FROM citations WHERE url_hash = ?').run(hash);
    db.prepare('DELETE FROM rwi_fts WHERE url_hash = ?').run(hash);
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
