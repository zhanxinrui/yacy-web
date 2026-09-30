// src/db/database.js
// SQLite-based storage layer. Mirrors YaCy's plasmaHTCache + plasmaSearchIndex but
// uses FTS5 for full text search instead of YaCy's custom RWI.
//
// Schema designed to support all the data that YaCy manages:
//   - urls: URL database (with hash, metadata, fetch status)
//   - words: term dictionary (with hash)
//   - rwi: reverse word index (url_hash, word_hash, positions)
//   - citations: parsed document metadata (title, snippet, etc.)
//   - news: messages/news items
//   - bookmarks
//   - messages (peer-to-peer messages)
//   - peers: known peers
//   - blacklists: URL/host blacklist
//   - robots: robots.txt cache
//   - configs: any configuration key/value
//   - crawls: active and past crawl jobs
//   - accounts: user accounts
//   - sessions
//   - index_segments
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { getServerSwitch } from '../core/serverSwitch.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';

let _db = null;

export function getDB() {
    if (_db) return _db;
    const sb = getServerSwitch();
    const dbPath = path.join(sb.indexDir, 'yacy-index.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    _db = new Database(dbPath);
    _db.pragma('journal_mode = WAL');
    _db.pragma('synchronous = NORMAL');
    _db.pragma('temp_store = MEMORY');
    _db.pragma('cache_size = -64000'); // 64MB cache
    _db.pragma('foreign_keys = ON');
    _db.exec(SCHEMA);
    _migrate(_db);
    ConcurrentLog.config('DB', `Opened database at ${dbPath}`);
    return _db;
}

/**
 * Lightweight in-place migrations that ALTER tables to add columns which
 * may have been added to SCHEMA after the database file was first
 * created. Safe to run repeatedly: each step checks for column existence
 * via PRAGMA before issuing the ALTER TABLE.
 */
function _migrate(db) {
    const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!columns('peers').includes('fail_count')) {
        try {
            db.exec('ALTER TABLE peers ADD COLUMN fail_count INTEGER DEFAULT 0');
        } catch (e) { /* ignore */ }
    }
    if (!columns('crawls').includes('allow_private_hosts')) {
        try {
            // LAN auto-discovery needs to crawl RFC1918 hosts; this
            // column flips the SSRF guard off for a single crawl.
            db.exec('ALTER TABLE crawls ADD COLUMN allow_private_hosts INTEGER DEFAULT 0');
        } catch (e) { /* ignore */ }
    }
    if (!columns('crawls').includes('last_activity_at')) {
        // Heartbeat timestamp — bumped by the worker every time it
        // finishes a fetch (success or failure). Watchdog compares
        // this to now() to decide whether a "running" crawl is
        // actually making progress or has silently stalled.
        try {
            db.exec('ALTER TABLE crawls ADD COLUMN last_activity_at INTEGER');
        } catch (e) { /* ignore */ }
    }
    if (!columns('crawls').includes('current_url')) {
        // URL currently being fetched by the worker. Surfaced in the
        // UI so the user can tell "stuck on this slow host" vs
        // "stuck on a hard error".
        try {
            db.exec('ALTER TABLE crawls ADD COLUMN current_url TEXT');
        } catch (e) { /* ignore */ }
    }
    if (!columns('crawls').includes('max_attempts')) {
        // Per-crawl override of how many times a single URL should be
        // retried before being marked failed. Defaults to 3 in
        // CrawlSwitchboard.createCrawl.
        try {
            db.exec('ALTER TABLE crawls ADD COLUMN max_attempts INTEGER DEFAULT 3');
        } catch (e) { /* ignore */ }
    }
    if (!columns('crawl_queue').includes('started_at')) {
        // When the worker set status='fetching'. Watchdog uses this to
        // tell "actually in-flight" apart from "stuck since the last
        // crash" (which leaves status='fetching' forever).
        try {
            db.exec('ALTER TABLE crawl_queue ADD COLUMN started_at INTEGER');
        } catch (e) { /* ignore */ }
    }
    if (!columns('frontier').includes('last_modified_header')) {
        // HTTP cache validators. The raw Last-Modified / ETag strings
        // from the last successful fetch are stored verbatim (not
        // Date.parse()d — we must replay the exact value) and sent back
        // on the next recrawl as If-Modified-Since / If-None-Match.
        // An unchanged page then costs a 304 (headers only) instead of
        // a full body download plus a re-parse.
        try {
            db.exec('ALTER TABLE frontier ADD COLUMN last_modified_header TEXT');
        } catch (e) { /* ignore */ }
    }
    if (!columns('frontier').includes('etag')) {
        try {
            db.exec('ALTER TABLE frontier ADD COLUMN etag TEXT');
        } catch (e) { /* ignore */ }
    }
    if (!columns('frontier').includes('not_modified_count')) {
        // How many recrawls of this URL ended in a 304. Surfaced in
        // /api/crawl/stats so the conditional-GET hit rate is
        // measurable rather than assumed.
        try {
            db.exec('ALTER TABLE frontier ADD COLUMN not_modified_count INTEGER DEFAULT 0');
        } catch (e) { /* ignore */ }
    }
}

