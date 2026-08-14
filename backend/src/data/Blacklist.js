// src/data/Blacklist.js
// URL blacklist. Mirrors net.yacy.repository.Blacklist
import { getDB } from '../db/database.js';

export function addEntry(opts) {
    const db = getDB();
    const { category = 'generic', urlPattern, description = '', source = 'manual' } = opts;
    if (!urlPattern) throw new Error('urlPattern required');
    db.prepare(`
        INSERT INTO blacklists(category, url_pattern, url_hash, description, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(category, url_pattern) DO UPDATE SET description = excluded.description, activated = 1
    `).run(category, urlPattern, null, description, source, Date.now());
}

export function removeEntry(category, urlPattern) {
    const db = getDB();
    db.prepare('DELETE FROM blacklists WHERE category = ? AND url_pattern = ?').run(category, urlPattern);
}

export function listEntries({ category = null, limit = 100, offset = 0 } = {}) {
    const db = getDB();
    if (category) {
        return db.prepare('SELECT * FROM blacklists WHERE category = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(category, limit, offset);
    }
    return db.prepare('SELECT * FROM blacklists ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
}

export function listCategories() {
    const db = getDB();
    return db.prepare('SELECT category, COUNT(*) AS c FROM blacklists GROUP BY category').all();
}

/**
 * Check if a URL is blacklisted.
 */
export function isBlacklisted(url) {
    const db = getDB();
    const rows = db.prepare('SELECT url_pattern FROM blacklists WHERE activated = 1').all();
    for (const row of rows) {
        try {
            const re = new RegExp(row.url_pattern, 'i');
            if (re.test(url)) return true;
        } catch (_) { /* ignore invalid patterns */ }
    }
    return false;
}

export function stats() {
    const db = getDB();
    const total = db.prepare('SELECT COUNT(*) AS c FROM blacklists').get().c;
    const categories = db.prepare('SELECT COUNT(DISTINCT category) AS c FROM blacklists').get().c;
    return { total, categories };
}

export function exportBlacklist() {
    const rows = listEntries({ limit: 100000 });
    return {
        version: '2.0',
        entries: rows,
        exportedAt: new Date().toISOString()
    };
}

export function importBlacklist(data) {
    if (!data || !Array.isArray(data.entries)) return 0;
    let count = 0;
    for (const e of data.entries) {
        try {
            addEntry({
                category: e.category || 'generic',
                urlPattern: e.url_pattern,
                description: e.description,
                source: 'import'
            });
            count++;
        } catch (_) { /* skip */ }
    }
    return count;
}
