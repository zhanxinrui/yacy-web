// src/services/api.js
// API client for YaCy Node backend
import axios from 'axios';

const baseURL = '';

const api = axios.create({
    baseURL,
    timeout: 60000,
    headers: { 'Content-Type': 'application/json' }
});

// Request interceptor to attach JWT token
api.interceptors.request.use(config => {
    const token = localStorage.getItem('yacy_token');
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
});

// Response interceptor for error handling
api.interceptors.response.use(
    response => response,
    error => {
        if (error.response?.status === 401) {
            // Don't redirect on first load
            const path = window.location.pathname;
            if (path !== '/' && path !== '/login') {
                // window.location.href = '/login';
            }
        }
        return Promise.reject(error);
    }
);

export default api;

// Convenience API methods
export const statusApi = {
    getStatus: () => api.get('/api/status'),
    getVersion: () => api.get('/api/version'),
    getHealth: () => api.get('/api/health')
};

export const searchApi = {
    search: (q, opts = {}) => api.get('/api/search', { params: { q, ...opts } }),
    suggest: (prefix) => api.get('/api/suggest', { params: { q: prefix } }),
    didYouMean: (q) => api.get('/api/didyoumean', { params: { q } }),
    p2pStatus: () => api.get('/api/search/p2p/status'),
    trending: () => api.get('/api/search/trending'),
    cache: () => api.get('/api/search/cache'),
    clearCache: () => api.post('/api/search/cache/clear')
};

export const crawlApi = {
    list: (status) => api.get('/api/crawl/list', { params: status ? { status } : {} }),
    get: (id) => api.get(`/api/crawl/${id}`),
    stats: () => api.get('/api/crawl/stats'),
    create: (data) => api.post('/api/crawl/create', data),
    pause: (id) => api.post(`/api/crawl/${id}/pause`),
    resume: (id) => api.post(`/api/crawl/${id}/resume`),
    // Hard stop for one task: the frontier rows it owns are released back
    // to 'pending' and its crawl_id is blocked, so nothing it queued can be
    // fetched again until it is restarted. Distinct from pause, which keeps
    // the task resumable.
    stop: (id) => api.post(`/api/crawl/${id}/stop`),
    restart: (id, { retryFailed = false } = {}) =>
        api.post(`/api/crawl/${id}/restart`, { retryFailed }),
    delete: (id) => api.delete(`/api/crawl/${id}`),
    // Watchdog / retry visibility endpoints added alongside the
    // backend _watchdog() so the UI can surface "stuck since X"
    // and let the user manually re-queue failed URLs.
    queue: (id, params) => api.get(`/api/crawl/${id}/queue`, { params: params || {} }),
    retryFailed: (id) => api.post(`/api/crawl/${id}/retry-failed`),
    resumeStuck: (id) => api.post(`/api/crawl/${id}/resume-stuck`),
    // Engine-level control. These do not touch individual tasks: they
    // start and stop the worker pool that serves every task, which is why
    // the control bar shows them beside the per-task buttons rather than
    // merged into them.
    control: () => api.get('/api/crawl/control'),
    startEngine: () => api.post('/api/crawl/control/start'),
    stopEngine: ({ abortInFlight = true } = {}) =>
        api.post('/api/crawl/control/stop', { abortInFlight }),
    // Aggregated view of which addresses the crawler has reached: public
    // site IPs (from sites.host_ip, captured at fetch time) plus the LAN
    // host inventory, rolled up by /24 segment. `hosts:false` drops the
    // per-IP host-name list (the expensive GROUP_CONCAT) for the periodic
    // background poll; a full load leaves it on.
    ipOverview: ({ limit = 200, hosts = true } = {}) =>
        api.get('/api/crawl/ip-overview', { params: hosts ? { limit } : { limit, hosts: 0 } })
};

export const indexApi = {
    stats: () => api.get('/api/index/stats'),
    urls: (params) => api.get('/api/index/urls', { params }),
    url: (hash) => api.get(`/api/index/url/${hash}`),
    deleteUrl: (hash) => api.delete(`/api/index/url/${hash}`),
    clear: () => api.post('/api/index/clear'),
    // Dedup: findDuplicates is the read-only scan; mergeDuplicates takes a
    // list of hashes from one group and collapses them into a single row;
    // dedupAll merges everything at once. dryRun=true returns a preview
    // without touching the DB (the API default behaviour).
    findDuplicates: (limit) => api.get('/api/index/duplicates', { params: { limit } }),
    mergeDuplicates: (hashes) => api.post('/api/index/duplicates/merge', { hashes }),
    // axios serialises `null` as the literal string "null" which body-parser
    // rejects. Pass an empty object so the backend sees no body but a
    // valid JSON Content-Type and Content-Length=2.
    dedupAll: ({ dryRun = true } = {}) => api.post('/api/index/dedup', {}, {
        params: { dryRun: dryRun ? 'true' : 'false' }
    })
};

