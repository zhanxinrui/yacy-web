// src/search/SearchEngine.js
// Search engine: query, ranking, snippets. Mirrors net.yacy.search.query.SearchEvent
// and net.yacy.search.ranking.RankingProfile.
import crypto from 'crypto';
import { getDB } from '../db/database.js';
import { lookupWord } from '../db/wordIndex.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { makeSnippet } from '../utils/HTMLToolkit.js';
import { tokenize } from '../document/Tokenizer.js';

const SEARCH_EVENTS = new Map(); // eventID -> SearchEvent

export class SearchEvent {
    constructor(query, options = {}) {
        this.id = 'evt-' + crypto.randomBytes(6).toString('hex');
        this.query = query;
        this.options = options;
        this.startTime = Date.now();
        this.endTime = null;
        this.results = null;
        this.localCount = 0;
        this.remoteCount = 0;
        this.peerCount = 0;
        this.feedRunning = false;
    }
}

export class SearchEngine {
    constructor() {
        this.sb = getServerSwitch();
        // Last 200 search events
    }

    /**
     * Run a search. Returns an event id and the search event.
     */
    search(query, options = {}) {
        const event = new SearchEvent(query, options);
        const { limit = 10, offset = 0 } = options;
        try {
            event.results = this._doSearch(query, options);
            event.localCount = event.results.totalCount;
            event.endTime = Date.now();
            event.durationMs = event.endTime - event.startTime;
        } catch (e) {
            event.error = e.message;
            event.results = { items: [], totalCount: 0 };
        }
        SEARCH_EVENTS.set(event.id, event);
        if (SEARCH_EVENTS.size > 200) {
            const firstKey = SEARCH_EVENTS.keys().next().value;
            SEARCH_EVENTS.delete(firstKey);
        }
        return event;
    }

    getEvent(eventId) {
        return SEARCH_EVENTS.get(eventId);
    }

    _doSearch(query, options = {}) {
        const { limit = 10, offset = 0, contentDom = null, language = null } = options;
        if (!query || !query.trim()) {
            return { items: [], totalCount: 0, query };
        }
        const db = getDB();
        // Lookup word matches via FTS5
        const matches = lookupWord(query);
        if (matches.length === 0) {
            return { items: [], totalCount: 0, query };
        }
        // Get URL hashes and join with citations + urls
        const hashes = matches.map(m => m.url_hash);
        const placeholders = hashes.map(() => '?').join(',');
        let sql = `
            SELECT c.url_hash, c.title, c.snippet, c.keywords, c.description, c.url, c.host,
                c.language, c.doctype, c.content_length, c.crawldepth, c.fresh_date,
                u.last_crawled, u.last_modified, u.http_status, u.inbound_links, u.outbound_links,
                u.score, u.content_type, u.author
            FROM citations c
            LEFT JOIN urls u ON u.url_hash = c.url_hash
            WHERE c.url_hash IN (${placeholders})
        `;
        const params = [...hashes];
        if (contentDom) { sql += ' AND c.host = ?'; params.push(contentDom); }
        if (language) { sql += ' AND c.language = ?'; params.push(language); }
        const rows = db.prepare(sql).all(...params);

        // Apply YaCy ranking
        const ranked = rows.map(row => ({ ...row, score: this._rank(query, row, matches) }))
            .sort((a, b) => b.score - a.score);

        const totalCount = ranked.length;
        const items = ranked.slice(offset, offset + limit).map((row, i) => {
            const finalSnippet = makeSnippet(
                row.description || row.snippet || row.keywords || '',
                query,
                240
            );
            return {
                rank: offset + i + 1,
                urlHash: row.url_hash,
                title: row.title || row.url,
                url: row.url,
                host: row.host,
                snippet: finalSnippet,
                description: row.description,
                keywords: row.keywords,
                language: row.language,
                doctype: row.doctype,
                author: row.author,
                contentLength: row.content_length,
                score: row.score,
                lastModified: row.last_modified,
                freshDate: row.fresh_date,
                favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(row.host || '')}`
            };
        });
        return { items, totalCount, query, offset, limit, matches: matches.length };
    }

    /**
     * YaCy-like ranking algorithm.
     * Combines:
     *  - Local relevance (term match position)
     *  - Host freshness
     *  - Inbound links
     *  - URL normalization bonus
     */
    _rank(query, row, matches) {
        const q = query.toLowerCase().split(/\s+/);
        const text = [
            row.title || '',
            row.description || '',
            row.snippet || '',
            row.keywords || '',
            row.url || ''
        ].join(' ').toLowerCase();
        // Term frequency score
        let score = 0;
        for (const t of q) {
            const occurrences = (text.match(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
            score += Math.min(occurrences, 5) * 1.0;
            // Title bonus
            if (row.title && row.title.toLowerCase().includes(t)) score += 3.0;
            // URL bonus
            if (row.url && row.url.toLowerCase().includes(t)) score += 1.0;
        }
        // Freshness bonus (newer = higher)
        if (row.fresh_date) {
            const ageDays = (Date.now() - row.fresh_date) / (1000 * 3600 * 24);
            score += Math.max(0, 5 - ageDays / 30);
        }
        // Inbound link bonus
        if (row.inbound_links) score += Math.min(row.inbound_links * 0.05, 3);
        // Pre-existing URL score
        if (row.score) score += row.score;
        // Hosts with high-level domain boost
        return score;
    }

    /**
     * Generate "Did you mean" suggestions.
     */
    didYouMean(query) {
        const db = getDB();
        const words = tokenize(query, { removeStopWords: false });
        const suggestions = new Set();
        for (const w of words) {
            if (w.length < 4) continue;
            const pattern = w.slice(0, -1) + '%';
            const rows = db.prepare('SELECT word FROM words WHERE word LIKE ? ORDER BY freq DESC LIMIT 3').all(pattern);
            for (const r of rows) {
                if (r.word !== w) suggestions.add(r.word);
            }
        }
        return Array.from(suggestions).slice(0, 5);
    }

    /**
     * Suggest auto-completion terms.
     */
    suggest(prefix) {
        if (!prefix || prefix.length < 1) return [];
        const db = getDB();
        const rows = db.prepare('SELECT word FROM words WHERE word LIKE ? ORDER BY freq DESC LIMIT 20').all(prefix + '%');
        return rows.map(r => r.word);
    }
}

let _engine = null;
export function getSearchEngine() {
    if (!_engine) _engine = new SearchEngine();
    return _engine;
}
