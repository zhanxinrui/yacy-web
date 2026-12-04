// src/crawler/scanSafety.js
//
// Guardrails for active LAN probing. Pure functions only: no database, no
// serverSwitch, no network. Everything here is answerable from its
// arguments, which is what makes it testable without a running backend and
// what keeps the policy ("how much of a stranger's network may we touch")
// separate from the mechanism that touches it.
//
// Why this module exists at all: the operator of a search engine has no
// standing to scan an address block they do not own, and an unbounded
// port list turns "find the web servers on my network" into a port scan
// that a network owner will read as an attack. Both of those are policy
// decisions, so both belong in one place that a reviewer can read end to
// end -- not spread across a config parser, a route handler and a
// generator.
//
// See AutoDiscovery.scanLanOnly() for the enforcement points.

import { ipToInt } from '../data/ipBlacklist.js';

/**
 * Maximum distinct ports one scan may probe.
 *
 * A limit worth having has to be a refusal, not a truncation: if a request
 * for 200 ports were quietly cut to 30, the operator would believe the
 * network was searched for all 200 and would conclude nothing was listening
 * when in fact 170 ports were never touched. Over the limit is an error
 * that says so.
 */
export const MAX_SCAN_PORTS = 30;

/**
 * Smallest mask length (i.e. largest network) a scan may cover.
 *
 * /16 is 65536 addresses. At MAX_SCAN_PORTS that is already ~2M connect
 * attempts, which is a lot on one's own network and indefensible on
 * anyone else's. Anything larger -- a /8, the whole internet -- has to be
 * a deliberate edit of this constant by whoever runs the process, never a
 * value typed into a text field.
 */
export const MIN_CIDR_PREFIX = 16;

/**
 * Minimum pause between two addresses of the same range, in ms.
 *
 * LAN_CONCURRENCY in AutoDiscovery bounds how many probes are in flight,
 * which is a memory and socket-count bound, not a rate bound: 64 sockets
 * aimed at 64 consecutive addresses still fires them as fast as the loop
 * can turn over. This is the knob that makes the traffic look like someone
 * browsing their own network rather than like a scanner.
 */
export const DEFAULT_PER_IP_DELAY_MS = 50;

/** Config key holding the explicit authorisation. Read by AutoDiscovery. */
export const AUTH_CONFIG_KEY = 'autodiscovery.lanProbe.safety.allowed';
export const DELAY_CONFIG_KEY = 'autodiscovery.lanProbe.safety.perIpDelayMs';

const MAX_PORT = 65535;

/**
 * Parse a port specification into a sorted, deduplicated list.
 *
 * Accepts "80,443,8080-8090" as a string or any mix of numbers and
 * strings as an array. Ranges are inclusive on both ends.
 *
 * The MAX_SCAN_PORTS check runs DURING expansion, not after. Written the
 * obvious way -- expand, then test the length -- the string "1-65535"
 * allocates 65535 numbers and then gets rejected, so the rejected input is
 * the expensive one. Aborting at the first port past the ceiling makes the
 * cheapest response to an absurd request its own cost, which matters
 * because this is reachable from an HTTP handler.
 *
 * Illegal items are dropped rather than failing the whole spec, because a
 * pasted list ("80, 443, ssh, 8080") is a person's shorthand and refusing
 * it wholesale is a worse experience than taking the three real ports.
 * They are reported, never silently discarded, for the same reason the
 * count is a refusal and not a truncation: the caller has to be able to
 * see what was not probed.
 *
 * @param {string|Array<number|string>|number} raw
 * @param {{maxPorts?: number}} [opts]
 * @returns {{ok: boolean, ports: number[], rejected: Array<{token: string, reason: string}>, error?: string}}
 */
