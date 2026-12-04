// src/data/ipBlacklist.js
//
// CIDR-range deny list. Deliberately a SEPARATE table from `blacklists`.
//
// The existing table holds URL regexes, which are matched with `new
// RegExp` per call against the full candidate URL. A CIDR rule is a
// fundamentally different predicate: an integer range comparison on the
// destination address. Mixing them would mean every enqueue drags CIDR
// rows through the regex path, and the regex path is the slow one.
//
// Everything numeric lives in pure functions at the top of this file so
// it can be reasoned about (and unit-tested) without a database. The
// functions that talk to SQLite sit below them.

import { getDB } from '../db/database.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';

// Per-rule match counts, in process, since start.
//
// Counting happens where the match already happens (isIpBlocked) rather
// than at each caller: the three intercept points would otherwise each
// need their own bookkeeping and would disagree. It costs one Map write on
// a branch that is already leaving the crawler, and it is what lets the UI
// answer "is this rule doing anything" per row instead of only in total.
//
// Deliberately not persisted. A deny list is a live policy, and a count
// that survived restarts would keep attributing old traffic to a range
// whose rule has since been edited or removed.
const _ruleHits = new Map();

/** @returns {Object<string, number>} rule id -> matches this process */
export function ruleHits() {
    const out = {};
    for (const [id, n] of _ruleHits) out[String(id)] = n;
    return out;
}

/**
 * IPv4 dotted quad -> unsigned 32-bit integer.
 *
 * Deliberately hand-rolled instead of via `net.isIP` + split: this sits
 * on the enqueue hot path, and the split-based version allocates three
 * arrays plus a string per call for a check that almost always returns
 * null.
 *
 * JavaScript bitwise operators work on int32, so the first octet (which
 * can reach 255) would overflow into the sign bit if multiplied naively.
 * The `>>> 0` reinterprets each step as unsigned.
 *
 * @returns {number|null} null when `ip` is not a plain IPv4 literal
 */
export function ipToInt(ip) {
    if (typeof ip !== 'string') return null;
    const s = ip.trim();
    // Cheap reject for the common case: anything that is not four
    // dot-separated digits. Domain names, IPv6, empty host — all exit
    // here without allocating.
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return null;
    let n = 0;
    let octets = 0;
    let cur = 0;
    let digits = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 46 /* . */) {
            if (digits === 0 || cur > 255) return null;
            n = ((n << 8) | cur) >>> 0;
            octets++;
            cur = 0;
            digits = 0;
        } else {
            // Reject non-digits here too, so "1.2.3.4x" cannot slip past
            // on a length coincidence.
            if (c < 48 || c > 57) return null;
            cur = cur * 10 + (c - 48);
            digits++;
            // "0000" parses as 0 under parseInt but is not an address
            // anyone writes; four digits in one octet is always a typo.
            if (digits > 3) return null;
        }
    }
    if (octets !== 3 || digits === 0 || cur > 255) return null;
    return (((n << 8) | cur) >>> 0);
}

/**
 * Strip a URL host down to the address part, then parse it.
 *
 * This exists because every interception point in the crawler passes the
 * value of `new URL(...).host`, and that KEEPS THE PORT: the host of
 * http://192.168.1.5:8080/x is "192.168.1.5:8080", not "192.168.1.5".
 * Handing that to a dotted-quad parser returns null, which reads as
 * "not an IP, not blocked" -- so a deny list built on `ipToInt` alone
 * would silently refuse nothing at all on any non-default port. For a LAN
 * crawler that is most of the interesting targets: 8080, 3000, 5000, 9200
 * all carry a port and none of them would have matched.
 *
 * Handles the three shapes a host arrives in:
 *   "192.168.1.5:8080"  -> IPv4 with port
 *   "[::1]:8080"        -> bracketed IPv6 literal (returns null; this
 *                          table is IPv4-only and guessing here would be
 *                          worse than not matching)
 *   "example.com"       -> null, so callers fall through to the URL list
 *
 * The port split is a last-colon search rather than a regex so that an
 * unbracketed IPv6 address cannot be mistaken for a port.
 *
 * @param {string} host URL host, host:port, or bracketed literal
 * @returns {number|null} 32-bit unsigned address, or null
 */