// Search-query popularity log. Each row records one user search: the
// normalised (lowercased, trimmed) query string, how many times we've
// seen it, and when we last saw it. Used by /api/search/trending to
// surface "what other people are searching for right now".
export function recordSearchQuery(query) {
    if (!query) return;
    const q = String(query).toLowerCase().trim();
    if (q.length < 2 || q.length > 200) return;
    const db = getDB();
    // Upsert: increment count if the query exists.
    const existing = db.prepare('SELECT id, count FROM search_queries WHERE query = ?').get(q);
    const now = Date.now();
    if (existing) {
        db.prepare('UPDATE search_queries SET count = count + 1, last_at = ? WHERE id = ?')
            .run(now, existing.id);
    } else {
        db.prepare('INSERT INTO search_queries (query, count, first_at, last_at) VALUES (?, 1, ?, ?)')
            .run(q, now, now);
    }
    // Opportunistic prune: cap at 5000 rows so this stays cheap on
    // long-running instances. We drop the oldest by `last_at` until
    // we're under the cap.
    const total = db.prepare('SELECT COUNT(*) AS n FROM search_queries').get().n;
    if (total > 5000) {
        const toDrop = total - 5000;
        db.prepare(`DELETE FROM search_queries WHERE id IN (
            SELECT id FROM search_queries ORDER BY last_at ASC LIMIT ?
        )`).run(toDrop);
    }
}

export function topSearchQueries({ limit = 10, windowMs = 24 * 3600 * 1000 } = {}) {
    const db = getDB();
    const since = Date.now() - windowMs;
    return db.prepare(`
        SELECT query, count, last_at
        FROM search_queries
        WHERE last_at > ?
        ORDER BY count DESC, last_at DESC
        LIMIT ?
    `).all(since, Math.max(1, Math.min(20, limit)));
}

