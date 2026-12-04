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
    // The upsert reactivates a row that was switched off, so even a
    // "no new row" outcome changes what isBlacklisted() must answer.
    invalidateBlacklistCache();
}

export function removeEntry(category, urlPattern) {
    const db = getDB();
    db.prepare('DELETE FROM blacklists WHERE category = ? AND url_pattern = ?').run(category, urlPattern);
    invalidateBlacklistCache();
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
 * Compiled-pattern cache.
 *
 * isBlacklisted() sits on the enqueue path and used to be a full table
 * scan plus `new RegExp` per row, per call, to answer a question about a
 * table that only changes when someone clicks a button. One compiled
 * RegExp per active pattern is the whole working set.
 *
 * Two things key the cache, and both are needed:
 *
 *  - the database handle. closeDB() drops the singleton and the next
 *    getDB() may open a different file, so a cache outliving its
 *    connection would answer from the wrong table. Comparing pointers
 *    costs nothing and no version counter catches this.
 *  - explicit invalidation by every mutator below. Nothing outside this
 *    file writes the table — the servlet DB browser only ever SELECTs
 *    from it — so this list is exhaustive rather than optimistic. Anyone
 *    adding a writer later has to call invalidateBlacklistCache().
 */
let _cacheDb = null;
let _cacheEntries = null;

export function invalidateBlacklistCache() {
    _cacheEntries = null;
}

function _activePatterns() {
    const db = getDB();
    if (_cacheEntries && _cacheDb === db) return _cacheEntries;
    const rows = db.prepare('SELECT url_pattern FROM blacklists WHERE activated = 1').all();
    const entries = [];
    for (const row of rows) {
        try {
            // Compiled once here instead of once per call. A pattern that
            // does not compile is dropped for the lifetime of the cache:
            // skipping it costs nothing, while re-throwing on every
            // enqueued link would turn one typo into a crawl-wide stall.
            entries.push(new RegExp(row.url_pattern, 'i'));
        } catch (_) { /* invalid pattern */ }
    }
    _cacheDb = db;
    _cacheEntries = entries;
    return entries;
}

/**
 * Check if a URL is blacklisted.
 */
export function isBlacklisted(url) {
    if (!url) return false;
    const entries = _activePatterns();
    // Nothing to match against — the state of a fresh install and the
    // common case — costs one length check and, once the cache is warm,
    // no database access at all. An empty array is a cached value, not a
    // cold one, so the `entries.length === 0` path is what keeps a table
    // with no rows from being queried on every enqueued link.
    if (entries.length === 0) return false;
    for (const re of entries) {
        if (re.test(url)) return true;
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
