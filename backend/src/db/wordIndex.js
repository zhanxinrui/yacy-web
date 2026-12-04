// src/db/wordIndex.js
// Reverse word index. Mirrors net.yacy.kelondro.rwi.RWIHashOrder but using SQLite FTS5.
// Provides URL → words and word → URLs lookup.

import crypto from 'crypto';
import { getDB } from './database.js';

export function hashWord(word) {
    return crypto.createHash('sha256').update(word).digest('base64').slice(0, 22);
}

export function getOrCreateWordId(word) {
    const db = getDB();
    const wordHash = hashWord(word);
    const row = db.prepare('SELECT id FROM words WHERE word_hash = ?').get(wordHash);
    if (row) return row.id;
    db.prepare('INSERT OR IGNORE INTO words(word_hash, word, freq) VALUES (?, ?, 0)').run(wordHash, word);
    const newRow = db.prepare('SELECT id FROM words WHERE word_hash = ?').get(wordHash);
    return newRow ? newRow.id : null;
}

/**
 * Add a word→url mapping. Replaces existing one for the same (url,word) pair.
 *
 * The `rwi_fts` write keys off `rwi.id` — which is the FTS5 table's own
 * rowid — rather than appending. Two reasons, and the second is the one
 * that mattered:
 *
 *  1. Correctness. A bare INSERT has no uniqueness to violate, so
 *     re-indexing a URL (every recrawl does this) appended another copy
 *     instead of replacing the old one. FTS5 has no UPSERT, so there was
 *     nothing to stop it and the table grew a duplicate per re-crawl:
 *     28.5M rows against 27.0M real ones, with the duplicates carrying
 *     full position lists and never being searched off.
 *  2. Cost. `DELETE FROM rwi_fts WHERE url_hash = ?` looks like an index
 *     hit and is not one — FTS5 has no secondary index on a column value,
 *     so that predicate degrades to a full scan of the table. Deleting by
 *     rowid is the one thing FTS5 does index.
 */
export function addRWI(urlHash, word, positions = null, tf = 1.0) {
    const db = getDB();
    const wordHash = hashWord(word);
    const posJson = JSON.stringify(positions);
    db.prepare(`
        INSERT INTO rwi(url_hash, word_hash, positions, tf) VALUES (?, ?, ?, ?)
        ON CONFLICT(url_hash, word_hash) DO UPDATE SET positions = excluded.positions, tf = excluded.tf
    `).run(urlHash, wordHash, posJson, tf);
    // Read the id back rather than trusting lastInsertRowid: on the
    // DO UPDATE branch of an upsert that value is whatever row happened
    // to be inserted last, not this row. The UNIQUE index makes this
    // lookup a single descent.
    const row = db.prepare('SELECT id FROM rwi WHERE url_hash = ? AND word_hash = ?').get(urlHash, wordHash);
    if (row) {
        db.prepare(`
            INSERT OR REPLACE INTO rwi_fts(rowid, word, url_hash, positions) VALUES (?, ?, ?, ?)
        `).run(row.id, word, urlHash, posJson);
    }
    db.prepare('UPDATE words SET freq = freq + 1 WHERE word_hash = ?').run(wordHash);
}

export function removeRWI(urlHash) {
    const db = getDB();
    const rows = db.prepare('SELECT id, word_hash FROM rwi WHERE url_hash = ?').all(urlHash);
    db.prepare('DELETE FROM rwi WHERE url_hash = ?').run(urlHash);
    const dropFts = db.prepare('DELETE FROM rwi_fts WHERE rowid = ?');
    const decFreq = db.prepare('UPDATE words SET freq = MAX(0, freq - 1) WHERE word_hash = ?');
    for (const r of rows) {
        dropFts.run(r.id);
        decFreq.run(r.word_hash);
    }
}

/**
 * Lookup URL hashes for a query string (single-word or phrase).
 * rwi_fts has one word per row, so multi-term queries must be done in JS,
 * not via FTS5 MATCH (FTS5's `MATCH "a" "b"` requires both terms in the same
 * document, which never holds in this inverted index).
 *
 * Returns [{ url_hash, score, match_count }]
 */
export function lookupWord(query) {
    const db = getDB();
    const trimmed = (query || '').trim();
    if (!trimmed) return [];

    // Tokenise: extract quoted phrases, then bare words; strip Solr operators.
    const tokens = [];
    const phraseRe = /"([^"]+)"/g;
    let m;
    while ((m = phraseRe.exec(trimmed)) !== null) {
        const phrase = m[1].trim().toLowerCase();
        if (phrase) tokens.push(..._expandCJKPhrase(phrase));
    }
    const remaining = trimmed.replace(phraseRe, ' ')
        .replace(/[+\-]/g, ' ')
        .replace(/\b(AND|OR|NOT)\b/g, ' ')
        .trim();
    for (const t of remaining.split(/\s+/).filter(Boolean)) {
        const w = t.toLowerCase();
        if (w.length >= 1) tokens.push(..._expandCJKPhrase(w));
    }
    if (tokens.length === 0) return [];

    return _lookupWordTokens(db, tokens);
}

// CJK character ranges (Chinese / Japanese / Korean).
const CJK_RANGE_STR = '\\u4e00-\\u9fff\\u3400-\\u4dbf\\u3040-\\u309f\\u30a0-\\u30ff\\uac00-\\ud7af';
const CJK_CHAR_RE = new RegExp(`[${CJK_RANGE_STR}]`);

/**
 * For CJK input, expand into bigrams so partial-substring matches work.
 * - 1 char  -> just the char (searched via LIKE fallback since FTS5 has no
 *              single-char tokens for the index)
 * - 2 chars -> the 2-char token (a bigram)
 * - N chars  -> N-1 overlapping 2-char tokens, intersected as AND
 *
 * For Latin input, returns the single word as-is.
 */
