// src/crawler/discovery/LanSegmentDiscovery.js
// Auto-discover LAN segments worth scanning. Sources:
//   1. Local network interfaces (existing listNetworkInterfaces)
//   2. Default gateway → its /24
//   3. ARP table → every host's /24
//   4. Routing table → any private subnet
//   5. Known lan_hosts → their /24 neighbours
//
// All discovered segments are written to the `lan_segments` table
// with source='interface'|'gateway'|'arp'|'route'|'neighbor'. The
// continuous scanner (see AutoDiscovery) picks up enabled segments
// whose last_scanned_at is older than their scan_interval_ms.
import os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { getDB } from '../../db/database.js';
import { ConcurrentLog } from '../../log/ConcurrentLog.js';

const execAsync = promisify(exec);

// RFC1918 + link-local + CGNAT. We never auto-discover public ranges.
const PRIVATE_RE = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function _isPrivateIp(ip) {
    return PRIVATE_RE.test(ip);
}

/**
 * Convert an IP to its /24 prefix string ("192.168.1.10" → "192.168.1").
 */
function _ipToPrefix24(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

/**
 * Convert a netmask to CIDR bits. Falls back to 24 on weird input.
 */
function _netmaskToCidr(mask) {
    try {
        const parts = mask.split('.').map(Number);
        if (parts.length !== 4 || parts.some(p => Number.isNaN(p))) return 24;
        let bits = 0;
        for (const p of parts) {
            bits += (p >>> 0).toString(2).split('1').length - 1;
        }
        return Math.max(8, Math.min(30, bits));
    } catch (_) { return 24; }
}

/**
 * Run a shell command and return stdout, or null on failure.
 * We use a short timeout so a hung `netstat` doesn't block discovery.
 */
async function _run(cmd, timeoutMs = 3000) {
    try {
        const { stdout } = await execAsync(cmd, { timeout: timeoutMs });
        return stdout;
    } catch (_) {
        return null;
    }
}

/**
 * Get the default gateway IP. Works on macOS, Linux, and Windows.
 */
async function _getDefaultGateway() {
    // macOS / BSD
    let out = await _run("route -n get default 2>/dev/null | grep gateway | awk '{print $2}'");
    if (out) {
        const ip = out.trim();
        if (_isPrivateIp(ip)) return ip;
    }
    // Linux
    out = await _run("ip route show default 2>/dev/null | awk '{print $3}' | head -1");
    if (out) {
        const ip = out.trim();
        if (_isPrivateIp(ip)) return ip;
    }
    // Windows
    out = await _run("powershell -Command \"Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Select-Object -First 1 -ExpandProperty NextHop\" 2>nul");
    if (out) {
        const ip = out.trim();
        if (_isPrivateIp(ip)) return ip;
    }
    return null;
}

/**
 * Read the ARP table. Returns an array of private IPs.
 */
async function _readArpTable() {
    const ips = new Set();
    // macOS / Linux / Windows all support `arp -a`, but the output
    // format differs. We just regex for IPv4 addresses.
    const out = await _run('arp -a 2>/dev/null || arp -a 2>nul');
    if (!out) return [];
    const re = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g;
    let m;
    while ((m = re.exec(out)) !== null) {
        const ip = m[1];
        if (_isPrivateIp(ip) && !ip.endsWith('.255') && !ip.endsWith('.0')) {
            ips.add(ip);
        }
    }
    return Array.from(ips);
}

/**
 * Read the routing table for private subnets. Returns [{prefix, cidr}].
 * Only entries with an explicit /N suffix are considered subnet routes;
 * bare IPs (e.g. "10.1.0.151") are host routes and are skipped.
 */
async function _readRouteTable() {
    const seen = new Set();
    const segments = [];
    const addSegment = (prefix, cidr) => {
        if (!prefix || !Number.isFinite(cidr)) return;
        if (cidr < 8 || cidr > 30) return; // skip /32 host routes and /31
        const key = `${prefix}/${cidr}`;
        if (seen.has(key)) return;
        if (!_isPrivateIp(prefix + '.0')) return;
        seen.add(key);
        segments.push({ prefix, cidr });
    };

    // macOS / Linux: netstat -rn
    let out = await _run("netstat -rn 2>/dev/null | grep -E '^[0-9]' | awk '{print $1}'");
    if (out) {
        for (const line of out.split('\n')) {
            const dest = line.trim();
            if (!dest || dest === 'default') continue;
            // Only accept explicit CIDR notation (e.g. "10.1.0.0/24").
            // Bare IPs like "10.1.0.151" are host routes — skip them.
            const m = dest.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\.\d{1,3})?\/(\d{1,2})$/);
            if (!m) continue;
            addSegment(m[1], parseInt(m[2], 10));
        }
    }
    // Linux: ip route
    out = await _run("ip route show 2>/dev/null | grep -E '^[0-9]' | awk '{print $1}'");
    if (out) {
        for (const line of out.split('\n')) {
            const dest = line.trim();
            const m = dest.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\.\d{1,3})?\/(\d{1,2})$/);
            if (!m) continue;
            addSegment(m[1], parseInt(m[2], 10));
        }
    }
    return segments;
}

