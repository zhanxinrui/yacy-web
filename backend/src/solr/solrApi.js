// src/solr/solrApi.js
// Solr-compatible API. Mirrors net.yacy.cora.federate.solr.SolrConnector + SolrServlet
// Implements /solr/select endpoint with parsable query syntax.
import { getDB } from '../db/database.js';
import { lookupWord } from '../db/wordIndex.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { makeSnippet } from '../utils/HTMLToolkit.js';
import { tokenize } from '../document/Tokenizer.js';

export class SolrAPI {
    constructor() {
        this.sb = getServerSwitch();
    }

    /**
     * Handle a Solr-style select request.
     * Accepts query like ?q=keyword&fq=field:value&rows=10&start=0&defType=edismax
     */
    select(params) {
        const q = (params.q || '').trim();
        const rows = parseInt(params.rows || '10', 10);
        const start = parseInt(params.start || '0', 10);
        const fq = Array.isArray(params.fq) ? params.fq : (params.fq ? [params.fq] : []);
        const fl = (params.fl || '').split(',').map(s => s.trim()).filter(Boolean);
        const sort = (params.sort || 'score desc').split(/[ ,]+/);
        const defType = params.defType || 'lucene';

        const result = {
            responseHeader: {
                status: 0,
                QTime: 0,
                params: { q, rows, start, fq, fl, sort, defType }
            },
            response: { numFound: 0, start, docs: [] }
        };

        const t0 = Date.now();
        if (!q) {
            result.responseHeader.QTime = Date.now() - t0;
            return result;
        }
        // Convert q into FTS query
        const ftsQuery = this._convertQuery(q, defType);
        const matches = lookupWord(ftsQuery);
        if (matches.length === 0) {
            result.responseHeader.QTime = Date.now() - t0;
            return result;
        }
        const hashes = matches.map(m => m.url_hash);
        const placeholders = hashes.map(() => '?').join(',');
        let sql = `
            SELECT c.url_hash AS id, c.url, c.title, c.snippet, c.description,
                c.host, c.keywords, c.authors AS author, c.language, c.doctype,
                c.content_length, c.crawldepth, c.fresh_date,
                u.last_modified, u.inbound_links, u.outbound_links
            FROM citations c
            LEFT JOIN urls u ON u.url_hash = c.url_hash
            WHERE c.url_hash IN (${placeholders})
        `;
        const sqlParams = [...hashes];
        // Apply filter queries (fq=field:value)
        for (const f of fq) {
            const [field, ...rest] = f.split(':');
            const val = rest.join(':');
            if (field === 'host') { sql += ' AND c.host = ?'; sqlParams.push(val); }
            else if (field === 'language') { sql += ' AND c.language = ?'; sqlParams.push(val); }
            else if (field === 'doctype') { sql += ' AND c.doctype = ?'; sqlParams.push(val); }
            else if (field === 'content_type') { sql += ' AND u.content_type LIKE ?'; sqlParams.push('%' + val + '%'); }
        }
        // Apply field list
        const rows2 = dbQuery(sql, sqlParams);
        // Score & sort
        const scored = rows2.map(r => ({ ...r, score: this._score(q, r) }));
        scored.sort((a, b) => {
            const field = sort[0] || 'score';
            const dir = (sort[1] || 'desc').toLowerCase();
            const av = a[field === 'score' ? 'score' : field] || 0;
            const bv = b[field === 'score' ? 'score' : field] || 0;
            return dir === 'asc' ? av - bv : bv - av;
        });
        result.response.numFound = scored.length;
        result.response.docs = scored.slice(start, start + rows).map(d => {
            const doc = {
                id: d.id,
                url: d.url,
                title: d.title,
                description: d.description,
                host: d.host,
                keywords: d.keywords,
                author: d.author,
                language: d.language,
                doctype: d.doctype,
                content_length: d.content_length,
                crawldepth: d.crawldepth,
                fresh_date: d.fresh_date ? new Date(d.fresh_date).toISOString() : null,
                last_modified: d.last_modified ? new Date(d.last_modified).toISOString() : null,
                score: d.score
            };
            if (fl.length > 0) {
                const filtered = {};
                for (const f of fl) if (f in doc) filtered[f] = doc[f];
                return filtered;
            }
            return doc;
        });
        result.responseHeader.QTime = Date.now() - t0;
        return result;
    }

    _convertQuery(q, defType) {
        // Simple conversion: strip operators, keep phrases and words
        // For edismax: support field:value, AND, OR, +/-
        let cleaned = q.replace(/[+\-]/g, ' ');
        // Remove "AND", "OR" as keyword
        cleaned = cleaned.replace(/\b(AND|OR|NOT)\b/g, ' ');
        return cleaned.trim();
    }

    _score(query, doc) {
        const q = tokenize(query, { removeStopWords: false });
        const text = [doc.title || '', doc.description || '', doc.keywords || ''].join(' ').toLowerCase();
        let score = 0;
        for (const t of q) {
            const occ = (text.match(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
            score += Math.min(occ, 5);
            if (doc.title && doc.title.toLowerCase().includes(t)) score += 3;
        }
        return score;
    }

    /**
     * Suggestion endpoint: /solr/suggest
     */
    suggest(prefix) {
        if (!prefix) return { suggestions: [] };
        const db = getDB();
        const rows = db.prepare('SELECT word FROM words WHERE word LIKE ? ORDER BY freq DESC LIMIT 10').all(prefix + '%');
        return { suggestions: rows.map(r => ({ term: r.word })) };
    }

    /**
     * Schema endpoint: /solr/schema
     */
    schema() {
        return {
            schema: {
                fieldTypes: [
                    { name: 'string', class: 'solr.StrField' },
                    { name: 'text_general', class: 'solr.TextField', analyzer: 'standard' },
                    { name: 'int', class: 'solr.IntPointField' },
                    { name: 'long', class: 'solr.LongPointField' },
                    { name: 'date', class: 'solr.DatePointField' }
                ],
                fields: [
                    { name: 'id', type: 'string', indexed: true, stored: true },
                    { name: 'url', type: 'string', indexed: false, stored: true },
                    { name: 'title', type: 'text_general', indexed: true, stored: true },
                    { name: 'description', type: 'text_general', indexed: true, stored: true },
                    { name: 'host', type: 'string', indexed: true, stored: true },
                    { name: 'keywords', type: 'text_general', indexed: true, stored: true },
                    { name: 'author', type: 'string', indexed: true, stored: true },
                    { name: 'language', type: 'string', indexed: true, stored: true },
                    { name: 'doctype', type: 'string', indexed: true, stored: true },
                    { name: 'content_length', type: 'int', indexed: true, stored: true },
                    { name: 'fresh_date', type: 'date', indexed: true, stored: true }
                ]
            }
        };
    }
}

function dbQuery(sql, params) {
    const db = getDB();
    return db.prepare(sql).all(...params);
}

let _instance = null;
export function getSolrAPI() {
    if (!_instance) _instance = new SolrAPI();
    return _instance;
}
