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
    ConcurrentLog.config('DB', `Opened database at ${dbPath}`);
    return _db;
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
    error TEXT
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
    updated_at INTEGER NOT NULL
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

CREATE TABLE IF NOT EXISTS index_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    segment_name TEXT UNIQUE NOT NULL,
    container_type TEXT,
    last_used INTEGER,
    doc_count INTEGER DEFAULT 0,
    size_bytes INTEGER DEFAULT 0
);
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
