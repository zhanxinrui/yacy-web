// src/crawler/discovery/MdnsDiscovery.js
// mDNS / Bonjour service browsing — the *hostname* discovery channel.
//
// Why this channel is not redundant with the LAN scan: scanLanOnly
// walks CIDR ranges, so it can only ever produce addresses. On a real
// network the machines worth indexing are the ones that have a name —
// wiki.corp.local, portal, jenkins-master — and those routinely do not
// live in the ranges we happened to enumerate: a second VLAN, a
// Kubernetes service IP, a DHCP pool we never saw a route for. mDNS is
// advertised by all of them already, on every platform, with zero
// configuration, and it is the only channel here that yields a name
// rather than an address. For an intranet crawler that is not a
// nice-to-have; it is the difference between "I found 40 IPs" and
// "I found the wiki".
//
// Zero npm dependencies on purpose. `dns-sd` ships with macOS and
// `avahi-browse` with most Linux desktops, and shelling out to the
// platform's own resolver is far more dependable than a pure-JS mDNS
// implementation that would need raw multicast sockets and a private
// network interface binding. Where neither tool exists (Windows), this
// reports unsupported and returns an empty list — never throws, because
// a missing discovery channel must not take the crawl down with it.
import { spawn, spawnSync } from 'child_process';

// Types we will actually crawl.
export const CRAWLABLE_TYPES = ['_http._tcp', '_https._tcp'];
// Types we register as sites but never enqueue. The crawler eats HTTP;
// a host that only advertises SSH is still a host we want to know the
// name of, because the name is what its HTTP vhost will answer to.
export const REGISTRY_ONLY_TYPES = ['_ftp._tcp', '_ssh._tcp'];

// dns-sd and avahi-browse are streaming tools with no terminating
// state, so a snapshot is taken by letting them run for a fixed window
// and then killing them. Every child is SIGTERMed at `ms` and SIGKILLed
// half a second later, so no orphan resolver can outlive the tick —
// this matters because the whole app can be torn down at any moment.
const BROWSE_MS = 4000;
const RESOLVE_MS = 2000;
// Resolving is one process per service. On a real LAN the count is tens;
// the cap only exists so a network with a pathological responder (one
// that re-advertises every second) cannot fan out unbounded.
const MAX_SERVICES_PER_TYPE = 200;
// mDNS is a broadcast protocol: every browser hears every announcement
// regardless of which service type it asked for. The four types are
// therefore independent, and running them one after another multiplies
// the cost of the channel by four for no benefit -- measured 16 s serial
// vs 4 s parallel on a machine that advertises nothing at all. The
// channel runs as the first pass of the discovery tick, so that 12 s is
// added latency in front of every other channel.
const RESOLVE_CONCURRENCY = 8;

/**
 * Promise.all over `items` with at most `limit` running at once. The
 * result order matches the input order, so a caller that cares about
 * precedence (it does not today, but a future one might) is not
 * surprised by it.
 */
async function _mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return out;
}

let _toolCache = null;

function _which(bin) {
    try {
        const r = spawnSync(process.platform === 'win32' ? 'where' : 'which',
            [bin], { encoding: 'utf8', timeout: 3000 });
        return r.status === 0 && !r.error && !r.signal;
    } catch (_) {
        return false;
    }
}

/**
 * Which resolver this platform gives us, or null. Cached: the answer
 * cannot change while the process runs, and `which` costs a fork.
 *
 * @returns {{kind: string, bin: string, browse: string[], resolve: string[]}|null}
 */
export function mdnsTool() {
    if (_toolCache !== null) return _toolCache;
    const p = process.platform;
    if (p === 'darwin' && _which('dns-sd')) {
        // -B browses (emits one row per service, add and remove) but
        // carries no address or port; -L resolves one instance to both.
        _toolCache = { kind: 'dns-sd', bin: 'dns-sd', browse: ['-B'], resolve: ['-L'] };
    } else if (p === 'linux' && _which('avahi-browse')) {
        // -r resolves, -t terminates after one dump, -p is parseable
        // output. All three, so one process gives us the whole answer
        // instead of N follow-up resolves.
        _toolCache = { kind: 'avahi', bin: 'avahi-browse', browse: ['-rtp'], resolve: [] };
    } else {
        _toolCache = null;
    }
    return _toolCache;
}

export function mdnsSupported() {
    return !!mdnsTool();
}

// ============================================================
// Parsers — pure, exported, and unit-tested without a network
// ============================================================