export const authApi = {
    login: (username, password) => api.post('/api/auth/login', { username, password }),
    logout: () => api.post('/api/auth/logout'),
    me: () => api.get('/api/auth/me'),
    accounts: () => api.get('/api/auth/accounts'),
    createAccount: (data) => api.post('/api/auth/accounts', data),
    deleteAccount: (username) => api.delete(`/api/auth/accounts/${username}`),
    updateAccount: (username, data) => api.patch(`/api/auth/accounts/${username}`, data),
    changePassword: (username, data) => api.put(`/api/auth/accounts/${username}/password`, data)
};

export const peerApi = {
    list: () => api.get('/api/peers'),
    profile: () => api.get('/api/peers/profile'),
    refresh: () => api.post('/api/peers/refresh')
};

export const bookmarksApi = {
    list: () => api.get('/api/bookmarks'),
    add: (data) => api.post('/api/bookmarks', data),
    remove: (url) => api.delete('/api/bookmarks', { data: { url } })
};

export const messagesApi = {
    list: () => api.get('/api/messages'),
    send: (data) => api.post('/api/messages', data)
};

export const blacklistApi = {
    list: () => api.get('/api/blacklist'),
    add: (data) => api.post('/api/blacklist', data),
    remove: (data) => api.delete('/api/blacklist', { data }),
    // IP ranges are a separate resource from the URL patterns: different
    // matching semantics, different table, and a POST that takes a list so
    // a pasted block list stays one request. Each line is reported on its
    // own, so callers must read { added, updated, errors } rather than
    // treating a non-2xx-free response as "nothing happened".
    ipList: ({ limit = 500, offset = 0, activatedOnly = false } = {}) =>
        api.get('/api/blacklist/ip', { params: { limit, offset, activated: activatedOnly ? 'true' : undefined } }),
    ipAdd: (items) => api.post('/api/blacklist/ip', { items }),
    ipRemove: (id) => api.delete('/api/blacklist/ip', { data: { id } }),
    ipSetActivated: (id, activated) => api.patch(`/api/blacklist/ip/${id}`, { activated }),
    // Explicit DNS pin: the crawler deliberately does not resolve names on
    // the enqueue path, so blocking a hostname means asking for its current
    // addresses here and storing them.
    ipResolve: ({ host, description } = {}) =>
        api.post('/api/blacklist/ip/resolve', { host, description })
};

export const configApi = {
    get: () => api.get('/api/config'),
    getKey: (key) => api.get(`/api/config/${key}`),
    set: (key, value) => api.post(`/api/config/${key}`, { value }),
    remove: (key) => api.delete(`/api/config/${key}`)
};

export const aiApi = {
    rag: (query, limit) => api.post('/api/ai/rag', { query, limit }),
    prompt: (data) => api.post('/api/ai/prompt', data),
    answer: (data) => api.post('/api/ai/answer', data)
};

export const llmApi = {
    getConfig: () => api.get('/api/llm/config'),
    setConfig: (data) => api.put('/api/llm/config', data),
    listModels: () => api.get('/api/llm/models')
};

export const logsApi = {
    list: (params) => api.get('/api/logs', { params })
};

export const solrApi = {
    select: (params) => api.get('/solr/select', { params }),
    schema: () => api.get('/solr/schema')
};

export const mcpApi = {
    call: (request) => api.post('/mcp', request)
};

export const systemApi = {
    dataInfo: () => api.get('/api/system/data-info'),
    backup: () => api.post('/api/system/backup')
};

// Per-host site endpoints accept either one host or a list, and the
// request body says which. Keeping the choice here rather than at each
// call site is what lets the row button and the selection bar share a
// handler.
const _hosts = (arg) => (Array.isArray(arg) ? { hosts: arg } : { host: arg });

