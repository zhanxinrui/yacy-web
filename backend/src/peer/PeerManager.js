// src/peer/PeerManager.js
// Peer-to-peer manager. Mirrors net.yacy.peers.Seed + peer ping + seed list handling.
//
// YaCy seed file format:
//   Each line is either:
//     z|<urlsafe-base64-of-gzip-compressed-data>
//   or
//     # comment
//
//   Decoded content is `{key=value,key=value,...}` (a YaCy "plasma" record), e.g.:
//     {Hash=SY1u0bK5Mi1a,Name=sixcooler,IP=89.12.190.166,Port=8080,...}
//
//   Some fields may carry nested compressed blobs:
//     news=b|<base64>           (the "news" blob may be raw base64 of a smaller record)
//     seedURL=...               (peer advertised URL of the seed file it serves)
//     PeerType=principal/junior/senior
//     Flags=...                 (a bitmap)
import crypto from 'crypto';
import zlib from 'zlib';
import { EventEmitter } from 'events';
import axios from 'axios';
import { getServerSwitch } from '../core/serverSwitch.js';
import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { eventLog } from '../db/database.js';

// YaCy seed file magic prefix
const SEED_PREFIX = 'z|';

export class PeerManager extends EventEmitter {
    constructor() {
        super();
        this.sb = getServerSwitch();
        this._interval = null;
        this.running = false;
        this.lastSeedFetch = 0;
        this.lastPingAll = 0;
        this._refreshing = false;
        // Initialize peer identity
        this._initIdentity();
    }

    _initIdentity() {
        let hash = this.sb.getConfig('peer.hash', '');
        let name = this.sb.getConfig('peer.name', '');
        if (!hash) {
            hash = crypto.randomBytes(20).toString('hex');
            this.sb.setConfig('peer.hash', hash);
        }
        if (!name) {
            name = 'YaCyNode-' + hash.slice(0, 6);
            this.sb.setConfig('peer.name', name);
        }
        this.identity = { hash, name, type: this.sb.getConfig('peer.type', 'publicpeer') };
    }

    start() {
        if (this.running) return;
        this.running = true;
        ConcurrentLog.config('PEERS', 'Peer manager started');
        const interval = this.sb.getInt('peer.ping.interval', 30000);
        this._interval = setInterval(() => this._tick(), interval);
    }

    stop() {
        this.running = false;
        if (this._interval) {
            clearInterval(this._interval);
            this._interval = null;
        }
    }

    async _tick() {
        if (!this.running) return;
        if (this._refreshing) return; // avoid overlapping refreshes
        try {
            // Refresh seed list every 30 minutes
            if (Date.now() - this.lastSeedFetch > 30 * 60 * 1000) {
                this.lastSeedFetch = Date.now();
                await this.refreshSeedList();
            }
            // Ping a random peer every 5 minutes
            if (Date.now() - this.lastPingAll > 5 * 60 * 1000) {
                this.lastPingAll = Date.now();
                await this.pingRandomPeer();
            }
        } catch (e) {
            ConcurrentLog.warn('PEERS', `Tick error: ${e.message}`);
        }
    }

    /**
     * Collect every seed.list.N configured URL plus the legacy `seed.list` key.
     * Returns a deduplicated array of URLs that have a non-empty value.
     */
    _collectSeedUrls() {
        const urls = new Set();
        const entries = this.sb.config.entries();
        for (const [k, v] of entries) {
            if (!v) continue;
            const m = k.match(/^seed\.list(?:\.(\d+))?$/);
            if (m) urls.add(v.trim());
        }
        return Array.from(urls);
    }

    /**
     * Decode one line of a YaCy seed file.
     * Returns a flat peer record or null when the line is not parseable.
     */
    _decodeSeedLine(line) {
        if (!line || !line.startsWith(SEED_PREFIX)) return null;
        const payload = line.slice(SEED_PREFIX.length).trim();
        if (!payload) return null;
        let raw;
        try {
            // YaCy uses URL-safe base64 with custom padding (often no padding chars)
            const padLen = (4 - (payload.length % 4)) % 4;
            const padded = payload + '='.repeat(padLen);
            raw = Buffer.from(padded, 'base64');
            // Convert URL-safe base64 back to standard alphabet
            for (let i = 0; i < raw.length; i++) {
                const ch = raw[i];
                if (ch === 0x2d) raw[i] = 0x2b;       // '-' -> '+'
                else if (ch === 0x5f) raw[i] = 0x2f;  // '_' -> '/'
            }
        } catch (_) {
            return null;
        }
        if (raw.length < 2 || raw[0] !== 0x1f || raw[1] !== 0x8b) {
            // Not gzip - probably a JSON-encoded entry (some peers serve JSON)
            try {
                const text = raw.toString('utf8');
                if (text.startsWith('{')) {
                    return this._parseKeyValueLine(text);
                }
            } catch (_) { /* ignore */ }
            return null;
        }
        let text;
        try {
            text = zlib.gunzipSync(raw).toString('utf8');
        } catch (_) {
            return null;
        }
        return this._parseKeyValueLine(text);
    }

