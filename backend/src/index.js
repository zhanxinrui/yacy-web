// src/index.js
// YaCy Node.js - main entry point.
// Mirrors net.yacy.yacy (main class) + net.yacy.server.serverCore + Jetty12HttpServer.
import express from 'express';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';

import { getConfig } from './config/configManager.js';
import { getServerSwitch } from './core/serverSwitch.js';
import { initLog, getLog, ConcurrentLog } from './log/ConcurrentLog.js';
import { getDB, closeDB } from './db/database.js';
import { getSwitchboard } from './core/Switchboard.js';
import { authMiddleware } from './auth/authMiddleware.js';
import { getAuth } from './auth/AuthService.js';
import { setupApiRoutes } from './api/apiRoutes.js';
import { buildServletRegistry, resolveTemplateName } from './servlets/servletsIndex.js';
import { ensureDefaultDictionary } from './data/DictionaryLoader.js';
import { getMCPServer } from './mcp/mcpServer.js';
import { getSolrAPI } from './solr/solrApi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, '..');

// ---- Init config & log ----
const config = getConfig();
const sb = getServerSwitch();
initLog();

// Banner
const version = sb.getConfig('app.version', '2.0.0');
const banner = `
================================================================================
  YaCy Node.js Edition - ${version}
  A P2P decentralized search engine
================================================================================
  Backend:   http://localhost:${sb.getInt('port', 8090)}
  Admin:     ${sb.getConfig('admin.account.username', 'admin')} / ${sb.getConfig('admin.account.password', 'yacy')}
  Data dir:  ${config.dataDir}
  Logs dir:  ${config.logsDir}
================================================================================
`;
console.log(banner);
ConcurrentLog.config('STARTUP', `YaCy Node v${version} starting...`);

// Init database
getDB();
ensureDefaultDictionary();

// Init switchboard
const switchboard = getSwitchboard();
await switchboard.start();

// ---- Express app ----
const app = express();

// Trust first proxy
app.set('trust proxy', 'loopback');

// CORS
app.use(cors({
    origin: sb.getConfig('api.cors.origins', '*').split(','),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-YaCy-Token']
}));

// Helmet (allow inline scripts for legacy templates)
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false
}));

// Compression
app.use(compression());

// Body parsers
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(cookieParser());

// Morgan logging (dev)
if (sb.getConfig('log.level', 'info') === 'debug') {
    app.use(morgan('dev'));
}

// Static files - serve React build or original htroot as fallback
const frontendDist = path.resolve(BACKEND_ROOT, '..', 'frontend', 'dist');
const hasFrontendBuild = fs.existsSync(frontendDist);
if (hasFrontendBuild) {
    app.use(express.static(frontendDist, { maxAge: '1d' }));
}
app.use('/htroot', express.static(path.join(BACKEND_ROOT, 'htroot'), { maxAge: '1d' }));
app.use('/env', express.static(path.join(BACKEND_ROOT, 'htroot', 'env'), { maxAge: '1d' }));
app.use('/js', express.static(path.join(BACKEND_ROOT, 'htroot', 'js'), { maxAge: '1d' }));
app.use('/jquery', express.static(path.join(BACKEND_ROOT, 'htroot', 'jquery'), { maxAge: '1d' }));
app.use('/p2p', express.static(path.join(BACKEND_ROOT, 'htroot', 'p2p'), { maxAge: '1d' }));
app.use('/portalsearch', express.static(path.join(BACKEND_ROOT, 'htroot', 'portalsearch'), { maxAge: '1d' }));
app.use('/processing', express.static(path.join(BACKEND_ROOT, 'htroot', 'processing'), { maxAge: '1d' }));
app.use('/legacy', express.static(path.join(BACKEND_ROOT, 'htroot'), { maxAge: '1d' }));
// Legacy /api/* XML endpoints (overlaid on top of setupApiRoutes; if no JSON route
// matches, fall back to the static file under htroot/api)
app.use('/api', express.static(path.join(BACKEND_ROOT, 'htroot', 'api'), { fallthrough: true, redirect: false, maxAge: '1d' }));
app.use('/api/static', express.static(path.join(BACKEND_ROOT, 'data'), { maxAge: '1d' }));

// ---- Auth ----
app.use(authMiddleware);

// ---- API routes (highest priority) ----
setupApiRoutes(app);

