// src/index.js
// YaCy Node.js - main entry point.
// Mirrors net.yacy.yacy (main class) + net.yacy.server.serverCore + Jetty12HttpServer.
//
// This file is intentionally structured so it can be used two ways:
//   1. Standalone (`node src/index.js`) — registers signal handlers and
//      writes a banner to stdout.
//   2. Embedded (Electron / tests) — calls `startServer({...})` and never
//      touches process lifecycle, so the parent can control shutdown.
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

/**
 * Boot the YaCy Node backend. Both the standalone CLI and the Electron
 * main process go through this function — only the lifecycle wrapping
 * (signal handlers, banner printing, port conflicts, default host) differs.
 *
 * @param {object} [opts]
 * @param {string} [opts.dataHome]  override configManager.dataHome (sqlite, logs, settings).
 * @param {string} [opts.appHome]   override configManager.appHome (defaults, htroot).
 * @param {number} [opts.port]      preferred port; will probe +1 on EADDRINUSE.
 * @param {string} [opts.host]      bind host; defaults to '127.0.0.1' when embedded.
 * @returns {Promise<{ port:number, host:string, app:Function, server:http.Server, close: () => Promise<void> }>}
 */
export async function startServer(opts = {}) {
    // Build config (with overrides for portable/Electron scenarios).
    const config = getConfig(opts.dataHome, opts.appHome);
    const sb = getServerSwitch();
    initLog();

    // Initialise data layer.
    getDB();
    ensureDefaultDictionary();

    // Init switchboard.
    const switchboard = getSwitchboard();
    await switchboard.start();

    // Kick off the periodic bootstrap that pulls a few public RSS feeds
    // and queues crawls for their URLs. This way the local index has
    // something real to search even on a fresh install.
    const { startBootstrap, stopBootstrap } = await import('./crawler/BootstrapCrawl.js');
    if (sb.getConfig('bootstrap.enabled', 'true') !== 'false') {
        startBootstrap();
    }

    // Auto-discovery: sitemap.xml probing + LAN scan (opt-in) + scheduled
    // re-crawl of URLs we already know about. This is what makes YaCy
    // Node behave like a Googlebot on an office network — once the user
    // has indexed *any* page, the system keeps it fresh and finds
    // siblings automatically.
    const { startAutoDiscovery, stopAutoDiscovery, autoDiscoveryStatus } = await import('./crawler/AutoDiscovery.js');
    if (sb.getConfig('autodiscovery.enabled', 'true') !== 'false') {
        startAutoDiscovery({
            sitemapRoots: (sb.getConfig('autodiscovery.sitemapRoots', '') || '')
                .split(',').map(s => s.trim()).filter(Boolean),
            enableLan: sb.getConfig('autodiscovery.lanProbe', 'false') === 'true',
            enableRecrawl: sb.getConfig('autodiscovery.recrawl', 'true') !== 'false'
        });
    }
    // Stash a stop hook so the Electron main process can call it on
    // app quit — without this the auto-discovery timer keeps the
    // Node event loop alive and prevents a clean shutdown.
    process.once('yacy:shutdown', () => {
        try { stopAutoDiscovery(); } catch (_) { /* ignore */ }
        try { stopBootstrap(); } catch (_) { /* ignore */ }
    });

    // ---- Express app ----
    const app = express();
    app.set('trust proxy', 'loopback');

    app.use(cors({
        origin: sb.getConfig('api.cors.origins', '*').split(','),
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-YaCy-Token']
    }));

    app.use(helmet({
        contentSecurityPolicy: false,
        crossOriginEmbedderPolicy: false,
        crossOriginOpenerPolicy: false,
        crossOriginResourcePolicy: false
    }));
    app.use(compression());
    app.use(express.json({ limit: '20mb' }));
    app.use(express.urlencoded({ extended: true, limit: '20mb' }));
    app.use(cookieParser());

    if (sb.getConfig('log.level', 'info') === 'debug') {
        app.use(morgan('dev'));
    }

    // Static files — serve React build or original htroot as fallback.
    // In Electron the React build lives in resources/app/frontend/dist.
    //
    // Cache policy matters here: index.html is the SPA entry and always
    // references hashed asset filenames (index-BIXUA1ye.js). If the browser
    // caches index.html itself, upgrading the app leaves the WebView pinned
    // to the previous build's asset hashes and the user sees stale UI even
    // though the backend is serving new files. Assets under /assets/ are
    // content-hashed by Vite and safe to cache for a year; every other
    // response (index.html, htroot templates, favicon) must be revalidated
    // so an app upgrade is picked up on the next load.
    const frontendDist = path.resolve(BACKEND_ROOT, '..', 'frontend', 'dist');
    const hasFrontendBuild = fs.existsSync(frontendDist);
    if (hasFrontendBuild) {
        app.use(express.static(frontendDist, {
            setHeaders: (res, filePath) => {
                if (/[\\/]assets[\\/][^\\/]+\.[0-9a-zA-Z]{6,}\.(js|css|woff2?|png|jpg|jpeg|svg|webp)$/.test(filePath)) {
                    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                } else {
                    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                    res.setHeader('Pragma', 'no-cache');
                    res.setHeader('Expires', '0');
                }
            },
        }));
    }
    app.use('/htroot', express.static(path.join(BACKEND_ROOT, 'htroot'), { maxAge: '1d' }));
    app.use('/env', express.static(path.join(BACKEND_ROOT, 'htroot', 'env'), { maxAge: '1d' }));
    app.use('/js', express.static(path.join(BACKEND_ROOT, 'htroot', 'js'), { maxAge: '1d' }));
    app.use('/jquery', express.static(path.join(BACKEND_ROOT, 'htroot', 'jquery'), { maxAge: '1d' }));
    app.use('/p2p', express.static(path.join(BACKEND_ROOT, 'htroot', 'p2p'), { maxAge: '1d' }));
    app.use('/portalsearch', express.static(path.join(BACKEND_ROOT, 'htroot', 'portalsearch'), { maxAge: '1d' }));
    app.use('/processing', express.static(path.join(BACKEND_ROOT, 'htroot', 'processing'), { maxAge: '1d' }));
    app.use('/legacy', express.static(path.join(BACKEND_ROOT, 'htroot'), { maxAge: '1d' }));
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
            // Electron's BrowserWindow sends `Accept: */*` for the initial
            // navigation, so the previous `.includes('text/html')` check
            // bypassed this handler and the request fell through to the
            // YaCy servlet router which serves the legacy hroot/index.html
            // template — leaving the React app invisible. Use Express's
            // `accepts()` helper which correctly recognises `*/*` as
            // willing to take any content type (including HTML).
            if (!req.accepts('html')) return next();
            res.sendFile(path.join(frontendDist, 'index.html'));
        });
    }

    // ---- YaCy servlet router ----
    const handlers = buildServletRegistry();
    app.all(/^\/(?!api\/|solr\/|mcp\/|env\/|js\/|jquery\/|p2p\/|portalsearch\/|processing\/|legacy\/|htroot\/|proxy$|static\/|assets\/)/, async (req, res, next) => {
        const urlPath = req.path;
        let handler = handlers.get(urlPath);
        if (!handler) {
            const lastSegment = '/' + urlPath.split('/').pop();
            handler = handlers.get(lastSegment);
        }
        if (!handler) {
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
        const filePath = path.join(BACKEND_ROOT, 'htroot', urlPath);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            return res.sendFile(filePath);
        }
        if (hasFrontendBuild) {
            return res.sendFile(path.join(frontendDist, 'index.html'));
        }
        res.status(404).type('text/plain').send(`Not found: ${urlPath}`);
    });

    app.use((req, res) => {
        res.status(404).type('text/plain').send(`Not found: ${req.path}`);
    });
    app.use((err, req, res, next) => {
        ConcurrentLog.exception('HTTP', `Error: ${err.message}`, err);
        res.status(500).type('text/plain').send(`Internal Server Error: ${err.message}`);
    });

    // ---- HTTP + WebSocket server ----
    const preferredPort = opts.port ?? sb.getInt('port', 8090);
    // When embedded (Electron), default to loopback so we don't accidentally
    // expose the local index to the LAN. Standalone CLI keeps 0.0.0.0 unless
    // the user is on Windows + Electron where 127.0.0.1 is also fine.
    const host = opts.host ?? (process.env.YACY_ELECTRON === '1' ? '127.0.0.1' : sb.getConfig('host', '0.0.0.0'));
    const server = http.createServer(app);

    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (ws) => {
        const sendStats = async () => {
            try {
                const status = getSwitchboard().status();
                if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'status', payload: status }));
            } catch (_) { /* ignore */ }
        };
        sendStats();
        const interval = setInterval(sendStats, 5000);
        ws.on('close', () => clearInterval(interval));
        ws.on('message', (msg) => {
            try {
                const data = JSON.parse(msg.toString());
                if (data.type === 'ping') ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
            } catch (_) { /* ignore */ }
        });
    });

    // Probe up to 10 ports if the preferred one is busy. This keeps the
    // Electron wrapper resilient on machines where YaCy is already running
    // under a different launcher.
    const MAX_PORT_PROBES = 10;
    let boundPort = preferredPort;
    await new Promise((resolveListen, rejectListen) => {
        const tryListen = (p) => {
            server.once('error', (err) => {
                if (err && err.code === 'EADDRINUSE' && p - preferredPort < MAX_PORT_PROBES) {
                    ConcurrentLog.config('STARTUP', `Port ${p} busy, trying ${p + 1}`);
                    tryListen(p + 1);
                } else {
                    rejectListen(err);
                }
            });
            server.once('listening', () => {
                boundPort = p;
                resolveListen();
            });
            server.listen(p, host);
        };
        tryListen(preferredPort);
    });

    ConcurrentLog.config('STARTUP', `HTTP server listening on http://${host}:${boundPort}`);
    ConcurrentLog.config('STARTUP', `WebSocket on ws://${host}:${boundPort}/ws`);
    ConcurrentLog.config('STARTUP', `Solr API at http://${host}:${boundPort}/solr/select`);
    ConcurrentLog.config('STARTUP', `MCP at http://${host}:${boundPort}/mcp`);

    const close = async () => {
        try { stopBootstrap(); } catch (_) { /* ignore */ }
        try { await switchboard.shutdown(); } catch (_) { /* ignore */ }
        try { closeDB(); } catch (_) { /* ignore */ }
        await new Promise((r) => server.close(() => r()));
        try { await new Promise((r) => wss.close(() => r())); } catch (_) { /* ignore */ }
    };

    return { port: boundPort, host, app, server, close };
}