    /**
     * Parse a `{key=value,key=value,...}` YaCy plasma record.
     * Handles nested `b|<base64>` blobs by skipping them (they contain metadata
     * that we don't currently need).
     */
    _parseKeyValueLine(line) {
        if (!line) return null;
        const trimmed = line.trim();
        if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
        const inner = trimmed.slice(1, -1);
        const record = {};
        // Walk through tokens while respecting b|<base64> blob boundaries.
        let i = 0;
        while (i < inner.length) {
            // skip whitespace and commas between entries
            while (i < inner.length && (inner[i] === ',' || /\s/.test(inner[i]))) i++;
            if (i >= inner.length) break;
            // read key
            const eq = inner.indexOf('=', i);
            if (eq < 0) break;
            const key = inner.slice(i, eq).trim();
            i = eq + 1;
            // read value: either a `b|<base64>` blob or a value terminated by `,`/whitespace/`}`
            let value = '';
            if (inner[i] === 'b' && inner[i + 1] === '|') {
                // skip blob entirely
                i += 2;
                while (i < inner.length) {
                    const ch = inner[i];
                    if (ch === ',' || ch === ' ' || ch === '\t') {
                        // check if this comma actually closes the blob (i.e. next non-space is key=)
                        let j = i;
                        while (j < inner.length && (inner[j] === ' ' || inner[j] === '\t' || inner[j] === ',')) j++;
                        if (j >= inner.length || inner[j] === '}') break;
                        if (inner[j] !== '=' && /[A-Za-z_]/.test(inner[j])) break;
                        // Otherwise keep reading as part of the blob
                    }
                    i++;
                }
            } else {
                while (i < inner.length) {
                    const ch = inner[i];
                    if (ch === ',' || ch === '}') break;
                    value += ch;
                    i++;
                }
                value = value.trim();
            }
            record[key] = value;
        }
        return record;
    }

    /**
     * Fetch one seed-list URL and return the parsed peer records.
     */
    async _fetchOneSeedList(url) {
        let resp;
        try {
            resp = await axios.get(url, {
                timeout: 15000,
                responseType: 'text',
                transformResponse: x => x,
                // Accept self-signed/expired certs in the YaCy wild-west
                httpsAgent: new (await import('https')).Agent({ rejectUnauthorized: false }),
                validateStatus: () => true
            });
        } catch (e) {
            return { url, ok: false, error: e.message, count: 0, peers: [] };
        }
        if (resp.status !== 200) {
            return { url, ok: false, error: `HTTP ${resp.status}`, count: 0, peers: [] };
        }
        const text = typeof resp.data === 'string' ? resp.data : String(resp.data || '');
        const peers = [];
        for (const raw of text.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const peer = this._decodeSeedLine(line);
            if (peer && (peer.Hash || peer.IP || peer.Name)) {
                peers.push(peer);
            }
        }
        return { url, ok: true, count: peers.length, peers };
    }

    /**
     * Refresh seed lists from all configured seed.list.N URLs.
     */
    async refreshSeedList() {
        const urls = this._collectSeedUrls();
        if (urls.length === 0) {
            ConcurrentLog.warn('PEERS', 'No seed.list configured; skipping refresh');
            return 0;
        }
        this._refreshing = true;
        let total = 0;
        try {
            const results = await Promise.all(urls.map(u => this._fetchOneSeedList(u)));
            for (const r of results) {
                if (r.ok) {
                    const stored = this.upsertSeeds(r.peers);
                    ConcurrentLog.info('PEERS', `Seed ${r.url} → ${r.count} peers (${stored} stored/updated)`);
                    total += stored;
                } else {
                    ConcurrentLog.warn('PEERS', `Seed ${r.url} failed: ${r.error}`);
                }
            }
            if (total > 0) {
                eventLog('peer.refresh', `Refreshed ${urls.length} seed lists: ${total} peers total`);
            }
            return total;
        } finally {
            this._refreshing = false;
        }
    }