/**
 * Upsert a segment into lan_segments. Returns true if inserted.
 */
function _upsertSegment(prefix, cidr, source, notes = null) {
    const db = getDB();
    const now = Date.now();
    try {
        const info = db.prepare(`
            INSERT INTO lan_segments(prefix, cidr, source, enabled, created_at, updated_at, notes)
            VALUES (?, ?, ?, 1, ?, ?, ?)
            ON CONFLICT(prefix, cidr) DO UPDATE SET
                source = excluded.source,
                updated_at = excluded.updated_at
        `).run(prefix, cidr, source, now, now, notes);
        return info.changes > 0;
    } catch (e) {
        ConcurrentLog.warn('LANSEG', `Failed to upsert segment ${prefix}/${cidr}: ${e.message}`);
        return false;
    }
}

/**
 * Discover all LAN segments we should scan. Writes new segments to
 * the DB and returns the full list.
 *
 * @returns {Promise<Array<{prefix, cidr, source}>>}
 */
export async function discoverSegments() {
    const db = getDB();
    const discovered = [];

    // 1. Local interfaces
    for (const [name, list] of Object.entries(os.networkInterfaces() || {})) {
        for (const iface of list || []) {
            if (iface.family !== 'IPv4' || iface.internal) continue;
            const parts = iface.address.split('.').map(Number);
            if (parts.length !== 4 || parts[0] === 127) continue;
            const cidr = iface.netmask ? _netmaskToCidr(iface.netmask) : 24;
            const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
            if (_upsertSegment(prefix, cidr, 'interface', `iface=${name} addr=${iface.address}`)) {
                discovered.push({ prefix, cidr, source: 'interface' });
            }
        }
    }

    // 2. Default gateway
    const gateway = await _getDefaultGateway();
    if (gateway) {
        const prefix = _ipToPrefix24(gateway);
        if (prefix && _upsertSegment(prefix, 24, 'gateway', `gw=${gateway}`)) {
            discovered.push({ prefix, cidr: 24, source: 'gateway' });
        }
    }

    // 3. ARP table — collect /24 prefixes, then merge dense /16s.
    // On a large LAN (e.g. 10.1.x.x with 1000+ ARP entries) we would
    // otherwise create hundreds of /24 segments. If a /16 contains more
    // than MERGE_THRESHOLD distinct /24s, we store the /16 instead.
    const MERGE_THRESHOLD = 4;
    const arpIps = await _readArpTable();
    const arp24s = new Set();
    for (const ip of arpIps) {
        const prefix = _ipToPrefix24(ip);
        if (prefix) arp24s.add(prefix);
    }
    // Count how many /24s fall under each /16
    const slash16Count = new Map();
    for (const p24 of arp24s) {
        const p16 = p24.split('.').slice(0, 2).join('.');
        slash16Count.set(p16, (slash16Count.get(p16) || 0) + 1);
    }
    const merged16 = new Set();
    for (const [p16, count] of slash16Count) {
        if (count > MERGE_THRESHOLD) merged16.add(p16);
    }
    for (const p24 of arp24s) {
        const p16 = p24.split('.').slice(0, 2).join('.');
        if (merged16.has(p16)) continue; // covered by the /16 below
        if (_upsertSegment(p24, 24, 'arp', null)) {
            discovered.push({ prefix: p24, cidr: 24, source: 'arp' });
        }
    }
    for (const p16 of merged16) {
        if (_upsertSegment(p16, 16, 'arp', `merged ${slash16Count.get(p16)} /24s`)) {
            discovered.push({ prefix: p16, cidr: 16, source: 'arp' });
        }
    }

    // 4. Routing table
    const routes = await _readRouteTable();
    for (const r of routes) {
        if (_upsertSegment(r.prefix, r.cidr, 'route', null)) {
            discovered.push({ prefix: r.prefix, cidr: r.cidr, source: 'route' });
        }
    }

    // 5. Known hosts → their /24 neighbours (with the same /16 merge)
    try {
        const knownHosts = db.prepare('SELECT DISTINCT ip FROM lan_hosts').all();
        const host24s = new Set();
        for (const h of knownHosts) {
            const prefix = _ipToPrefix24(h.ip);
            if (prefix) host24s.add(prefix);
        }
        const host16Count = new Map();
        for (const p24 of host24s) {
            const p16 = p24.split('.').slice(0, 2).join('.');
            host16Count.set(p16, (host16Count.get(p16) || 0) + 1);
        }
        const hostMerged16 = new Set();
        for (const [p16, count] of host16Count) {
            if (count > MERGE_THRESHOLD) hostMerged16.add(p16);
        }
        for (const p24 of host24s) {
            const p16 = p24.split('.').slice(0, 2).join('.');
            if (hostMerged16.has(p16)) continue;
            if (_upsertSegment(p24, 24, 'neighbor', null)) {
                discovered.push({ prefix: p24, cidr: 24, source: 'neighbor' });
            }
        }
        for (const p16 of hostMerged16) {
            if (_upsertSegment(p16, 16, 'neighbor', `merged ${host16Count.get(p16)} /24s`)) {
                discovered.push({ prefix: p16, cidr: 16, source: 'neighbor' });
            }
        }
    } catch (_) { /* lan_hosts may not exist yet on first boot */ }

    ConcurrentLog.info('LANSEG', `Discovered ${discovered.length} new segment(s)`);
    return discovered;
}