// dns-sd -B prints a header row and then one aligned row per change:
//   Timestamp     A/R Flags if Domain    Service Type    Instance Name
//   14:32:01.123  Add     3   8 local.   _http._tcp.     CI Runner
// Columns are separated by runs of two or more spaces, and the instance
// name may itself contain spaces ("Printers @ 2nd Floor"), so splitting
// on a single space would shred it. Hence the 2+ space boundary and the
// greedy tail capture.
const BROWSE_ROW =
    /^(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(Add|Rmv)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/;

/**
 * One line of `dns-sd -B` output, or null if it is not a data row
 * (headers, "Browsing for ...", "DATE:", "...END OF QUERY...").
 */
export function parseBrowseLine(line) {
    if (!line) return null;
    const m = BROWSE_ROW.exec(String(line).trim());
    if (!m) return null;
    return {
        action: m[2] === 'Add' ? 'add' : 'remove',
        ifaceIndex: parseInt(m[3], 10),
        flags: parseInt(m[4], 10),
        domain: m[5],
        // dns-sd prints the type with a trailing root dot.
        serviceType: m[6].replace(/\.$/, ''),
        instance: m[7].trim()
    };
}

/**
 * A `dns-sd -L` resolution block:
//   Lookup Page._http._tcp.local.
 *   ...STARTING...
 *   Target=Page.local. (address 192.168.1.100)
 *   Name: Page
 *   Address: 192.168.1.100
 *   Port: 8080
 *   TXT record: path=/admin
 *
 * Two shapes reach us and both must be understood: the full
 * `Target=` / `Address:` / `Port:` / `TXT record:` block, and the bare
 * `can be reached at` line that a service with no A record and no TXT
 * record produces instead of it.
 *
 * `Target=` is the only line carrying the *hostname* — Name: is just
 * the human label and Address: is only an IP. Losing the target would
 * throw away the entire point of browsing mDNS instead of scanning
 * addresses, so it is parsed first and everything else is best-effort.
 */

// A service that advertises no A record and no TXT record — most SSH
// daemons, and a fair number of printers and embedded boxes — never
// gets a `Target=` line at all. dns-sd then says so in one line:
//
//   15:16:31.455  Foo._ssh._tcp.local. can be reached at foo.local.:22 (interface 25)
//
// Measured on the machine this was written on: the first real service
// on the link is an SSH advertisement, and a parser that only
// understands the `Target=` block returns null for it. Since the point
// of this channel is to register FTP/SSH *names* without crawling
// them, dropping that line loses the asset, not merely a port.
//
// The host token ends in a root dot and is then followed by `:port`, so
// the port is optional and the host is captured lazily — a greedy
// `(\S+)` swallows the colon and loses the port.
const REACHABLE = /can be reached at\s+(\S+?)(?::(\d+))?\s*\(interface\s+(\d+)\)/;
export function parseResolveBlock(text) {
    if (!text) return null;
    const out = { host: '', addresses: [], port: 0, txt: [], name: '' };
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        let m;
        if ((m = /^Target=(\S+)/.exec(line))) {
            // Strip only trailing dots, never interior ones: the
            // leading token may be a bare IP, in which case the host
            // legitimately is that IP.
            out.host = m[1].replace(/\.+$/, '');
            continue;
        }
        if ((m = REACHABLE.exec(line))) {
            // Never downgrade a real Target= to a guess, and never let
            // the one-liner overwrite one: a block can carry both, with
            // the one-liner first.
            if (!out.host) out.host = m[1].replace(/\.+$/, '');
            if (!out.port) out.port = parseInt(m[2], 10) || 0;
            continue;
        }
        if ((m = /^HostName:\s*(\S+)/.exec(line))) { out.host = m[1].replace(/\.+$/, ''); continue; }
        if ((m = /^Name:\s*(.+)$/.exec(line))) { out.name = m[1].trim(); continue; }
        if ((m = /^(?:IPV4-ADDR|Address|address)\s*:?\s*(\S+)/.exec(line))) { out.addresses.push(m[1]); continue; }
        if ((m = /^Port:\s*(\d+)/.exec(line))) { out.port = parseInt(m[1], 10) || 0; continue; }
        if ((m = /^TXT record:\s*(.*)$/.exec(line))) { out.txt = _parseTxt(m[1]); continue; }
    }
    return (out.host || out.addresses.length) ? out : null;
}

/**
 * `avahi-browse -rtp` with -p emits one semicolon-delimited record:
 *   =;eth0;IPv4;CI Runner;_http._tcp;local;192.168.1.100;8080;"path=/"
 * Leading '=' means "already known" and '+' means "newly found"; both
 * are additions as far as a one-shot snapshot is concerned, and the
 * 'Browse for ...' chatter has no leading delimiter.
 */
