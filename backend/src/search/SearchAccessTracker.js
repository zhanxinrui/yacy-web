// src/search/SearchAccessTracker.js
// Track search access rate per IP and prevent abuse.
// Mirrors net.yacy.search.SearchAccessRate / net.yacy.server.serverAccessTracker
import { getServerSwitch } from '../core/serverSwitch.js';

class RateLimiter {
    constructor(windowMs, max) {
        this.windowMs = windowMs;
        this.max = max;
        this.timestamps = []; // rolling timestamps
    }
    hit(now = Date.now()) {
        this.timestamps = this.timestamps.filter(t => now - t < this.windowMs);
        this.timestamps.push(now);
        return this.timestamps.length;
    }
    remaining(now = Date.now()) {
        this.timestamps = this.timestamps.filter(t => now - t < this.windowMs);
        return Math.max(0, this.max - this.timestamps.length);
    }
    reset(now = Date.now()) {
        this.timestamps = this.timestamps.filter(t => now - t < this.windowMs);
    }
}

export class SearchAccessTracker {
    constructor() {
        this.sb = getServerSwitch();
        this.clients = new Map(); // ip -> { perMinute, perTenMin, perThreeSec, perHour }
    }

    _getClient(ip) {
        if (!this.clients.has(ip)) {
            this.clients.set(ip, {
                perThreeSec: new RateLimiter(3000, 4),
                perMinute: new RateLimiter(60000, 30),
                perTenMin: new RateLimiter(600000, 100),
                perHour: new RateLimiter(3600000, 1000)
            });
        }
        return this.clients.get(ip);
    }

    /**
     * Returns null if allowed, or one of: 'block_3s', 'block_1m', 'block_10m', 'block_1h'
     */
    check(ip) {
        const client = this._getClient(ip);
        const sec3 = client.perThreeSec.hit();
        if (sec3 > 4) return 'block_3s';
        const min1 = client.perMinute.hit();
        if (min1 > 30) return 'block_1m';
        const min10 = client.perTenMin.hit();
        if (min10 > 100) return 'block_10m';
        const hr1 = client.perHour.hit();
        if (hr1 > 1000) return 'block_1h';
        return null;
    }

    stats() {
        const out = [];
        for (const [ip, c] of this.clients.entries()) {
            out.push({
                ip,
                hits3s: c.perThreeSec.timestamps.length,
                hits1m: c.perMinute.timestamps.length,
                hits10m: c.perTenMin.timestamps.length,
                hits1h: c.perHour.timestamps.length
            });
        }
        return out;
    }
}

let _instance = null;
export function getAccessTracker() {
    if (!_instance) _instance = new SearchAccessTracker();
    return _instance;
}
