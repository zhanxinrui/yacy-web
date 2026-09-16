// src/core/Switchboard.js
// Switchboard: main facade combining all subsystems.
// Equivalent to net.yacy.search.Switchboard
import crypto from 'crypto';
import { EventEmitter } from 'events';
import path from 'path';
import fs from 'fs';
import { getServerSwitch } from './serverSwitch.js';
import { getDB, incrementCounter, setCounter, eventLog } from '../db/database.js';
import { getCrawlManager } from '../crawler/CrawlSwitchboard.js';
import { getSearchEngine } from '../search/SearchEngine.js';
import { getAccessTracker } from '../search/SearchAccessTracker.js';
import { getAuth } from '../auth/AuthService.js';
import { urlStats } from '../db/urlStore.js';
import { indexStats } from '../db/wordIndex.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import { getPeerManager } from '../peer/PeerManager.js';

export class Switchboard extends EventEmitter {
    constructor() {
        super();
        this.sb = getServerSwitch();
        this.crawlManager = getCrawlManager();
        this.searchEngine = getSearchEngine();
        this.accessTracker = getAccessTracker();
        this.auth = getAuth();
        this.peers = getPeerManager();
        this.startTime = Date.now();
        this.lastGC = 0;
        this._idleTimer = null;
        this.started = false;
        this.shutdownHooked = false;
    }

    /**
     * One-shot startup. Initializes all subsystems.
     */
    async start() {
        if (this.started) return;
        const t0 = Date.now();
        ConcurrentLog.config('SWITCHBOARD', 'Starting YaCy Node...');
        // Init subsystems
        this.crawlManager.start();
        this.peers.start();
        this._idleTimer = setInterval(() => this._idle(), 30000);
        this.started = true;
        // Auto-create first crawl of public search seed
        setTimeout(() => this._seedStartup(), 5000);
        ConcurrentLog.config('SWITCHBOARD', `YaCy Node started in ${Date.now() - t0}ms`);
        this.emit('start');
    }

    /**
     * Auto-seed: a starter crawl so the index isn't empty.
     * Uses a configurable list of fallback seed URLs that have been verified
     * to be reachable (the original Wikipedia target is often blocked in
     * restricted networks).
     */
    async _seedStartup() {
        const db = getDB();
        const urlCount = db.prepare('SELECT COUNT(*) AS c FROM urls').get().c;
        if (urlCount > 0) return;
        // Try seeds in order until one succeeds (i.e. the HTTP request returns 200).
        // We mix English- and Chinese-language seeds so the auto-index has both
        // vocabularies on a fresh install; the crawl queue accepts whichever
        // responds first.
        const seeds = [
            // English / multi-language
            'http://info.cern.ch/',
            'https://www.iana.org/',
            'http://example.com/',
            // Chinese (zh.wikipedia.org mirrors are sometimes blocked; pick
            // sites that are reliably reachable from mainland CN networks).
            'https://zh.wikipedia.org/wiki/Wikipedia:%E9%A6%96%E9%A1%B5',
            'https://www.baidu.com/',
            'https://www.zhihu.com/',
            'https://www.csdn.net/',
            'https://www.163.com/'
        ];
        for (const baseUrl of seeds) {
            try {
                const probe = await fetch(baseUrl, { method: 'HEAD', redirect: 'follow' }).catch(() => null);
                if (!probe || !probe.ok) continue;
                this.crawlManager.createCrawl({
                    name: 'startup-demo-crawl',
                    baseUrl,
                    depth: 1,
                    maxPages: 20,
                    maxPagesPerHost: 20,
                    initiator: 'system'
                });
                ConcurrentLog.info('SWITCHBOARD', `Created startup demo crawl: ${baseUrl}`);
                return;
            } catch (_) { /* try next */ }
        }
        ConcurrentLog.warn('SWITCHBOARD', 'No reachable seed URL for startup demo crawl');
    }

    /**
     * Idle process - runs every 30 seconds.
     */
    _idle() {
        const now = Date.now();
        // Cleanup expired sessions
        this.auth.cleanupSessions();
        // Save config if dirty (every 5 minutes)
        if (now - this.lastGC > 5 * 60 * 1000) {
            this.lastGC = now;
            try { this.sb.config.save(); } catch (_) { /* ignore */ }
        }
        this.emit('idle');
    }

    async shutdown() {
        if (!this.started) return;
        ConcurrentLog.config('SWITCHBOARD', 'Shutting down...');
        try { this.crawlManager.stop(); } catch (_) { /* ignore */ }
        try { this.peers.stop(); } catch (_) { /* ignore */ }
        try { this.sb.config.save(); } catch (_) { /* ignore */ }
        if (this._idleTimer) clearInterval(this._idleTimer);
        this.started = false;
        this.emit('shutdown');
        ConcurrentLog.config('SWITCHBOARD', 'Shutdown complete');
    }

    /**
     * Comprehensive system status. Equivalent to Status_p.html data.
     */
    status() {
        const db = getDB();
        const url = urlStats();
        const idx = indexStats();
        const crawl = this.crawlManager.crawlStats();
        const mem = process.memoryUsage();
        const uptimeSec = (Date.now() - this.startTime) / 1000;
        const dbPages = db.prepare('SELECT COUNT(*) AS c FROM citations').get().c;
        const messages = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
        const peers = db.prepare('SELECT COUNT(*) AS c FROM peers').get().c;
        const activePeers = db.prepare('SELECT COUNT(*) AS c FROM peers WHERE last_seen > ?').get(Date.now() - 30 * 60 * 1000).c;
        const accounts = db.prepare('SELECT COUNT(*) AS c FROM accounts').get().c;
        return {
            server: {
                name: this.sb.getConfig('app.name', 'YaCy Node'),
                version: this.sb.getConfig('app.version', '2.0.0'),
                release: this.sb.getConfig('app.release', 'node-2.0.0'),
                clientname: this.sb.getConfig('app.clientname', 'anonymous'),
                nodeVersion: process.version,
                platform: process.platform,
                startedAt: this.startTime,
                uptimeSec,
                uptime: humanDuration(uptimeSec),
                pid: process.pid
            },
            memory: {
                rssMB: Math.round(mem.rss / 1024 / 1024),
                heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
                heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
                externalMB: Math.round(mem.external / 1024 / 1024)
            },
            urls: url,
            index: idx,
            citations: { total: dbPages },
            crawls: crawl,
            peers: {
                known: peers,
                active: activePeers
            },
            accounts,
            messages,
            network: {
                unit: this.sb.getConfig('network.unit.name', 'publicpeer'),
                unitDescription: this.sb.getConfig('network.unit.description', ''),
                peerName: this.sb.getConfig('peer.name', ''),
                peerType: this.sb.getConfig('peer.type', 'publicpeer')
            }
        };
    }
}

let _instance = null;
export function getSwitchboard() {
    if (!_instance) _instance = new Switchboard();
    return _instance;
}

function humanDuration(sec) {
    const days = Math.floor(sec / 86400);
    const hours = Math.floor((sec % 86400) / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    return `${days}d ${hours}h ${mins}m ${s}s`;
}
