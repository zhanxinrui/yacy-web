// src/util/lruCache.js
// Tiny in-process LRU + TTL cache, shared by the search fan-outs
// (RemoteSearch for P2P peers, PublicSearch for public web backends).
//
// Bounded by entry count, expires per-key on a TTL, and evicts the oldest
// insertion on overflow. Process-local: restarting the server clears it.
//
// We hand-roll this instead of pulling in `lru-cache` to keep the
// dependency surface small.
import crypto from 'crypto';

export class LRUCache {
    /**
     * @param {object} opts
     * @param {number} [opts.maxEntries=200]  - hard cap on entries; oldest evicted first.
     * @param {number} [opts.ttlMs=300000]    - per-entry TTL (default 5 minutes).
     * @param {(keyParts: any[]) => string} [opts.keyFn] - optional custom keyer.
     */
    constructor({ maxEntries = 200, ttlMs = 5 * 60 * 1000, keyFn } = {}) {
        this.maxEntries = Math.max(1, maxEntries | 0);
        this.ttlMs = Math.max(1000, ttlMs | 0);
        this.keyFn = keyFn || ((parts) => {
            const h = crypto.createHash('sha1');
            for (const p of parts) h.update(String(p == null ? '' : p));
            return h.digest('hex').slice(0, 16);
        });
        this.map = new Map(); // key -> { value, expiresAt }
        this.hits = 0;
        this.misses = 0;
    }

    _key(parts) {
        // keyFn accepts an array of stringifiable parts.
        return this.keyFn(Array.isArray(parts) ? parts : [parts]);
    }

    get(parts) {
        const k = this._key(parts);
        const entry = this.map.get(k);
        if (!entry) { this.misses++; return null; }
        if (entry.expiresAt < Date.now()) {
            this.map.delete(k);
            this.misses++;
            return null;
        }
        this.hits++;
        // LRU touch: re-insert to move to the back.
        this.map.delete(k);
        this.map.set(k, entry);
        return entry.value;
    }

    set(parts, value) {
        const k = this._key(parts);
        if (this.map.has(k)) this.map.delete(k);
        this.map.set(k, { value, expiresAt: Date.now() + this.ttlMs });
        if (this.map.size > this.maxEntries) {
            const firstKey = this.map.keys().next().value;
            this.map.delete(firstKey);
        }
    }

    clear() {
        this.map.clear();
        this.hits = 0;
        this.misses = 0;
    }

    stats() {
        const total = this.hits + this.misses;
        return {
            size: this.map.size,
            hits: this.hits,
            misses: this.misses,
            hitRate: total ? this.hits / total : 0,
            ttlMs: this.ttlMs,
            maxEntries: this.maxEntries
        };
    }
}