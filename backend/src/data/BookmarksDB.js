// src/data/BookmarksDB.js
// Bookmarks database. Mirrors net.yacy.data.BookmarksDB
import crypto from 'crypto';
import { getDB } from '../db/database.js';

export function hashUrl(url) {
    return crypto.createHash('sha256').update(url).digest('base64').slice(0, 22);
}

export function addBookmark(username, url, opts = {}) {
    const db = getDB();
    const urlHash = hashUrl(url);
    const title = opts.title || url;
    const tags = Array.isArray(opts.tags) ? opts.tags.join(',') : (opts.tags || '');
    const description = opts.description || '';
    db.prepare(`
        INSERT INTO bookmarks(username, url_hash, url, title, tags, description, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(username, url_hash) DO UPDATE SET title = excluded.title, tags = excluded.tags, description = excluded.description, updated_at = excluded.updated_at
    `).run(username, urlHash, url, title, tags, description, Date.now(), Date.now());
    return urlHash;
}

export function removeBookmark(username, url) {
    const db = getDB();
    const urlHash = hashUrl(url);
    db.prepare('DELETE FROM bookmarks WHERE username = ? AND url_hash = ?').run(username, urlHash);
}

export function clearBookmarks(username) {
    const db = getDB();
    const r = db.prepare('DELETE FROM bookmarks WHERE username = ?').run(username);
    return r.changes || 0;
}

export function listBookmarks(username, { limit = 100, offset = 0 } = {}) {
    const db = getDB();
    return db.prepare(`
        SELECT b.*, c.title AS indexed_title, c.description AS indexed_desc
        FROM bookmarks b
        LEFT JOIN citations c ON c.url_hash = b.url_hash
        WHERE b.username = ?
        ORDER BY b.created_at DESC LIMIT ? OFFSET ?
    `).all(username, limit, offset);
}

export function searchBookmarks(username, query) {
    const db = getDB();
    return db.prepare(`
        SELECT * FROM bookmarks
        WHERE username = ? AND (title LIKE ? OR url LIKE ? OR tags LIKE ?)
        ORDER BY created_at DESC LIMIT 100
    `).all(username, `%${query}%`, `%${query}%`, `%${query}%`);
}

export function bookmarkStats(username) {
    const db = getDB();
    return {
        total: db.prepare('SELECT COUNT(*) AS c FROM bookmarks WHERE username = ?').get(username).c
    };
}