function _expandCJKPhrase(text) {
    if (!text || !CJK_CHAR_RE.test(text)) {
        return [{ kind: 'word', value: text }];
    }
    // Strip non-CJK chars from the term (handles "搜索 test" cleanly).
    const cjkOnly = text.match(new RegExp(`[${CJK_RANGE_STR}]+`, 'g'));
    if (!cjkOnly) return [{ kind: 'word', value: text }];
    const out = [];
    for (const run of cjkOnly) {
        if (run.length === 1) {
            // Single CJK char — index lookup will fall back to LIKE on the
            // word column.
            out.push({ kind: 'word', value: run });
        } else {
            for (let i = 0; i < run.length - 1; i++) {
                out.push({ kind: 'word', value: run.slice(i, i + 2) });
            }
        }
    }
    return out;
}

function _lookupWordTokens(db, tokens) {
    // For each token, collect url_hashes via FTS5 MATCH (single word) and
    // a SQL LIKE fallback. Intersect across tokens (AND semantics).
    const sets = tokens.map(t => _tokenSet(db, t));
    if (sets.some(s => s.size === 0)) return [];
    // Intersect
    let smallest = sets[0];
    for (let i = 1; i < sets.length; i++) {
        if (sets[i].size < smallest.size) smallest = sets[i];
    }
    const results = [];
    for (const [h, s] of smallest) {
        let ok = true;
        let minScore = s;
        for (let i = 0; i < sets.length; i++) {
            if (i === sets.indexOf(smallest)) continue;
            const other = sets[i].get(h);
            if (other === undefined) { ok = false; break; }
            if (other < minScore) minScore = other;
        }
        if (ok) results.push({ url_hash: h, score: minScore, match_count: tokens.length });
    }
    results.sort((a, b) => a.score - b.score); // bm25 lower = better
    return results;
}

function _tokenSet(db, token) {
    const map = new Map();
    if (token.kind === 'word') {
        const v = token.value;
        const isCJK1 = v.length === 1 && CJK_CHAR_RE.test(v);
        // FTS5 MATCH on a single term returns rows whose 'word' column contains that term.
        try {
            const rows = db.prepare(
                'SELECT url_hash, bm25(rwi_fts) AS score FROM rwi_fts WHERE rwi_fts MATCH ? ORDER BY score'
            ).all(JSON.stringify(v));
            for (const r of rows) map.set(r.url_hash, r.score);
        } catch (_) { /* fall through to LIKE */ }
        if (map.size === 0) {
            // SQL fallback. For a 1-char CJK query we have to substring-match
            // inside the bigram column (e.g. "中" -> any word containing 中).
            if (isCJK1) {
                const eq = db.prepare(
                    'SELECT url_hash, -1.0 AS score FROM rwi_fts WHERE word LIKE ?'
                ).all('%' + v + '%');
                for (const r of eq) map.set(r.url_hash, r.score);
            } else {
                const eq = db.prepare(
                    'SELECT url_hash, -1.0 AS score FROM rwi_fts WHERE word = ? OR word LIKE ? OR word LIKE ?'
                ).all(v, v, v + '%');
                for (const r of eq) map.set(r.url_hash, r.score);
            }
        }
    } else {
        // Phrase: try FTS5 phrase match first
        try {
            const rows = db.prepare(
                'SELECT url_hash, bm25(rwi_fts) AS score FROM rwi_fts WHERE rwi_fts MATCH ? ORDER BY score'
            ).all(JSON.stringify(token.value));
            for (const r of rows) map.set(r.url_hash, r.score);
        } catch (_) { /* fall through */ }
        if (map.size === 0) {
            // Fallback: any constituent token. For CJK phrases we expand into
            // bigrams so partial-substring matching still works.
            const subTokens = _expandCJKPhrase(token.value);
            for (const sub of subTokens) {
                const w = sub.value;
                try {
                    const rows = db.prepare(
                        'SELECT url_hash, bm25(rwi_fts) AS score FROM rwi_fts WHERE rwi_fts MATCH ?'
                    ).all(JSON.stringify(w));
                    for (const r of rows) if (!map.has(r.url_hash)) map.set(r.url_hash, r.score);
                } catch (_) { /* ignore */ }
                if (map.size === 0) {
                    const eq = db.prepare(
                        'SELECT url_hash, -1.0 AS score FROM rwi_fts WHERE word = ? OR word LIKE ?'
                    ).all(w, w + '%');
                    for (const r of eq) if (!map.has(r.url_hash)) map.set(r.url_hash, r.score);
                }
            }
        }
    }
    return map;
}

/**
 * Lookup all word hashes for a given URL hash.
 */
export function wordsForUrl(urlHash) {
    const db = getDB();
    return db.prepare(`
        SELECT w.word, rwi.positions, rwi.tf
        FROM rwi
        JOIN words w ON w.word_hash = rwi.word_hash
        WHERE rwi.url_hash = ?
    `).all(urlHash);
}

export function indexStats() {
    const db = getDB();
    const words = db.prepare('SELECT COUNT(*) AS c FROM words').get().c;
    const rwi = db.prepare('SELECT COUNT(*) AS c FROM rwi').get().c;
    const citations = db.prepare('SELECT COUNT(*) AS c FROM citations').get().c;
    return { words, rwi, citations };
}

export function clearAllIndex() {
    const db = getDB();
    db.exec(`
        DELETE FROM rwi;
        DELETE FROM rwi_fts;
        DELETE FROM words;
        DELETE FROM citations;
        DELETE FROM urls WHERE indexed = 1;
        UPDATE urls SET indexed = 0;
    `);
}