export function parsePortSpec(raw, opts = {}) {
    const maxPorts = Number.isInteger(opts.maxPorts) && opts.maxPorts > 0 ? opts.maxPorts : MAX_SCAN_PORTS;
    if (raw == null || raw === '') {
        return { ok: true, ports: [], rejected: [] };
    }
    const tokens = Array.isArray(raw)
        ? raw.map(t => String(t).trim()).filter(t => t.length > 0)
        : String(raw).split(',').map(t => t.trim()).filter(t => t.length > 0);

    const seen = new Set();
    const rejected = [];

    for (const token of tokens) {
        // One or two integers, optional spaces around a single hyphen.
        // Deliberately strict: /^\d/ would let "80abc" through parseInt's
        // partial parsing and quietly become port 80.
        const m = /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/.exec(token);
        if (!m) {
            rejected.push({ token, reason: 'not_a_port' });
            continue;
        }
        const from = Number(m[1]);
        const to = m[2] === undefined ? from : Number(m[2]);

        if (from < 1 || from > MAX_PORT || to < 1 || to > MAX_PORT) {
            rejected.push({ token, reason: 'out_of_range' });
            continue;
        }
        // "8080-80" is a typo for "80-8080" or a stray hyphen. Either way
        // guessing which reverses the intent, and an inverted range silently
        // means "nothing", so it is reported instead.
        if (to < from) {
            rejected.push({ token, reason: 'reversed_range' });
            continue;
        }
        for (let p = from; p <= to; p++) {
            if (seen.has(p)) continue;
            seen.add(p);
            if (seen.size > maxPorts) {
                return {
                    ok: false,
                    ports: [...seen].sort((a, b) => a - b),
                    rejected,
                    error: `too_many_ports: ${maxPorts} is the ceiling and this specification asks for more. Narrow the ranges or run separate scans; the list was not truncated.`
                };
            }
        }
    }

    return { ok: true, ports: [...seen].sort((a, b) => a - b), rejected };
}

/**
 * Is this CIDR mask length within the allowed scanning envelope?
 *
 * Returns the address count as well, so a caller can warn about a range
 * that is legal but large instead of failing silently at 3am on a /16.
 *
 * @param {number} cidr mask length, 0-32
 * @returns {{ok: boolean, addresses: number, error?: string}}
 */
export function checkCidrSize(cidr) {
    if (!Number.isInteger(cidr) || cidr < 0 || cidr > 32) {
        return { ok: false, addresses: 0, error: `invalid cidr prefix length "${cidr}"` };
    }
    // 2**n rather than 1<<n: a /1 is 2^31 and a /0 is 2^32, both past what
    // a left shift represents, and this number is reported to a person as
    // "how much of a network you were about to touch". Shifts wrap; **
    // does not. It is never used as an allocation size.
    const addresses = 2 ** (32 - cidr);
    if (cidr < MIN_CIDR_PREFIX) {
        return {
            ok: false,
            addresses,
            error: `range too large: /${cidr} covers ${addresses} addresses and scanning must stay within /${MIN_CIDR_PREFIX}. Raise MIN_CIDR_PREFIX in src/crawler/scanSafety.js if this is really intended.`
        };
    }
    return { ok: true, addresses };
}

/**
 * The address space an active probe may target.
 *
 * RFC1918 private, loopback, and link-local. Nothing else. A scan that
 * reaches a public address is not a LAN discovery task at all -- it is
 * unsolicited traffic toward someone else's infrastructure, which is the
 * behaviour the operator was reported for.
 *
 * 100.64.0.0/10 (carrier-grade NAT, and the Tailscale default) is
 * deliberately NOT here: it is a shared space the local operator does not
 * own, which is exactly the distinction this function exists to draw. If a
 * user needs it, the right change is an explicit allow-list entry, not a
 * widening of "private".
 *
 * @param {string} ip dotted quad, optionally with a port
 * @returns {boolean}
 */
export function isPrivateTarget(ip) {
    const n = ipToInt(String(ip).split(':')[0]);
    if (n === null) return false;   // a name: cannot be judged without resolution
    return _isPrivateInt(n);
}

/** int form of isPrivateTarget, for callers that already hold the number. */
export function isPrivateInt(n) {
    return _isPrivateInt(n);
}