export const autodiscoveryApi = {
    status: () => api.get('/api/autodiscovery/status'),
    run: () => api.post('/api/autodiscovery/run'),
    // Operator kill switch for the background scheduler. Pause leaves the
    // setInterval armed so resume is instant; distinct from a restart.
    pause: () => api.post('/api/autodiscovery/pause'),
    resume: () => api.post('/api/autodiscovery/resume'),
    saveConfig: (data) => api.post('/api/autodiscovery/config', data),
    // Manual LAN scan — NOT throttled like /run. The body lets the user
    // override the CIDR (default = first iface /24) and the prefixes
    // (default = every IPv4 interface on this box). Returning the raw
    // axios promise gives callers the choice of how to handle the
    // 5-15 s scan time (poll /status, or just await the response).
    scanLan: ({ cidr, prefixes, queue = true, ports, vhostFuzzing, directoryBusting, linkHarvesting } = {}) => api.post('/api/autodiscovery/lan/scan', {
        cidr, prefixes, queue,
        ports, vhostFuzzing, directoryBusting, linkHarvesting
    }),
    // Advanced probes. `discovered` returns the URL list written by
    // the most recent LAN scan (same backing store as the live
    // progress counter), so the UI can render Hosts / VHosts / Hidden
    // tabs from one fetch.
    discovered: () => api.get('/api/autodiscovery/discovered'),
    queueCrawl: ({ urls, depth, maxPagesPerHost, crawlName } = {}) =>
        api.post('/api/autodiscovery/discovered/crawl', { urls, depth, maxPagesPerHost, crawlName }),
    vhostFuzz: ({ host, port, scheme, extraHosts } = {}) =>
        api.post('/api/autodiscovery/vhost-fuzz', { host, port, scheme, extraHosts }),
    dirBust: ({ baseUrl, wordlist } = {}) =>
        api.post('/api/autodiscovery/dir-bust', { baseUrl, wordlist }),
    linkHarvest: ({ baseUrl, sources } = {}) =>
        api.post('/api/autodiscovery/link-harvest', { baseUrl, sources }),
    // Site registry — the scheduling unit. The crawler budgets per site,
    // not per URL, so this is the only place the user can see whether a
    // site is "slow" because it is throttled (intended) or because it
    // failed (a problem). `sort` defaults server-side to 'starved'.
    sites: ({ limit = 100, offset = 0, sort = 'starved' } = {}) =>
        api.get('/api/autodiscovery/sites', { params: { limit, offset, sort } }),
    // Clear one site's spent page budget so it is schedulable again this
    // round instead of waiting for the next rotation. Takes a host or a
    // list of them — the table's selection bar and the per-row button hit
    // the same endpoint, and the server reports per-host results either
    // way, so the caller reads the same shape back.
    resetSite: (host) => api.post('/api/autodiscovery/sites/reset', _hosts(host)),
    // "Crawl this site now". Distinct from resetSite, which only hands
    // the budget back and waits for the scheduler to notice: this one
    // also queues the site root and re-arms its already-finished URLs,
    // so it is the button you press when you want this host crawled
    // rather than merely no longer throttled. Which of those steps is
    // actually needed depends on the host's state, so the server picks.
    //
    // A list is capped per site by the server (one 200k-URL host would
    // otherwise hold the whole response open); `aggregate.capped` counts
    // the sites that hit that cap, and running it again continues.
    crawlNow: (host) => api.post('/api/autodiscovery/sites/crawl', _hosts(host))
};

// Frontier — global URL scheduling queue (Mercator / Googlebot-style).
// The frontier replaces the per-crawl queue: URLs live here forever,
// get re-crawled based on their change_rate, and are discovered from
// many sources (sitemap / link / lan-scan / js-link / api / manual).
export const frontierApi = {
    // Global stats: pending/fetching/done/failed counts + per-host
    // distribution + worker pool status.
    stats: () => api.get('/api/frontier/stats'),
    // Paginated queue listing. Filters: state, host, via.
    queue: ({ state, host, via, limit = 50, offset = 0 } = {}) =>
        api.get('/api/frontier/queue', { params: { state, host, via, limit, offset } }),
    // Manually add a URL. priority defaults to 100 (manual).
    enqueue: ({ url, priority, depth } = {}) =>
        api.post('/api/frontier/enqueue', { url, priority, depth }),
    // Force immediate recrawl of one URL.
    recrawl: (urlHash) => api.post(`/api/frontier/${urlHash}/recrawl`),
    // Remove from frontier (does NOT delete from the index).
    remove: (urlHash) => api.delete(`/api/frontier/${urlHash}`)
};

