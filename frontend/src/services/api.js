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
    delete: (id) => api.delete(`/api/crawl/${id}`),
    // Watchdog / retry visibility endpoints added alongside the
    // backend _watchdog() so the UI can surface "stuck since X"
    // and let the user manually re-queue failed URLs.
    queue: (id, params) => api.get(`/api/crawl/${id}/queue`, { params: params || {} }),
    retryFailed: (id) => api.post(`/api/crawl/${id}/retry-failed`),
    resumeStuck: (id) => api.post(`/api/crawl/${id}/resume-stuck`)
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
    remove: (data) => api.delete('/api/blacklist', { data })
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

export const autodiscoveryApi = {
    status: () => api.get('/api/autodiscovery/status'),
    run: () => api.post('/api/autodiscovery/run'),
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
        api.post('/api/autodiscovery/link-harvest', { baseUrl, sources })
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
        api.delete(`/api/lan/hosts/${encodeURIComponent(ip)}`, { params: port !== undefined ? { port } : {} })
};