export function closeDB() {
    if (_db) {
        try { _db.close(); } catch (_) { /* ignore */ }
        _db = null;
    }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS urls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url_hash TEXT UNIQUE NOT NULL,
    url TEXT NOT NULL,
    normalized_url TEXT,
    host TEXT,
    protocol TEXT,
    port INTEGER,
    title TEXT,
    description TEXT,
    author TEXT,
    keywords TEXT,
    content_type TEXT,
    content_length INTEGER DEFAULT 0,
    language TEXT,
    charset TEXT,
    http_status INTEGER DEFAULT 200,
    doctype TEXT,
    last_crawled INTEGER,
    last_modified INTEGER,
    first_seen INTEGER NOT NULL,
    crawled_count INTEGER DEFAULT 0,
    failed_count INTEGER DEFAULT 0,
    failure_reason TEXT,
    referrer TEXT,
    score REAL DEFAULT 0,
    inbound_links INTEGER DEFAULT 0,
    outbound_links INTEGER DEFAULT 0,
    flags INTEGER DEFAULT 0,
    indexed INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_urls_url ON urls(url);
CREATE INDEX IF NOT EXISTS idx_urls_host ON urls(host);
CREATE INDEX IF NOT EXISTS idx_urls_last_crawled ON urls(last_crawled);
CREATE INDEX IF NOT EXISTS idx_urls_indexed ON urls(indexed);

CREATE TABLE IF NOT EXISTS words (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    word_hash TEXT UNIQUE NOT NULL,
    word TEXT NOT NULL,
    freq INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_words_word ON words(word);

CREATE TABLE IF NOT EXISTS rwi (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url_hash TEXT NOT NULL,
    word_hash TEXT NOT NULL,
    positions TEXT,
    tf REAL DEFAULT 1.0,
    UNIQUE(url_hash, word_hash)
);
CREATE INDEX IF NOT EXISTS idx_rwi_url ON rwi(url_hash);
CREATE INDEX IF NOT EXISTS idx_rwi_word ON rwi(word_hash);

CREATE VIRTUAL TABLE IF NOT EXISTS rwi_fts USING fts5(
    word, url_hash, positions, tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS citations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url_hash TEXT UNIQUE NOT NULL,
    title TEXT,
    snippet TEXT,
    authors TEXT,
    keywords TEXT,
    description TEXT,
    url TEXT,
    host TEXT,
    language TEXT,
    doctype TEXT,
    content_length INTEGER,
    crawldepth INTEGER DEFAULT 0,
    last_modified INTEGER,
    fresh_date INTEGER,
    icon_url TEXT,
    image_url TEXT,
    lat REAL,
    lon REAL,
    event_id TEXT,
    source_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_citations_url ON citations(url_hash);

CREATE TABLE IF NOT EXISTS crawls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    base_url TEXT NOT NULL,
    depth INTEGER DEFAULT 1,
    filter TEXT,
    must_match TEXT,
    must_not_match TEXT,
    max_pages INTEGER DEFAULT 1000,
    max_pages_per_host INTEGER DEFAULT 100,
    max_file_size INTEGER DEFAULT 32,
    crawler_timeout INTEGER DEFAULT 30000,
    crawl_order TEXT DEFAULT 'depth_first',
    crawl_type TEXT DEFAULT 'url',
    request_depth INTEGER DEFAULT 1,
    crawling_while_indexing INTEGER DEFAULT 1,
    remote_indexing INTEGER DEFAULT 0,
    store_http_header INTEGER DEFAULT 0,
    pause INTEGER DEFAULT 0,
    deletion INTEGER DEFAULT 0,
    delete_max_age INTEGER,
    delete_referrer_threshold REAL,
    status TEXT DEFAULT 'queued',
    pages_crawled INTEGER DEFAULT 0,
    pages_queued INTEGER DEFAULT 0,
    pages_failed INTEGER DEFAULT 0,
    bytes_received INTEGER DEFAULT 0,
    started_at INTEGER,
    finished_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    profile_hash TEXT,
    raw_profile TEXT,
    initiator TEXT DEFAULT 'admin',
    error TEXT,
    allow_private_hosts INTEGER DEFAULT 0,
    last_activity_at INTEGER,
    current_url TEXT,
    max_attempts INTEGER DEFAULT 3
);
CREATE INDEX IF NOT EXISTS idx_crawls_status ON crawls(status);

CREATE TABLE IF NOT EXISTS crawl_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    crawl_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    url_hash TEXT NOT NULL,
    depth INTEGER DEFAULT 0,
    referrer TEXT,
    status TEXT DEFAULT 'pending',
    attempts INTEGER DEFAULT 0,
    last_error TEXT,
    next_fetch_at INTEGER,
    discovered_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_queue_crawl ON crawl_queue(crawl_id);
CREATE INDEX IF NOT EXISTS idx_queue_status ON crawl_queue(status);
CREATE INDEX IF NOT EXISTS idx_queue_url_hash ON crawl_queue(url_hash);

CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    password_md5 TEXT,
    role TEXT DEFAULT 'user',
    enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_login INTEGER,
    last_ip TEXT,
    user_rights TEXT,
    properties TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT UNIQUE NOT NULL,
    username TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
);

CREATE TABLE IF NOT EXISTS peers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    peer_hash TEXT UNIQUE NOT NULL,
    peer_name TEXT,
    peer_type TEXT,
    address TEXT,
    port INTEGER,
    public_ip TEXT,
    last_seen INTEGER,
    last_ping INTEGER,
    fail_count INTEGER DEFAULT 0,
    peer_json TEXT,
    flags INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_peers_last_seen ON peers(last_seen);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT UNIQUE NOT NULL,
    from_peer TEXT,
    to_peer TEXT,
    subject TEXT,
    content TEXT,
    created_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    status TEXT DEFAULT 'unread',
    thread_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status);
CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at);

CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    url_hash TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT,
    tags TEXT,
    description TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(username, url_hash)
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(username);

CREATE TABLE IF NOT EXISTS blacklists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    url_pattern TEXT NOT NULL,
    url_hash TEXT,
    description TEXT,
    activated INTEGER DEFAULT 1,
    source TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(category, url_pattern)
);
CREATE INDEX IF NOT EXISTS idx_blacklist_url ON blacklists(url_pattern);

CREATE TABLE IF NOT EXISTS robots_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host TEXT UNIQUE NOT NULL,
    robots_content TEXT,
    fetched_at INTEGER,
    status TEXT
);

CREATE TABLE IF NOT EXISTS ip_blocklist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip_pattern TEXT UNIQUE NOT NULL,
    description TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    api_key TEXT UNIQUE NOT NULL,
    name TEXT,
    username TEXT,
    scopes TEXT,
    enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_used INTEGER,
    expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS counters (
    name TEXT PRIMARY KEY,
    value INTEGER DEFAULT 0,
    updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS event_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    message TEXT,
    payload TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_type ON event_log(type, created_at);

CREATE TABLE IF NOT EXISTS surrogate_seeds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seed_hash TEXT UNIQUE NOT NULL,
    peer_name TEXT,
    address TEXT,
    port INTEGER,
    last_seen INTEGER,
    raw TEXT
);

-- Popular search queries, used to power the "Trending" suggestions.
-- Capped at 5000 rows (see recordSearchQuery); oldest pruned first.
CREATE TABLE IF NOT EXISTS search_queries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query TEXT UNIQUE NOT NULL,
    count INTEGER DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_queries_last_at ON search_queries(last_at);
CREATE INDEX IF NOT EXISTS idx_search_queries_count ON search_queries(count);

CREATE TABLE IF NOT EXISTS index_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    segment_name TEXT UNIQUE NOT NULL,
    container_type TEXT,
    last_used INTEGER,
    doc_count INTEGER DEFAULT 0,
    size_bytes INTEGER DEFAULT 0
);

-- ============================================================
-- Frontier: global URL scheduling queue (Mercator / Googlebot style)
-- ============================================================
-- Replaces the per-crawl crawl_queue semantics with a single global
-- queue. Every discovery source (LAN scan, sitemap, link harvest,
-- JS extraction, manual submit) feeds into this table; the
-- FrontierWorker pool pulls from it ordered by priority + politeness.
CREATE TABLE IF NOT EXISTS frontier (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    url_hash TEXT NOT NULL,
    host TEXT NOT NULL,
    scheme TEXT,
    port INTEGER,
    depth INTEGER DEFAULT 0,
    priority REAL DEFAULT 0,
    state TEXT DEFAULT 'pending',           -- pending | fetching | done | failed | skipped
    discovered_via TEXT,                    -- lan-scan | sitemap | link | feed | js-link | dir-bust | vhost | recrawl | manual | api
    referrer TEXT,
    discovered_at INTEGER NOT NULL,
    next_fetch_at INTEGER,                  -- NULL = immediately eligible
    last_fetched_at INTEGER,
    fetch_count INTEGER DEFAULT 0,
    fail_count INTEGER DEFAULT 0,
    last_error TEXT,
    last_status INTEGER,
    content_hash TEXT,                      -- sha1 of body, for change detection
    change_rate REAL DEFAULT 0,             -- EMA 0..1: 0=never changes, 1=changes every fetch
    last_modified_header TEXT,              -- raw HTTP Last-Modified, replayed as If-Modified-Since
    etag TEXT,                              -- raw HTTP ETag, replayed as If-None-Match
    not_modified_count INTEGER DEFAULT 0,   -- 304 short-circuits served (bandwidth saved)
    updated_at INTEGER NOT NULL,
    UNIQUE(url_hash)
);
CREATE INDEX IF NOT EXISTS idx_frontier_host_state ON frontier(host, state, next_fetch_at);
CREATE INDEX IF NOT EXISTS idx_frontier_next_fetch ON frontier(state, next_fetch_at, priority DESC);
CREATE INDEX IF NOT EXISTS idx_frontier_url_hash ON frontier(url_hash);
CREATE INDEX IF NOT EXISTS idx_frontier_discovered_via ON frontier(discovered_via);
CREATE INDEX IF NOT EXISTS idx_frontier_state ON frontier(state, priority DESC);

