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
    didYouMean: (q) => api.get('/api/didyoumean', { params: { q } })
};

export const crawlApi = {
    list: (status) => api.get('/api/crawl/list', { params: status ? { status } : {} }),
    get: (id) => api.get(`/api/crawl/${id}`),
    stats: () => api.get('/api/crawl/stats'),
    create: (data) => api.post('/api/crawl/create', data),
    pause: (id) => api.post(`/api/crawl/${id}/pause`),
    resume: (id) => api.post(`/api/crawl/${id}/resume`),
    delete: (id) => api.delete(`/api/crawl/${id}`)
};

export const indexApi = {
    stats: () => api.get('/api/index/stats'),
    urls: (params) => api.get('/api/index/urls', { params }),
    url: (hash) => api.get(`/api/index/url/${hash}`),
    deleteUrl: (hash) => api.delete(`/api/index/url/${hash}`),
    clear: () => api.post('/api/index/clear')
};

export const authApi = {
    login: (username, password) => api.post('/api/auth/login', { username, password }),
    logout: () => api.post('/api/auth/logout'),
    me: () => api.get('/api/auth/me'),
    accounts: () => api.get('/api/auth/accounts'),
    createAccount: (data) => api.post('/api/auth/accounts', data),
    deleteAccount: (username) => api.delete(`/api/auth/accounts/${username}`)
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