// ---- Standalone CLI entry ----
// Detect "called directly" via import.meta.url === path-to-file. When the
// Electron main process imports this file it gets only the `startServer`
// export — the bottom block never runs.
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (invokedDirectly) {
    const sb = getServerSwitch();
    const config = getConfig();
    const version = sb.getConfig('app.version', '2.0.0');
    // Inspect existing data dir so the banner can tell the user
    // whether a previous install's data was found, an empty
    // directory was created, or whether data is being migrated from
    // a legacy location (e.g. /usr/share/YaCy on Linux, or the
    // git checkout's backend/data on a dev machine).
    let existingData = false;
    try {
        const dbPath = path.join(config.dataDir, 'INDEX', 'yacy-index.db');
        existingData = fs.existsSync(dbPath);
    } catch (_) { /* ignore */ }
    const dataNote = existingData
        ? '   (existing index found — data preserved across reinstall)'
        : '   (no existing index — fresh install)';
    const banner = `
================================================================================
  YaCy Node.js Edition - ${version}
  A P2P decentralized search engine
================================================================================
  Backend:   http://localhost:${sb.getInt('port', 8090)}
  Admin:     ${sb.getConfig('admin.account.username', 'admin')} / ${sb.getConfig('admin.account.password', 'yacy')}
  Data dir:  ${config.dataDir}${dataNote}
  Logs dir:  ${config.logsDir}
================================================================================
  NOTE: your data (index, accounts, crawls) lives in the Data dir above.
  It is NOT inside the application bundle and survives reinstalls.
  Open the "Open data folder" menu item to inspect it.
================================================================================
`;
    console.log(banner);

    let serverHandle;
    startServer().then((h) => {
        serverHandle = h;
        console.log(`YaCy Node ready at http://${h.host}:${h.port}`);
    }).catch((err) => {
        console.error('Failed to start YaCy Node:', err);
        process.exit(1);
    });

    const shutdown = async (signal) => {
        ConcurrentLog.config('SHUTDOWN', `Received ${signal}, shutting down...`);
        try { await serverHandle?.close(); } catch (_) { /* ignore */ }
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
}