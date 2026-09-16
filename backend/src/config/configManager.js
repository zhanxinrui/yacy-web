// src/config/configManager.js
// Configuration management (equivalent to serverSwitch.java + SwitchboardConstants.java)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..', '..');

/**
 * SwitchboardConstants: keys used throughout the system
 * Mirrors net.yacy.search.SwitchboardConstants
 */
export const SB = Object.freeze({
    // Server
    SERVER_PORT: 'port',
    SERVER_HOST: 'host',
    SERVER_SSLPORT: 'port.ssl',
    SERVER_SHUTDOWNPORT: 'port.shutdown',
    SERVER_HTTPS: 'server.https',
    SERVER_STATICIP: 'app.staticIP',
    SERVER_PUBLICPORT: 'app.publicPort',

    // App
    APP_NAME: 'app.name',
    APP_VERSION: 'app.version',
    APP_RELEASE: 'app.release',
    APP_CLIENTNAME: 'app.clientname',

    // Network unit
    NETWORK_UNIT_NAME: 'network.unit.name',
    NETWORK_UNIT_DESC: 'network.unit.description',

    // Admin auth
    ADMIN_ACCOUNT_USER: 'admin.account.username',
    ADMIN_ACCOUNT_PWD: 'admin.account.password',
    ADMIN_ACCOUNT_ALL_PAGES: 'admin.account.allpages',
    ADMIN_ACCOUNT_LOCALHOST: 'admin.account.localhost',

    // Search
    SEARCH_VERIFY: 'search.verification',
    SEARCH_NAV: 'search.navigation',
    SEARCH_LOCAL: 'search.local',
    SEARCH_GLOBAL: 'search.global',
    SEARCH_COUNT: 'search.count',
    SEARCH_MAX_RECORDS: 'search.maximumRecords',

    // Crawler
    CRAWL_MAX_DEPTH: 'crawl.maxdepth',
    CRAWL_MAX_DOCS: 'crawl.maxdocuments',
    CRAWL_MAX_HOST: 'crawl.maxpagesperhost',
    CRAWL_MAX_SIZE: 'crawl.maxfilesizemb',
    CRAWL_TIMEOUT: 'crawl.timeout',
    CRAWL_CONCURRENCY: 'crawl.concurrency',
    CRAWL_DELAY_MS: 'crawl.delay.ms',
    CRAWL_ROBOTS_ENABLED: 'crawl.robots.enabled',

    // Peer
    PEER_PING_ENABLED: 'peer.ping.enabled',
    PEER_PING_INTERVAL: 'peer.ping.interval',
    PEER_PING_IDLESLEEP: 'peer.ping.idlesleep',
    PEER_PING_BUSYSLEEP: 'peer.ping.busysleep',
    PEER_NAME: 'peer.name',
    PEER_HASH: 'peer.hash',
    PEER_TYPE: 'peer.type',

    // Index
    INDEX_SEGMENTS: 'index.segments',
    INDEX_SOLR_ENABLED: 'index.solr.enabled',

    // Logs
    LOG_LEVEL: 'log.level',
    LOG_CONSOLE: 'log.console',

    // CORS
    API_CORS_ORIGINS: 'api.cors.origins',

    // Data
    DATA_DIR: 'data.dir',
    LOGS_DIR: 'logs.dir'
});

export class ConfigManager {
    constructor(dataHome, appHome) {
        this.appHome = appHome || BACKEND_ROOT;
        // dataHome passed explicitly (e.g. by Electron's main process) means
        // "store everything under this directory". When that happens, the
        // defaults file's `data.dir = ./data/DATA` would otherwise be resolved
        // relative to BACKEND_ROOT (i.e. *inside the install dir*), which is
        // exactly the bug that wiped the index on every reinstall. Capture
        // the intent here so _loadConfig() can override the defaults.
        this._dataHomeExplicit = dataHome !== undefined && dataHome !== null && dataHome !== '';
        this.dataHome = this._dataHomeExplicit
            ? dataHome
            : path.join(BACKEND_ROOT, 'data', 'DATA');
        // Keep logsHome as a sibling of dataHome, not buried under BACKEND_ROOT.
        // The default yacy.conf has `logs.dir = ./data/LOGS` which we resolve
        // below; this fallback is only hit if that resolution fails.
        this.logsHome = this._dataHomeExplicit
            ? path.join(path.dirname(this.dataHome), 'LOGS')
            : path.join(BACKEND_ROOT, 'data', 'LOGS');
        this._config = new Map();
        this._defaults = new Map();
        this._dirty = false;
        this._configPath = path.join(this.dataHome, 'SETTINGS', 'yacy.conf');
        this._defaultsPath = path.join(this.appHome, 'defaults', 'yacy.conf');
        this._ensureDirs();
        this._loadDefaults();
        this._loadConfig();
    }