export function parseAvahiLine(line) {
    if (!line) return null;
    const s = String(line).trim();
    if (!s || (s[0] !== '=' && s[0] !== '+')) return null;
    const f = s.split(';');
    if (f.length < 8) return null;
    const address = (f[6] || '').trim();
    return {
        action: 'add',
        iface: f[1],
        addressFamily: f[2],
        instance: (f[3] || '').trim(),
        serviceType: (f[4] || '').trim(),
        domain: f[5],
        address,
        port: parseInt(f[7], 10) || 0,
        txt: _parseTxt(stripQuotes(f[8] || ''))
    };
}

function stripQuotes(s) {
    return String(s).replace(/^"/, '').replace(/"$/, '');
}

// TXT is `key=value key2="quoted value"`. The quoting rules here are
// only best-effort and that is deliberate: we use TXT to pick a better
// root path, so a mis-split costs one extra probe, not a crash.
function _parseTxt(s) {
    if (!s) return [];
    const out = [];
    const re = /([A-Za-z0-9_\-.]+)=("[^"]*"|\S*)/g;
    let m;
    while ((m = re.exec(String(s))) !== null) {
        out.push({ key: m[1], value: stripQuotes(m[2]) });
    }
    return out;
}

// An mDNS-advertised HTTP service usually declares where it actually
// lives in its TXT record — that is how a device on port 8080 says
// "I am really at /admin". Using it beats assuming "/".
function _rootFromTxt(txt) {
    for (const kv of (txt || [])) {
        if (kv.key === 'path' && typeof kv.value === 'string' && kv.value.startsWith('/')) return kv.value;
    }
    return '/';
}

// avahi's parseable format has no HostName field, so fall back to a
// slug of the instance name. A wrong-but-stable name still beats no
// name: it lands in `sites` and gets a budget like everything else.
function _slug(s) {
    return String(s || '').trim().toLowerCase()
        .replace(/[^a-z0-9.-]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

// ============================================================
// Process plumbing
// ============================================================

/**
 * Run a resolver for `ms` and return whatever it printed. The child is
 * always terminated — SIGTERM at the deadline, SIGKILL half a second
 * later — so a hung resolver cannot leak a process past the tick.
 */
function _runResolver(bin, args, ms) {
    return new Promise((resolve) => {
        let out = '';
        let settled = false;
        let child;
        try {
            child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
        } catch (_) {
            resolve('');
            return;
        }
        const finish = (text) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            clearTimeout(kill);
            resolve(text);
        };
        const deadline = setTimeout(() => {
            try { child.kill('SIGTERM'); } catch (_) { /* already gone */ }
        }, ms);
        const kill = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
        }, ms + 500);
        child.stdout.on('data', (d) => {
            if (out.length < 512 * 1024) out += d.toString('utf8');
        });
        child.on('error', () => finish(''));
        child.on('close', () => finish(out));
    });
}

// ============================================================
// Browsing
// ============================================================