// ---- Solr / MCP ----
app.get('/solr', (req, res) => res.json(getSolrAPI().schema()));

// ---- Frontend React (SPA fallback) ----
if (hasFrontendBuild) {
    app.get('/', (req, res, next) => {
        // If no Accept: text/html, fall through to servlet
        if (!(req.headers.accept || '').includes('text/html')) return next();
        // Send React index.html
        res.sendFile(path.join(frontendDist, 'index.html'));
    });
}

// ---- YaCy servlet router ----
// All non-API routes go through the servlet registry. We only exclude the
// actual API/mcp/solr prefixes that include a slash after the segment, so
// that legacy URLs and the React SPA paths still flow through.
const handlers = buildServletRegistry();

app.all(/^\/(?!api\/|solr\/|mcp\/|env\/|js\/|jquery\/|p2p\/|portalsearch\/|processing\/|legacy\/|htroot\/|proxy$|static\/|assets\/)/, async (req, res, next) => {
    const urlPath = req.path;
    // Try exact match first
    let handler = handlers.get(urlPath);
    if (!handler) {
        // Try matching last segment
        const lastSegment = '/' + urlPath.split('/').pop();
        handler = handlers.get(lastSegment);
    }
    if (!handler) {
        // Default: try to find a handler for the htroot template
        const tplName = path.basename(urlPath);
        if (handlers.has('/' + tplName)) handler = handlers.get('/' + tplName);
    }
    if (handler) {
        try {
            await handler(req, res);
        } catch (e) {
            ConcurrentLog.exception('SERVLET', `Error handling ${urlPath}: ${e.message}`, e);
            res.status(500).type('text/plain').send(`Error: ${e.message}`);
        }
        return;
    }
    // Try to serve a static file from htroot
    const filePath = path.join(BACKEND_ROOT, 'htroot', urlPath);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return res.sendFile(filePath);
    }
    if (hasFrontendBuild) {
        // SPA fallback
        return res.sendFile(path.join(frontendDist, 'index.html'));
    }
    res.status(404).type('text/plain').send(`Not found: ${urlPath}`);
});

// ---- 404 ----
app.use((req, res) => {
    res.status(404).type('text/plain').send(`Not found: ${req.path}`);
});

// ---- Error handler ----
app.use((err, req, res, next) => {
    ConcurrentLog.exception('HTTP', `Error: ${err.message}`, err);
    res.status(500).type('text/plain').send(`Internal Server Error: ${err.message}`);
});

// ---- HTTP + WebSocket server ----
const port = sb.getInt('port', 8090);
const host = sb.getConfig('host', '0.0.0.0');
const server = http.createServer(app);

// WebSocket for real-time stats
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
    const sendStats = async () => {
        try {
            const status = getSwitchboard().status();
            const ws_status = { type: 'status', payload: status };
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(ws_status));
        } catch (_) { /* ignore */ }
    };
    sendStats();
    const interval = setInterval(sendStats, 5000);
    ws.on('close', () => clearInterval(interval));
    ws.on('message', (msg) => {
        try {
            const data = JSON.parse(msg.toString());
            if (data.type === 'ping') {
                ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
            }
        } catch (_) { /* ignore */ }
    });
});

// ---- Listen ----
server.listen(port, host, () => {
    ConcurrentLog.config('STARTUP', `HTTP server listening on http://${host}:${port}`);
    ConcurrentLog.config('STARTUP', `WebSocket on ws://${host}:${port}/ws`);
    ConcurrentLog.config('STARTUP', `Solr API at http://${host}:${port}/solr/select`);
    ConcurrentLog.config('STARTUP', `MCP at http://${host}:${port}/mcp`);
});

// ---- Shutdown ----
const shutdown = async (signal) => {
    ConcurrentLog.config('SHUTDOWN', `Received ${signal}, shutting down...`);
    try {
        await switchboard.shutdown();
    } catch (_) { /* ignore */ }
    try { closeDB(); } catch (_) { /* ignore */ }
    try { server.close(); } catch (_) { /* ignore */ }
    process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
    ConcurrentLog.exception('UNCAUGHT', err.message, err);
});
process.on('unhandledRejection', (reason) => {
    ConcurrentLog.exception('UNHANDLED', String(reason));
});

export { app, server };