export function hostToIp(host) {
    if (typeof host !== 'string') return null;
    let s = host.trim();
    if (!s) return null;
    if (s[0] === '[') {
        // Bracketed literal: IPv6, or an IPv4 someone wrote defensively.
        const close = s.indexOf(']');
        if (close < 0) return null;
        return ipToInt(s.slice(1, close));
    }
    const colon = s.lastIndexOf(':');
    if (colon > 0 && s.indexOf(':') === colon) {
        // Exactly one colon -> host:port. More than one means a bare IPv6
        // address, which this table does not cover.
        s = s.slice(0, colon);
    }
    return ipToInt(s);
}

/**
 * Unsigned 32-bit integer -> IPv4 dotted quad. The inverse of `ipToInt`,
 * used to echo ranges back to the UI.
 */
export function intToIp(n) {
    if (!Number.isFinite(n) || n < 0 || n > 4294967295) return null;
    const v = Math.floor(n);
    return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
}

/**
 * Parse and CANONICALISE a CIDR range.
 *
 * The host bits are masked off, which is the part that matters:
 * `192.168.1.5/24` and `192.168.1.0/24` name the same 256 addresses.
 * Stored unnormalised, the UNIQUE(cidr) constraint would happily keep
 * both, the table would show two rules that block identical things, and
 * a user removing "the 192.168.1.0/24 rule" would keep getting blocked
 * by the row they thought they deleted.
 *
 * A bare IP is accepted and treated as a single address (/32), because
 * "block this one server" is a thing people actually want and making
 * them write /32 is a papercut with no safety benefit.
 *
 * @returns {{cidr, networkInt, broadcastInt, networkIp, broadcastIp, prefix}|null}
 */
export function parseCidr(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s) return null;
    const slash = s.indexOf('/');
    const addr = slash >= 0 ? s.slice(0, slash).trim() : s;
    let prefix = 32;
    if (slash >= 0) {
        const tail = s.slice(slash + 1).trim();
        // Reject "24abc" and "": parseInt would happily take the digits.
        if (!/^\d{1,2}$/.test(tail)) return null;
        prefix = parseInt(tail, 10);
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    }
    const base = ipToInt(addr);
    if (base === null) return null;

    // One mask, used twice: the network address is base with the host bits
    // cleared, the broadcast is base with them set. Symmetric on purpose --
    // deriving the network mask as the complement of this one instead gives
    // a wrong /0, because the complement of all-ones is zero and a /0 rule
    // has all 32 bits as host bits, not none of them.
    //
    // The mask is built by growth, `(1 << n) - 1`, and never by shifting
    // all-ones right: `>>>` is a logical shift, so `0xFFFFFFFF >>> 24` is
    // 0x000000FF -- the host octet -- and ANDing a /24 with it would keep
    // the host bits and discard the network, turning 255.13.37.99/24 into
    // 0.0.0.99/24.
    //
    // The /0 branch is mandatory, not defensive. JS takes shift counts mod
    // 32, so `(1 << 32) - 1` evaluates as `1 << 0 - 1` = 0, and a /0 rule
    // would end up covering the single address 0.0.0.0.
    const hostMask = prefix === 0 ? 0xFFFFFFFF : (((1 << (32 - prefix)) - 1) >>> 0);
    // The int32 coercion inside `&` and `|` is harmless. Signedness is a
    // property of how a bit pattern is read back, not of the operation, and
    // the `>>> 0` reinterprets the result as unsigned: 0xC0A80100 &
    // 0xFFFFFF00 leaves the operator as a negative int32 and arrives as
    // 0xC0A80100. `~hostMask` is negative for the same reason and is used
    // as-is rather than being normalised first.
    const networkInt = (base & ~hostMask) >>> 0;
    const broadcastInt = (base | hostMask) >>> 0;

    return {
        cidr: `${intToIp(networkInt)}/${prefix}`,
        prefix,
        networkInt,
        broadcastInt,
        networkIp: intToIp(networkInt),
        broadcastIp: intToIp(broadcastInt)
    };
}