/**
 * List all segments from the DB, ordered by last_scanned_at ascending
 * (never-scanned first).
 */
export function listSegments({ enabledOnly = false } = {}) {
    const db = getDB();
    const where = enabledOnly ? 'WHERE enabled = 1' : '';
    return db.prepare(`
        SELECT * FROM lan_segments ${where}
        ORDER BY last_scanned_at ASC NULLS FIRST, id ASC
    `).all();
}

/**
 * Mark a segment as scanned. Updates last_scanned_at and host_count.
 */
export function markSegmentScanned(id, hostCount) {
    const db = getDB();
    db.prepare(`
        UPDATE lan_segments
        SET last_scanned_at = ?, host_count = ?, updated_at = ?
        WHERE id = ?
    `).run(Date.now(), hostCount, Date.now(), id);
}

/**
 * Add or update a manual segment.
 */
export function addManualSegment(prefix, cidr, notes = null) {
    return _upsertSegment(prefix, cidr, 'manual', notes);
}

/**
 * Enable / disable a segment.
 */
export function setSegmentEnabled(id, enabled) {
    const db = getDB();
    db.prepare('UPDATE lan_segments SET enabled = ?, updated_at = ? WHERE id = ?')
        .run(enabled ? 1 : 0, Date.now(), id);
}

/**
 * Delete a segment.
 */
export function deleteSegment(id) {
    const db = getDB();
    return db.prepare('DELETE FROM lan_segments WHERE id = ?').run(id).changes;
}

/**
 * Record a live host. Called by the scanner when a probe succeeds.
 */
export function recordLanHost({ ip, port, scheme, title, server, status, latencyMs }) {
    const db = getDB();
    const now = Date.now();
    db.prepare(`
        INSERT INTO lan_hosts(ip, port, scheme, title, server, first_seen, last_seen, last_status, latency_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ip, port) DO UPDATE SET
            scheme = excluded.scheme,
            title = excluded.title,
            server = excluded.server,
            last_seen = excluded.last_seen,
            last_status = excluded.last_status,
            latency_ms = excluded.latency_ms
    `).run(ip, port, scheme, title, server, now, now, status, latencyMs);
}

/**
 * List known live hosts, most recently seen first.
 */
export function listLanHosts({ limit = 100, offset = 0 } = {}) {
    const db = getDB();
    const rows = db.prepare(`
        SELECT * FROM lan_hosts
        ORDER BY last_seen DESC
        LIMIT ? OFFSET ?
    `).all(limit, offset);
    const total = db.prepare('SELECT COUNT(*) AS c FROM lan_hosts').get().c;
    return { rows, total, limit, offset };
}

/**
 * Get a single host by IP (all ports).
 */
export function getLanHost(ip) {
    const db = getDB();
    return db.prepare('SELECT * FROM lan_hosts WHERE ip = ? ORDER BY port').all(ip);
}

/**
 * Delete a host record.
 */
export function deleteLanHost(ip, port = null) {
    const db = getDB();
    if (port) {
        return db.prepare('DELETE FROM lan_hosts WHERE ip = ? AND port = ?').run(ip, port).changes;
    }
    return db.prepare('DELETE FROM lan_hosts WHERE ip = ?').run(ip).changes;
}