// Bulk refresh of already-indexed URLs — the "I want the newest content
// for what I already have" tool. Distinct from frontierApi.recrawl(),
// which force-requeues exactly one URL; this one works on a scope
// (everything stale / one host / one crawl task) and can be previewed.
//
// The two knobs are orthogonal and the difference matters:
//   scope  which rows are eligible   'all-stale' | 'host' | 'crawl'
//   mode   how strict "eligible" is  'stale' (due again) | 'all' (every
//          finished URL, whether or not its next refresh is due)
// `dryRun` reports the numbers and changes nothing, which is what makes
// the preview button safe to press on a frontier of millions.
export const recrawlApi = {
    // Per-host totals for the site picker: total / refreshable / stale.
    // Only the "refreshable" and "stale" counts can actually be acted
    // on, so they are reported separately from the total.
    hosts: ({ limit = 200, search } = {}) =>
        api.get('/api/recrawl/hosts', { params: { limit, search } }),
    run: ({ scope = 'all-stale', scopeValue, mode = 'stale', limit = 0, dryRun } = {}) =>
        api.post('/api/recrawl/run', { scope, scopeValue, mode, limit, dryRun: !!dryRun }),

    // ---- Refresh schedules (the "do the same thing every night" part) ----
    //
    // The run() above is a one-shot. These make it recurring, executed by
    // the backend's 60s tick, so the app does not have to be open at the
    // moment the job is due — next_run_at is stored, not derived from a
    // timer the renderer owns.
    schedules: () => api.get('/api/recrawl/schedules'),
    // name is UNIQUE server-side, so this is an upsert rather than a
    // duplicate: saving under an existing name replaces that job.
    createSchedule: (s) => api.post('/api/recrawl/schedules', s),
    updateSchedule: (id, s) => api.put(`/api/recrawl/schedules/${id}`, s),
    deleteSchedule: (id) => api.delete(`/api/recrawl/schedules/${id}`),
    // How many URLs this saved job would touch right now. Read-only, so
    // the schedule list can show it without a confirmation prompt.
    previewSchedule: (id) => api.get(`/api/recrawl/schedules/${id}/preview`),
    // Fire it now, ignoring the cron clock.
    runScheduleNow: (id) => api.post(`/api/recrawl/schedules/${id}/run`),
    // Cron check for the editor. Returns { valid: false, error } rather
    // than a status code, because it is called on every keystroke and a
    // 400 there would be indistinguishable from a transport failure.
    validateCron: (expr) => api.get('/api/recrawl/cron/validate', { params: { expr } })
};

// LAN segments + known hosts. Segments are auto-discovered from the
// machine's interfaces / default gateway / ARP table / route table,
// or added manually. Hosts are the live machines found by the scanner.
export const lanApi = {
    // ---- Segments ----
    listSegments: ({ enabled } = {}) =>
        api.get('/api/lan/segments', { params: enabled !== undefined ? { enabled } : {} }),
    addSegment: ({ prefix, cidr, notes } = {}) =>
        api.post('/api/lan/segments', { prefix, cidr, notes }),
    updateSegment: (id, { enabled, scanIntervalMs, notes } = {}) =>
        api.patch(`/api/lan/segments/${id}`, { enabled, scanIntervalMs, notes }),
    deleteSegment: (id) => api.delete(`/api/lan/segments/${id}`),
    scanSegment: (id) => api.post(`/api/lan/segments/${id}/scan`),
    // Trigger auto-discovery (gateway + ARP + route table + neighbors).
    discoverSegments: () => api.post('/api/lan/segments/discover'),
    // ---- Hosts ----
    listHosts: ({ limit = 100, offset = 0 } = {}) =>
        api.get('/api/lan/hosts', { params: { limit, offset } }),
    getHost: (ip) => api.get(`/api/lan/hosts/${encodeURIComponent(ip)}`),
    deleteHost: (ip, port) =>
        api.delete(`/api/lan/hosts/${encodeURIComponent(ip)}`, { params: port !== undefined ? { port } : {} }),
    // ---- Active probing authorisation ----
    // Off by default. `safety` reports the current state together with the
    // envelope the backend will enforce (max ports, minimum CIDR prefix,
    // per-IP delay) so the UI can show the limits before someone accepts
    // them. authorize() always sends confirm:true -- the endpoint rejects
    // the request without it, by design.
    safety: () => api.get('/api/lan/safety'),
    authorize: () => api.post('/api/lan/safety/authorize', { confirm: true }),
    revoke: () => api.delete('/api/lan/safety/authorize')
};