/**
 * Is this IP inside any active rule?
 *
 * Two behaviours are deliberate:
 *
 *  - A range query (`network_int <= ? AND broadcast_int >= ?`) rather
 *    than loading every row and comparing in JS. The index on
 *    (activated, network_int) turns this into a seek; loading a table
 *    into an array on every enqueue does not scale to a frontier in the
 *    millions.
 *
 *  - A hostname is NOT resolved. See `isHostBlocked` below.
 *
 * @param {string} ip dotted-quad literal, optionally with a port
 * @returns {boolean} true when a rule covers it; also bumps that rule's
 *   live hit counter
 */
export function isIpBlocked(ip) {
    const n = hostToIp(ip);
    if (n === null) return false;
    try {
        const row = getDB().prepare(`
            SELECT id FROM ip_blacklist
            WHERE activated = 1 AND network_int <= ? AND broadcast_int >= ?
            LIMIT 1
        `).get(n, n);
        if (!row) return false;
        _ruleHits.set(row.id, (_ruleHits.get(row.id) || 0) + 1);
        return true;
    } catch (e) {
        // Never let the deny list take down the crawler. If the table is
        // missing or the query fails we let the URL through — the SSRF
        // guard in HTTPLoader is the hard boundary; this is a policy
        // layer on top of it.
        ConcurrentLog.warn('BLACKLIST', `ip_blacklist lookup failed: ${e.message}`);
        return false;
    }
}

/**
 * Which rule blocked this address, for logging and the UI.
 * @returns {{id, cidr, description, source}|null}
 */
export function findIpRule(ip) {
    const n = hostToIp(ip);
    if (n === null) return null;
    try {
        return getDB().prepare(`
            SELECT id, cidr, description, source FROM ip_blacklist
            WHERE activated = 1 AND network_int <= ? AND broadcast_int >= ?
            LIMIT 1
        `).get(n, n) || null;
    } catch (_) {
        return null;
    }
}

/**
 * Does any active rule cover this network range in full or in part?
 *
 * Used by the LAN scanner to drop a segment before it emits a single
 * SYN. Returns the rules that overlap, so the caller can report which
 * one excluded the range.
 *
 * Not counted in `ruleHits()`: a skipped segment is reported per pass in
 * the scan progress (`skippedSegments`, with the rule that caused it), and
 * attributing one segment to several overlapping rules would inflate the
 * per-row number the crawl path is measured by.
 *
 * @param {string} cidr canonical or raw CIDR
 * @returns {Array<{id, cidr, description, source}>}
 */
export function findCidrOverlap(cidr) {
    const p = parseCidr(cidr);
    if (!p) return [];
    try {
        return getDB().prepare(`
            SELECT id, cidr, description, source FROM ip_blacklist
            WHERE activated = 1 AND network_int <= ? AND broadcast_int >= ?
        `).all(p.broadcastInt, p.networkInt);
    } catch (_) {
        return [];
    }
}

/**
 * Add one rule. Idempotent: re-adding an existing range refreshes its
 * description and re-activates it rather than raising, because the UI
 * offers "paste a list" and the same range appearing twice is a
 * copy-paste artefact, not an error worth a dialog.
 *
 * @returns {{ok: true, id, cidr, created} | {ok: false, error: string}}
 */
