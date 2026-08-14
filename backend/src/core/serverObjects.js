// src/core/serverObjects.js
// serverObjects is the request-handling context for servlets. Servlets populate it
// with values and the template engine renders them into HTML/JSON/XML.
// Equivalent to net.yacy.server.serverObjects
export const ACTION_AUTHENTICATE = 'action_authenticate';
export const ACTION_LOCATION = 'action_location';

export class ServerObjects {
    constructor(initial) {
        this._values = {};
        this._lists = {};
        this._maps = {};
        this._loc = [];
        this._missingParams = new Set();
        if (initial) Object.assign(this._values, initial);
    }

    // ---- Simple values ----
    put(key, value) { this._values[key] = value; return this; }
    set(key, value) { this._values[key] = value; return this; }
    get(key, defaultValue) {
        if (Object.prototype.hasOwnProperty.call(this._values, key)) return this._values[key];
        this._missingParams.add(key);
        return defaultValue !== undefined ? defaultValue : '';
    }
    containsKey(key) { return Object.prototype.hasOwnProperty.call(this._values, key); }

    // ---- Lists (for iteration in templates) ----
    putList(key, list) {
        this._lists[key] = Array.isArray(list) ? list : [];
        return this;
    }
    getList(key) { return this._lists[key] || []; }

    // ---- Maps (key->value pairs) ----
    putMap(key, map) {
        this._maps[key] = (map instanceof Map) ? Object.fromEntries(map) : (map || {});
        return this;
    }
    getMap(key) { return this._maps[key] || {}; }

    // ---- Localization (mock, simple i18n) ----
    setLocalized(loc) {
        this._loc = Array.isArray(loc) ? loc : [];
        return this;
    }
    getLocalized(lang, key) { return key; }

    // ---- URL building helpers ----
    addAuthenticity() { /* placeholder */ return this; }

    toJSON() {
        return {
            values: this._values,
            lists: this._lists,
            maps: this._maps,
            missingParams: Array.from(this._missingParams)
        };
    }
}