-- ============================================================
-- Recrawl schedules: operator-declared recurring freshness jobs
-- ============================================================
-- One row = one "go refresh these URLs again" job on a cron clock.
-- This sits one level ABOVE the adaptive recrawl logic in
-- Frontier.js: that layer decides when a page that has *stopped
-- changing* is worth rechecking, while these rows let an operator
-- say "recheck this site every night regardless of how stable it
-- looks". Both feed the same frontier table, so a scheduled run
-- and a scheduler-driven recrawl of the same URL collapse into one
-- row -- url_hash is UNIQUE, so overlapping schedules never
-- double-count a URL.
CREATE TABLE IF NOT EXISTS recrawl_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,                          -- standard 5-field cron: min hour dom month dow
    scope_type TEXT NOT NULL DEFAULT 'all-stale',     -- all-stale | host | crawl
    scope_value TEXT,                                 -- host string / crawl id; NULL for all-stale
    recrawl_mode TEXT NOT NULL DEFAULT 'stale',       -- stale = only what is due, all = every row
    priority_boost REAL NOT NULL DEFAULT 20,          -- added on top of each row's own priority
    max_rows INTEGER NOT NULL DEFAULT 2000,           -- 0 = uncapped; bounds the damage one run can do
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER,                              -- precomputed so the tick is one indexed lookup
    last_run_at INTEGER,
    last_run_count INTEGER NOT NULL DEFAULT 0,
    last_run_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(name)
);
CREATE INDEX IF NOT EXISTS idx_recrawl_schedules_due ON recrawl_schedules(enabled, next_run_at);

-- ============================================================
-- LAN segments: auto-discovered network ranges to scan periodically
-- ============================================================
CREATE TABLE IF NOT EXISTS lan_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prefix TEXT NOT NULL,                   -- "192.168.1" / "10.0" / "172.16.5"
    cidr INTEGER NOT NULL,                  -- 8..32
    source TEXT,                            -- interface | gateway | arp | route | manual | neighbor
    enabled INTEGER DEFAULT 1,
    last_scanned_at INTEGER,
    scan_interval_ms INTEGER DEFAULT 3600000,
    host_count INTEGER DEFAULT 0,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(prefix, cidr)
);
CREATE INDEX IF NOT EXISTS idx_lan_segments_next_scan ON lan_segments(enabled, last_scanned_at);

-- ============================================================
-- LAN hosts: every live HTTP/HTTPS service we've ever seen
-- ============================================================
CREATE TABLE IF NOT EXISTS lan_hosts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    scheme TEXT,
    title TEXT,
    server TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    last_status INTEGER,
    latency_ms INTEGER,
    UNIQUE(ip, port)
);
CREATE INDEX IF NOT EXISTS idx_lan_hosts_last_seen ON lan_hosts(last_seen);
`;

// ---- Common counter helpers ----
export function incrementCounter(name, delta = 1) {
    const db = getDB();
    const now = Date.now();
    db.prepare(`
        INSERT INTO counters(name, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET value = value + ?, updated_at = ?
    `).run(name, delta, now, delta, now);
}

export function getCounter(name, defaultValue = 0) {
    const db = getDB();
    const row = db.prepare('SELECT value FROM counters WHERE name = ?').get(name);
    return row ? row.value : defaultValue;
}

export function setCounter(name, value) {
    const db = getDB();
    db.prepare(`
        INSERT INTO counters(name, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET value = ?, updated_at = ?
    `).run(name, value, Date.now(), value, Date.now());
}

export function listCounters() {
    const db = getDB();
    return db.prepare('SELECT name, value FROM counters ORDER BY name').all();
}

export function eventLog(type, message, payload = null) {
    const db = getDB();
    db.prepare('INSERT INTO event_log(type, message, payload, created_at) VALUES (?, ?, ?, ?)')
        .run(type, message, payload ? JSON.stringify(payload) : null, Date.now());
}

export function getEventLog(limit = 100, type = null) {
    const db = getDB();
    if (type) {
        return db.prepare('SELECT * FROM event_log WHERE type = ? ORDER BY created_at DESC LIMIT ?').all(type, limit);
    }
    return db.prepare('SELECT * FROM event_log ORDER BY created_at DESC LIMIT ?').all(limit);
}