/**
 * The ranges an active probe may target, as [base, mask length].
 *
 * `base` is a full 32-bit address, not a leading octet: the comparison
 * below shifts BOTH operands down, and writing [10, 8] would compare
 * `n >>> 24` against `10 >>> 24` = 0 -- matching 0.0.0.0/8 and never
 * matching 10.0.0.0/8, while looking entirely plausible. Hex literals for
 * every entry keep that impossible to do by accident.
 *
 * Compared by shifting both operands down to the network bits rather than
 * by building a mask and ANDing, which sidesteps the whole class of bug
 * that the deny list hit: `>>>` is a logical shift so mask construction is
 * easy to get backwards, and a shift count of 32 silently becomes 0.
 * Shifting both sides by (32 - bits) needs no mask at all.
 */
const PRIVATE_RANGES = [
    [0x0A000000, 8],      // 10.0.0.0/8        RFC1918
    [0xAC100000, 12],     // 172.16.0.0/12     RFC1918
    [0xC0A80000, 16],     // 192.168.0.0/16    RFC1918
    [0x7F000000, 8],      // 127.0.0.0/8       loopback
    [0xA9FE0000, 16]      // 169.254.0.0/16    link-local
];

function _isPrivateInt(n) {
    if (!Number.isInteger(n) || n < 0 || n > 4294967295) return false;
    for (const [base, bits] of PRIVATE_RANGES) {
        // bits is always >= 8 here, so 32 - bits is a real shift count and
        // the mod-32 collapse that ruins a /0 cannot occur.
        if ((n >>> (32 - bits)) === (base >>> (32 - bits))) return true;
    }
    return false;
}

/**
 * Filter a list of candidate addresses down to the ones a probe may
 * legitimately target. Used to keep a hand-edited config from quietly
 * turning the scanner outward.
 *
 * @param {string[]} ips
 * @returns {{allowed: string[], refused: string[]}}
 */
export function partitionTargets(ips) {
    const allowed = [];
    const refused = [];
    for (const ip of ips || []) {
        (isPrivateTarget(ip) ? allowed : refused).push(ip);
    }
    return { allowed, refused };
}

/**
 * Everything a scan needs to be allowed to start, decided in one place.
 *
 * Kept as a pure predicate over already-read values so that the question
 * "may this scan run" has exactly one implementation, called by both the
 * HTTP handler (to answer 403) and scanLanOnly (to refuse a scheduled
 * tick). Two copies of that decision is how one of them gets forgotten.
 *
 * @param {{authorized?: boolean, cidr?: number, portCount?: number}} input
 * @returns {{ok: boolean, error?: string, code?: string}}
 */
export function evaluateScanRequest({ authorized = false, cidr, portCount } = {}) {
    if (!authorized) {
        return { ok: false, code: 'scan_not_authorized', error: 'active LAN port probing is disabled. Enable it from the LAN panel with an explicit acknowledgement.' };
    }
    if (cidr !== undefined) {
        const size = checkCidrSize(cidr);
        if (!size.ok) return { ok: false, code: 'range_too_large', error: size.error };
    }
    if (portCount !== undefined && portCount > MAX_SCAN_PORTS) {
        return { ok: false, code: 'too_many_ports', error: `${portCount} ports requested, the ceiling is ${MAX_SCAN_PORTS}` };
    }
    return { ok: true };
}

/**
 * Human-readable summary of the envelope, for the UI to show next to the
 * authorisation toggle so the limits are visible before someone accepts
 * them rather than after a scan fails.
 */
export function safetySummary() {
    return {
        maxPorts: MAX_SCAN_PORTS,
        minCidrPrefix: MIN_CIDR_PREFIX,
        maxAddresses: 1 << (32 - MIN_CIDR_PREFIX),
        defaultPerIpDelayMs: DEFAULT_PER_IP_DELAY_MS,
        privateRanges: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16']
    };
}
