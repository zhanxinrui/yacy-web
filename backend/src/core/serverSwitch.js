// src/core/serverSwitch.js
// serverSwitch is the main configuration accessor used by all components.
// Equivalent to net.yacy.server.serverSwitch
import { getConfig } from '../config/configManager.js';

export class ServerSwitch {
    constructor(configManager) {
        this.config = configManager || getConfig();
        this.listeners = new Map(); // key -> [callback]
    }

    // ---- Configuration accessors ----
    getConfig(key, defaultValue) { return this.config.get(key, defaultValue); }
    getBoolean(key, defaultValue) { return this.config.getBoolean(key, defaultValue); }
    getInt(key, defaultValue) { return this.config.getInt(key, defaultValue); }
    getLong(key, defaultValue) { return this.config.getLong(key, defaultValue); }
    getFloat(key, defaultValue) { return this.config.getFloat(key, defaultValue); }
    setConfig(key, value) {
        this.config.set(key, value);
        this._fire(key);
    }
    removeConfig(key) {
        this.config.remove(key);
        this._fire(key);
    }

    // ---- Convenience shortcuts for frequently used paths ----
    get dataDir() { return this.config.dataDir; }
    get settingsDir() { return this.config.settingsDir; }
    get indexDir() { return this.config.indexDir; }
    get listsDir() { return this.config.listsDir; }
    get workDir() { return this.config.workDir; }
    get htCacheDir() { return this.config.htCacheDir; }
    get logsDir() { return this.config.logsDir; }

    // ---- Listener support ----
    on(key, callback) {
        if (!this.listeners.has(key)) this.listeners.set(key, []);
        this.listeners.get(key).push(callback);
    }
    _fire(key) {
        const arr = this.listeners.get(key);
        if (!arr) return;
        for (const cb of arr) {
            try { cb(this.config.get(key)); } catch (e) { /* ignore */ }
        }
    }

    toJSON() { return this.config.toJSON(); }
}

let _instance = null;
export function getServerSwitch() {
    if (!_instance) _instance = new ServerSwitch();
    return _instance;
}
export function setServerSwitch(s) { _instance = s; }