export function addCidr(raw, { description = null, source = 'manual', activated = 1 } = {}) {
    const p = parseCidr(raw);
    if (!p) return { ok: false, error: 'invalid_cidr' };
    try {
        const db = getDB();
        const existing = db.prepare('SELECT id FROM ip_blacklist WHERE cidr = ?').get(p.cidr);
        if (existing) {
            db.prepare(`
                UPDATE ip_blacklist SET description = ?, source = ?, activated = ?
                WHERE id = ?
            `).run(description, source, activated ? 1 : 0, existing.id);
            return { ok: true, id: existing.id, cidr: p.cidr, created: false };
        }
        const id = db.prepare(`
            INSERT INTO ip_blacklist(cidr, network_int, broadcast_int, description, source, activated, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(p.cidr, p.networkInt, p.broadcastInt, description, source, activated ? 1 : 0, Date.now()).lastInsertRowid;
        return { ok: true, id, cidr: p.cidr, created: true };
    } catch (e) {
        ConcurrentLog.warn('BLACKLIST', `addCidr(${raw}) failed: ${e.message}`);
        return { ok: false, error: 'db_error' };
    }
}

/**
 * Remove a rule by its row id, or by CIDR string.
 * @returns {{ok: true, removed: number} | {ok: false, error: string}}
 */
export function removeCidr(idOrCidr) {
    try {
        const db = getDB();
        let info;
        if (Number.isInteger(idOrCidr) || /^\d+$/.test(String(idOrCidr))) {
            const id = Number(idOrCidr);
            info = db.prepare('DELETE FROM ip_blacklist WHERE id = ?').run(id);
            _ruleHits.delete(id);
        } else {
            const p = parseCidr(String(idOrCidr));
            if (!p) return { ok: false, error: 'invalid_cidr' };
            // Read the id before deleting: the live hit counter is keyed by
            // it, and a removed rule must not keep accumulating a number the
            // UI can no longer attach to anything.
            const row = db.prepare('SELECT id FROM ip_blacklist WHERE cidr = ?').get(p.cidr);
            info = db.prepare('DELETE FROM ip_blacklist WHERE cidr = ?').run(p.cidr);
            if (row) _ruleHits.delete(row.id);
        }
        return { ok: true, removed: info.changes };
    } catch (e) {
        return { ok: false, error: 'db_error' };
    }
}

export function setCidrActivated(id, activated) {
    try {
        const info = getDB().prepare('UPDATE ip_blacklist SET activated = ? WHERE id = ?').run(activated ? 1 : 0, id);
        return { ok: true, changed: info.changes };
    } catch (e) {
        return { ok: false, error: 'db_error' };
    }
}

export function listCidrs({ limit = 500, offset = 0, activatedOnly = false } = {}) {
    try {
        const db = getDB();
        if (activatedOnly) {
            return db.prepare('SELECT * FROM ip_blacklist WHERE activated = 1 ORDER BY network_int LIMIT ? OFFSET ?').all(limit, offset);
        }
        return db.prepare('SELECT * FROM ip_blacklist ORDER BY network_int LIMIT ? OFFSET ?').all(limit, offset);
    } catch (_) {
        return [];
    }
}

export function countCidrs() {
    try {
        return getDB().prepare('SELECT COUNT(*) AS c FROM ip_blacklist WHERE activated = 1').get().c;
    } catch (_) {
        return 0;
    }
}

/**
 * The host as the deny list sees it.
 *
 * The decision this function encodes is the one most likely to surprise
 * a user, so it is stated plainly: a hostname is NOT resolved to an IP
 * here, and `blocked` is false for every name.
 *
 * `enqueue` sees one call per discovered link, and the frontier peaks in
 * the millions of rows. One DNS lookup per enqueue turns the queue's
 * cheapest operation into its most expensive one — to block a hundred
 * domains we would slow a million enqueues. A name can change what it
 * resolves to between the check and the fetch anyway, so the answer
 * would be stale the moment it was computed.
 *
 * Names are covered by the URL-regex table, which needs no resolution to
 * match. When a user wants a domain denied by address, they can resolve
 * it deliberately with `resolveHost` and pay for one lookup on purpose.
 *
 * @returns {{ip: string|null, blocked: boolean, resolvable: boolean, rule: object|null}}
 */
export function inspectHost(host) {
    const n = hostToIp(host);
    if (n !== null) {
        // Echo the canonical address, not the input: `host` arrives as
        // "192.168.1.5:8080" and the UI wants the thing a rule actually
        // names.
        return { ip: intToIp(n), blocked: isIpBlocked(host), resolvable: false, rule: findIpRule(host) };
    }
    return { ip: null, blocked: false, resolvable: true, rule: null };
}

/**
 * Convenience predicate for the hot paths.
 *
 * Identical to isIpBlocked() now that hostToIp() lives inside it. Kept as
 * a named export because the distinction it encodes is the one the design
 * rests on: a name returns false here and that is a decision, not an
 * oversight.
 */
export function isHostBlocked(host) {
    return isIpBlocked(host);
}

/**
 * Canonical CIDR for a LAN segment, which this codebase stores as a
 * possibly-truncated dotted prefix plus a mask length: ("192.168.1", 24),
 * ("10", 8), ("192.168.1.0", 24). Only the last of those is a CIDR string
 * you can hand to `parseCidr`.
 *
 * Joined naively, "192.168.1" + "/24" gives "192.168.1/24", which is not
 * four octets, which `parseCidr` rejects, which returns null, which every
 * caller reads as "no overlap" -- so the deny-list check would quietly
 * never fire on exactly the short prefixes the LAN scanner prefers to
 * store. That failure mode is invisible: the scan runs, reports a clean
 * result, and walks the blocked range anyway.
 *
 * Padding with zeros matches what _expandCidrGen() does when it enumerates
 * the segment, so the range compared here is the range actually scanned.
 * A prefix with too many octets or a non-octet in it yields null rather
 * than a guess; the caller then skips the range check instead of acting on
 * a range it cannot name.
 *
 * @param {string} prefix 1-4 dotted octets
 * @param {number} cidr   mask length 0-32
 * @returns {string|null} canonical CIDR, e.g. "192.168.1.0/24"
 */
export function segmentToCidr(prefix, cidr) {
    if (!Number.isInteger(cidr) || cidr < 0 || cidr > 32) return null;
    const raw = String(prefix == null ? '' : prefix).trim().split('.');
    if (raw.length < 1 || raw.length > 4) return null;
    const octets = [];
    for (const part of raw) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number(part);
        if (n > 255) return null;
        octets.push(n);
    }
    while (octets.length < 4) octets.push(0);
    const p = parseCidr(`${octets.join('.')}/${cidr}`);
    return p ? p.cidr : null;
}

/**
 * Explicitly resolve a hostname and pin every address it answers with
 * into the deny list. The deliberate, user-triggered counterpart to the
 * no-DNS rule in `inspectHost`.
 *
 * @returns {Promise<{ok, host, addresses, added, errors}>}
 */
export async function resolveHost(hostname, opts = {}) {
    const { description = null, source = 'resolve', ipVersion = 4 } = opts;
    const host = String(hostname || '').trim().toLowerCase();
    if (!host) return { ok: false, error: 'invalid_host', addresses: [], added: [], errors: [] };
    // A literal needs no lookup.
    if (ipToInt(host) !== null) {
        const r = addCidr(host, { description, source });
        return { ok: r.ok, host, addresses: [host], added: r.ok ? [r.cidr] : [], errors: r.ok ? [] : [r.error] };
    }

    let addrs = [];
    try {
        const dns = await import('node:dns').then(m => m.default || m);
        addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
    } catch (e) {
        return { ok: false, error: 'dns_failed', host, addresses: [], added: [], errors: [e.code || e.message] };
    }

    const wanted = addrs.filter(a => ipVersion === 4
        ? ipToInt(a.address) !== null
        : true);

    const added = [];
    const errors = [];
    for (const a of wanted) {
        const r = addCidr(a.address, { description: description || `${host} (resolved)`, source });
        if (r.ok) added.push(r.cidr);
        else errors.push(`${a.address}: ${r.error}`);
    }
    return { ok: true, host, addresses: wanted.map(a => a.address), added, errors };
}