    _ensureDirs() {
        for (const dir of [
            this.dataHome,
            this.logsHome,
            path.join(this.dataHome, 'SETTINGS'),
            path.join(this.dataHome, 'INDEX'),
            path.join(this.dataHome, 'HTCACHE'),
            path.join(this.dataHome, 'LISTS'),
            path.join(this.dataHome, 'WORK')
        ]) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    _loadDefaults() {
        if (!fs.existsSync(this._defaultsPath)) return;
        const content = fs.readFileSync(this._defaultsPath, 'utf8');
        for (const line of content.split('\n')) {
            const m = line.match(/^\s*([\w.\-]+)\s*=\s*(.*?)\s*$/);
            if (m && !m[1].startsWith('#')) {
                this._defaults.set(m[1], m[2]);
            }
        }
    }

    _loadConfig() {
        // Start with defaults
        for (const [k, v] of this._defaults) this._config.set(k, v);
        if (fs.existsSync(this._configPath)) {
            const content = fs.readFileSync(this._configPath, 'utf8');
            for (const line of content.split('\n')) {
                const m = line.match(/^\s*([\w.\-]+)\s*=\s*(.*?)\s*$/);
                if (m && !m[1].startsWith('#')) {
                    this._config.set(m[1], m[2]);
                }
            }
        }
        // Resolve data.dir/logs.dir relative to the appropriate base.
        //
        // Default base is BACKEND_ROOT, which is correct for dev mode and for
        // any setup that explicitly opts into keeping the data tree under the
        // backend install directory.
        //
        // When the caller passed `dataHome` explicitly (Electron production
        // boots), the persisted config file may still carry a `./data/DATA`
        // style relative path that resolved to BACKEND_ROOT before the fix.
        // Re-anchoring to dataHome makes the next save() roundtrip idempotent
        // and, more importantly, stops the index from being written inside
        // the install dir (which the NSIS reinstall / uninstall would wipe).
        const baseDir = this._dataHomeExplicit ? this.dataHome : BACKEND_ROOT;
        const resolveDir = (val) => {
            if (!val) return val;
            return path.isAbsolute(val) ? val : path.resolve(baseDir, val);
        };
        this._config.set('data.dir', resolveDir(this._config.get('data.dir')));
        this._config.set('logs.dir', resolveDir(this._config.get('logs.dir')));
        // Override the defaults with our explicit dataHome / logsHome when
        // the caller asked for them. This is the load-bearing line: even if
        // someone ships a yacy.conf that points elsewhere, we honour the
        // contract set in the constructor.
        if (this._dataHomeExplicit) {
            this._config.set('data.dir', this.dataHome);
            this._config.set('logs.dir', this.logsHome);
        }
    }

    save() {
        if (!this._dirty) return;
        const lines = ['# YaCy Configuration (auto-generated)', ''];
        for (const [k, v] of this._config) {
            lines.push(`${k} = ${v}`);
        }
        fs.writeFileSync(this._configPath, lines.join('\n') + '\n');
        this._dirty = false;
    }

    /**
     * get(key, defaultValue)
     * Mirrors serverSwitch.getConfig()
     */
    get(key, defaultValue) {
        const v = this._config.get(key);
        if (v === undefined || v === null || v === '') {
            return defaultValue !== undefined ? defaultValue : '';
        }
        return v;
    }

    /**
     * getBoolean(key, defaultValue)
     */
    getBoolean(key, defaultValue = false) {
        const v = this.get(key, defaultValue);
        if (typeof v === 'boolean') return v;
        return v === 'true' || v === '1' || v === 'yes' || v === 'on';
    }

    /**
     * getInt(key, defaultValue)
     */
    getInt(key, defaultValue = 0) {
        const v = this.get(key, defaultValue);
        const n = parseInt(v, 10);
        return isNaN(n) ? defaultValue : n;
    }

    /**
     * getLong(key, defaultValue)
     */
    getLong(key, defaultValue = 0) {
        return this.getInt(key, defaultValue);
    }

    /**
     * getFloat(key, defaultValue)
     */
    getFloat(key, defaultValue = 0.0) {
        const v = this.get(key, defaultValue);
        const n = parseFloat(v);
        return isNaN(n) ? defaultValue : n;
    }

    /**
     * set(key, value)
     * Mirrors serverSwitch.setConfig()
     */
    set(key, value) {
        const old = this._config.get(key);
        const newVal = value === null || value === undefined ? '' : String(value);
        if (old !== newVal) {
            this._config.set(key, newVal);
            this._dirty = true;
        }
    }

    remove(key) {
        this._config.delete(key);
        this._dirty = true;
    }

    /**
     * keys() - returns all keys (defaults + overrides)
     */
    keys() {
        return Array.from(this._config.keys());
    }

    /**
     * entries() - for iteration
     */
    entries() {
        return Array.from(this._config.entries());
    }

    /**
     * toJSON() - returns all config as object
     */
    toJSON() {
        const obj = {};
        for (const [k, v] of this._config) obj[k] = v;
        return obj;
    }

    get dataDir() { return this.get('data.dir', this.dataHome); }
    get logsDir() { return this.get('logs.dir', this.logsHome); }
    get settingsDir() { return path.join(this.dataDir, 'SETTINGS'); }
    get indexDir() { return path.join(this.dataDir, 'INDEX'); }
    get listsDir() { return path.join(this.dataDir, 'LISTS'); }
    get workDir() { return path.join(this.dataDir, 'WORK'); }
    get htCacheDir() { return path.join(this.dataDir, 'HTCACHE'); }
}

let _instance = null;
export function getConfig(dataHome, appHome) {
    if (!_instance) _instance = new ConfigManager(dataHome, appHome);
    return _instance;
}
export function resetConfig() {
    _instance = null;
}
