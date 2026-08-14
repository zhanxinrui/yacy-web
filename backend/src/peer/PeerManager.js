// src/peer/PeerManager.js
// Peer-to-peer manager. Mirrors net.yacy.peers.Seed + peer ping + seed list handling.
import crypto from 'crypto';
import { EventEmitter } from 'events';
import axios from 'axios';
import { getServerSwitch } from '../core/serverSwitch.js';
import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { eventLog } from '../db/database.js';

export class PeerManager extends EventEmitter {
    constructor() {
        super();
        this.sb = getServerSwitch();
        this._interval = null;
        this.running = false;
        this.lastSeedFetch = 0;
        this.lastPingAll = 0;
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
        try {
            // Refresh seed list every 30 minutes
            if (Date.now() - this.lastSeedFetch > 30 * 60 * 1000) {
                this.lastSeedFetch = Date.now();
                await this.refreshSeedList();
            }
            // Ping random peer every 5 minutes
            if (Date.now() - this.lastPingAll > 5 * 60 * 1000) {
                this.lastPingAll = Date.now();
                await this.pingRandomPeer();
            }
        } catch (e) {
            ConcurrentLog.warn('PEERS', `Tick error: ${e.message}`);
        }
    }

    /**
     * Refresh the seed list from the configured URL.
     */
    async refreshSeedList() {
        const seedUrl = this.sb.getConfig('seed.list', '');
        if (!seedUrl) return;
        try {
            const resp = await axios.get(seedUrl, { timeout: 15000, validateStatus: () => true });
            if (resp.status !== 200) {
                ConcurrentLog.warn('PEERS', `Seed list fetch failed: HTTP ${resp.status}`);
                return;
            }
            const data = typeof resp.data === 'string' ? JSON.parse(resp.data) : resp.data;
            let peers = [];
            if (Array.isArray(data)) peers = data;
            else if (data.peers && Array.isArray(data.peers)) peers = data.peers;
            else if (data.seeds && Array.isArray(data.seeds)) peers = data.seeds;
            const count = this.upsertPeers(peers);
            eventLog('peer.refresh', `Refreshed seed list: ${count} peers`);
            ConcurrentLog.info('PEERS', `Seed list refreshed: ${count} peers`);
            return count;
        } catch (e) {
            ConcurrentLog.warn('PEERS', `Seed list fetch error: ${e.message}`);
        }
    }

    /**
     * Insert or update peers in the DB.
     */
    upsertPeers(peers) {
        const db = getDB();
        let count = 0;
        const stmt = db.prepare(`
            INSERT INTO peers(peer_hash, peer_name, peer_type, address, port, last_seen, peer_json, flags)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(peer_hash) DO UPDATE SET
                peer_name = excluded.peer_name,
                peer_type = excluded.peer_type,
                address = excluded.address,
                port = excluded.port,
                last_seen = excluded.last_seen,
                peer_json = excluded.peer_json
        `);
        for (const p of peers) {
            try {
                const hash = p.hash || p.peer_hash || (p.name ? crypto.createHash('sha256').update(p.name).digest('hex') : null);
                if (!hash) continue;
                const name = p.name || p.peer_name || 'unknown';
                const type = p.type || p.peer_type || 'publicpeer';
                const address = p.address || p.host || p.ip || '';
                const port = parseInt(p.port || p.peersport || 8090, 10);
                stmt.run(hash, name, type, address, port, Date.now(), JSON.stringify(p), 0);
                count++;
            } catch (_) { /* skip */ }
        }
        return count;
    }

    /**
     * Ping a single peer.
     */
    async pingPeer(peer) {
        if (!peer.address) return false;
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