async function _browseDnsSd(types, domain, timeoutMs, resolveMs) {
    // Parallel across types: see RESOLVE_CONCURRENCY's comment.
    const perType = await Promise.all(types.map(async (type) => {
        const raw = await _runResolver('dns-sd', ['-B', type, domain], timeoutMs);
        if (!raw) return [];
        // De-duplicate by instance: dns-sd re-announces on every TTL
        // refresh, so a 4 s window on a chatty device yields the same
        // service three or four times.
        const seen = new Set();
        const rows = [];
        for (const line of raw.split(/\r?\n/)) {
            const row = parseBrowseLine(line);
            if (!row || row.action !== 'add') continue;
            const key = `${row.serviceType}|${row.instance}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (rows.length >= MAX_SERVICES_PER_TYPE) break;
            rows.push(row);
        }
        // -B carries no address and no port, only the instance name, so
        // each service costs a second round trip. That is the price of
        // the only channel that returns hostnames -- but the round trips
        // are independent of each other, and serialising them costs one
        // resolve window per service: 200 services would be 400 s of a
        // blocked tick. Bounded fan-out instead, order preserved.
        const resolved = await _mapLimit(rows, RESOLVE_CONCURRENCY,
            (row) => _resolveDnsSd(row, domain, resolveMs));
        return resolved
            .map((detail, i) => (detail ? _makeService(type, rows[i].instance, detail) : null))
            .filter(Boolean);
    }));
    return perType.flat();
}

async function _resolveDnsSd(row, domain, resolveMs) {
    const raw = await _runResolver('dns-sd', ['-L', row.instance, row.serviceType, domain], resolveMs);
    return parseResolveBlock(raw);
}

async function _browseAvahi(types, timeoutMs) {
    // avahi resolves inline, so there is no second round trip to fan out
    // -- but the per-type browse is still an independent process, and the
    // serial version charged the timeout once per type.
    const perType = await Promise.all(types.map(async (type) => {
        const raw = await _runResolver('avahi-browse', ['-rtp', type], timeoutMs);
        if (!raw) return [];
        const services = [];
        for (const line of raw.split(/\r?\n/)) {
            const row = parseAvahiLine(line);
            if (!row) continue;
            if (services.length >= MAX_SERVICES_PER_TYPE) break;
            services.push(_makeService(type, row.instance, {
                host: row.address ? '' : _slug(row.instance),
                addresses: row.address ? [row.address] : [],
                port: row.port,
                txt: row.txt
            }));
        }
        return services;
    }));
    return perType.flat();
}

function _makeService(serviceType, instance, detail) {
    const host = detail.host || (detail.addresses && detail.addresses[0]) || _slug(instance);
    return {
        serviceType,
        instance,
        host,
        addresses: detail.addresses || [],
        port: detail.port || 0,
        txt: detail.txt || [],
        // FTP/SSH hosts are registered — the name is the asset — but
        // never enqueued; the crawler only speaks HTTP.
        crawlable: CRAWLABLE_TYPES.includes(serviceType),
        rootPath: _rootFromTxt(detail.txt),
        https: serviceType === '_https._tcp'
    };
}

/**
 * Take a snapshot of everything advertised on the local link.
 * Resolves to an empty array on any platform we cannot browse — this
 * is a discovery *channel*, not a dependency, so absence is normal.
 *
 * @param {{types?: string[], domain?: string, timeoutMs?: number}} [opts]
 * @returns {Promise<Array<object>>}
 */
export async function browseOnce(opts = {}) {
    const tool = mdnsTool();
    if (!tool) return [];
    const types = (Array.isArray(opts.types) && opts.types.length)
        ? opts.types
        : [...CRAWLABLE_TYPES, ...REGISTRY_ONLY_TYPES];
    const domain = opts.domain || 'local';
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : BROWSE_MS;
    const resolveMs = Number.isFinite(opts.resolveMs) ? opts.resolveMs : RESOLVE_MS;
    try {
        return tool.kind === 'dns-sd'
            ? await _browseDnsSd(types, domain, timeoutMs, resolveMs)
            : await _browseAvahi(types, timeoutMs);
    } catch (_) {
        return [];
    }
}

/**
 * Turn a browse snapshot into sites.
 *
 * Every host becomes a row in `sites` — that is how a name discovered
 * only by mDNS starts participating in the site budget, exactly like
 * one found by a LAN sweep. A *new* crawlable host additionally gets a
 * root probe at priority 70: higher than the LAN channel's 45, because
 * a machine that advertised itself over mDNS has already told us it
 * speaks HTTP, so it should not sit at the back of the queue behind
 * addresses that turned out to be scanners and printers.
 *
 * @param {object} frontier  the Frontier singleton
 * @param {object} [opts]    forwarded to browseOnce
 */
export async function discoverMdnsSites(frontier, opts = {}) {
    const supported = mdnsSupported();
    if (!supported || !frontier) {
        return { supported, services: 0, registered: 0, enqueued: 0, items: [] };
    }
    const items = await browseOnce(opts);
    let registered = 0;
    let enqueued = 0;
    for (const svc of items) {
        if (!svc.host) continue;
        // registerSite is idempotent and returns the cached row for a
        // host we already know, so a device that re-advertises every
        // 30 s costs one map lookup per tick.
        const res = frontier.registerSite(svc.host, {
            source: 'mdns',
            scheme: svc.https ? 'https' : 'http',
            port: svc.port || null
        });
        registered++;
        if (!svc.crawlable) continue;      // ftp/ssh: known, not crawled
        if (!res || res.isNew !== true) continue;
        const scheme = svc.https ? 'https' : 'http';
        const defPort = svc.https ? 443 : 80;
        const portPart = (svc.port && svc.port !== defPort) ? `:${svc.port}` : '';
        const path = svc.rootPath && svc.rootPath !== '/' ? svc.rootPath : '';
        const enq = frontier.enqueue(`${scheme}://${svc.host}${portPart}${path}`, {
            discoveredVia: 'mdns',
            depth: 0
        });
        if (enq && enq.inserted) enqueued++;
    }
    return { supported, services: items.length, registered, enqueued, items };
}

/**
 * Live status for GET /api/autodiscovery/status. `running` is
 * deliberately false in the steady state — this module keeps no
 * long-lived child, so there is nothing running between ticks, and
 * reporting otherwise would be a lie the UI could act on.
 */
export function mdnsStatus(last = null) {
    return {
        supported: mdnsSupported(),
        tool: mdnsTool() ? mdnsTool().bin : null,
        running: false,
        servicesFound: last ? (last.services || 0) : 0,
        registered: last ? (last.registered || 0) : 0,
        enqueued: last ? (last.enqueued || 0) : 0
    };
}