    /**
     * Insert or update peer rows from YaCy plasma records.
     */
    upsertSeeds(seeds) {
        if (!Array.isArray(seeds) || seeds.length === 0) return 0;
        const db = getDB();
        let count = 0;
        const stmt = db.prepare(`
            INSERT INTO peers(peer_hash, peer_name, peer_type, address, port, last_seen, peer_json, flags)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(peer_hash) DO UPDATE SET
                peer_name = COALESCE(NULLIF(excluded.peer_name, ''), peers.peer_name),
                peer_type = COALESCE(NULLIF(excluded.peer_type, ''), peers.peer_type),
                address   = COALESCE(NULLIF(excluded.address, ''),   peers.address),
                port      = CASE WHEN excluded.port > 0 THEN excluded.port ELSE peers.port END,
                last_seen = excluded.last_seen,
                peer_json = excluded.peer_json
        `);
        const tx = db.transaction((rows) => {
            for (const r of rows) {
                const hash = r.Hash || r.hash;
                if (!hash) continue;
                const name = r.Name || r.name || 'unknown';
                const type = (r.PeerType || r.type || r.peer_type || 'publicpeer').toLowerCase();
                const address = r.IP || r.ip || r.address || r.host || '';
                const port = parseInt(r.Port || r.port || r.peersport || 8090, 10) || 8090;
                const flags = parseInt(r.Flags || '0', 10) || 0;
                stmt.run(
                    hash,
                    name,
                    type,
                    address,
                    port,
                    Date.now(),
                    JSON.stringify(r),
                    flags
                );
                count++;
            }
        });
        tx(seeds);
        return count;
    }

    /**
     * Backwards-compatible alias used elsewhere in the codebase.
     */
    upsertPeers(peers) {
        // Map plain {hash,name,type,address,port,...} entries into the plasma shape
        const mapped = (peers || []).map(p => ({
            Hash: p.hash || p.peer_hash,
            Name: p.name || p.peer_name,
            PeerType: p.type || p.peer_type,
            IP: p.address || p.host || p.ip,
            Port: String(p.port || p.peersport || 8090),
            Flags: '0'
        }));
        return this.upsertSeeds(mapped);
    }

    /**
     * Ping a single peer.
     */
    async pingPeer(peer) {
        if (!peer || !peer.address) return false;
        const url = `http://${peer.address}:${peer.port || 8090}/api/status`;
        try {
            const resp = await axios.get(url, { timeout: 5000, validateStatus: () => true });
            const db = getDB();
            if (resp.status === 200) {
                db.prepare('UPDATE peers SET last_ping = ? WHERE id = ?').run(Date.now(), peer.id);
                return true;
            }
        } catch (_) { /* unreachable */ }
        return false;
    }

    async pingRandomPeer() {
        const db = getDB();
        const peer = db.prepare('SELECT * FROM peers WHERE address IS NOT NULL AND address != "" ORDER BY RANDOM() LIMIT 1').get();
        if (!peer) return null;
        const success = await this.pingPeer(peer);
        return { peer: peer.peer_hash, success };
    }

    /**
     * List all known peers.
     */
    listPeers({ limit = 100, offset = 0 } = {}) {
        const db = getDB();
        return db.prepare('SELECT * FROM peers ORDER BY last_seen DESC LIMIT ? OFFSET ?').all(limit, offset);
    }

    peerStats() {
        const db = getDB();
        const total = db.prepare('SELECT COUNT(*) AS c FROM peers').get().c;
        const active = db.prepare('SELECT COUNT(*) AS c FROM peers WHERE last_seen > ?').get(Date.now() - 30 * 60 * 1000).c;
        const recently = db.prepare('SELECT COUNT(*) AS c FROM peers WHERE last_seen > ?').get(Date.now() - 24 * 3600 * 1000).c;
        return { total, active, recentlySeen: recently };
    }

    deletePeer(id) {
        const db = getDB();
        db.prepare('DELETE FROM peers WHERE id = ?').run(id);
    }

    /**
     * Returns our peer profile as a JSON object.
     */
    myProfile(port) {
        return {
            hash: this.identity.hash,
            name: this.identity.name,
            type: this.identity.type,
            port: port || this.sb.getInt('port', 8090),
            address: this.sb.getConfig('app.staticIP', '') || '0.0.0.0',
            version: this.sb.getConfig('app.version', '2.0.0'),
            release: this.sb.getConfig('app.release', 'node-2.0.0')
        };
    }

    /**
     * Receive a remote peer profile and store it.
     */
    receivePeerProfile(profile) {
        if (!profile || !profile.hash) return false;
        this.upsertPeers([profile]);
        return true;
    }
}

let _instance = null;
export function getPeerManager() {
    if (!_instance) _instance = new PeerManager();
    return _instance;
}
