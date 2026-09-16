// src/log/ConcurrentLog.js
// Simple wrapper around pino with YaCy-style config file.
// Mirrors net.yacy.cora.util.ConcurrentLog
//
// File logging is opt-in (log.file.enabled, defaults to false so the
// packaged Electron app doesn't silently grow an unbounded
// <userData>/logs/yacy.log on the user's disk). When enabled, the
// file stream is wrapped in a custom rotating sink so we never
// exceed log.file.maxsize and never keep more than log.file.maxcount
// rotations. Without that, a few crawl runs could push the file
// into the gigabytes.
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { getServerSwitch } from '../core/serverSwitch.js';

let _logger = null;

function ensureDir(p) {
    try { fs.mkdirSync(p, { recursive: true }); } catch (_) { /* ignore */ }
}

// Size-capped file sink. Pino writes JSON lines terminated with '\n';
// we buffer appends and roll the file over when it crosses
// `maxBytes`. Rotated files use `yacy.log.1`, `.2`, ... up to
// `maxCount - 1`. Older entries are discarded.
//
// Sync writes keep the implementation dependency-free and crash-safe
// (worst case we lose the in-flight line, never the whole file).
// The CRAWLER + DISCOVERY hot path emits <10 lines/sec, so this is
// not a bottleneck.
function createRollingFileSink(filePath, maxBytes, maxCount) {
    const dir = path.dirname(filePath);
    ensureDir(dir);

    function currentSize() {
        try { return fs.statSync(filePath).size; } catch (_) { return 0; }
    }

    function rotate() {
        // Drop the oldest beyond maxCount - 1. Walk from the highest
        // suffix down so each unlink + rename is independent.
        const last = maxCount - 1;
        const oldest = path.join(dir, `yacy.log.${last}`);
        try { fs.unlinkSync(oldest); } catch (_) { /* didn't exist */ }
        for (let i = last - 1; i >= 1; i--) {
            const src = path.join(dir, `yacy.log.${i}`);
            const dst = path.join(dir, `yacy.log.${i + 1}`);
            try {
                fs.renameSync(src, dst);
            } catch (_) { /* gap; ignore */ }
        }
        try {
            fs.renameSync(filePath, path.join(dir, 'yacy.log.1'));
        } catch (_) { /* fresh file; nothing to rotate */ }
    }

    function write(msg) {
        // Pino's JSON lines already end in '\n'; don't double-strip.
        if (currentSize() + msg.length > maxBytes) {
            rotate();
        }
        try { fs.appendFileSync(filePath, msg); } catch (_) { /* ignore */ }
    }

    return { write };
}

export function initLog() {
    if (_logger) return _logger;
    const sb = getServerSwitch();
    const level = sb.getConfig('log.level', 'info');
    const useConsole = sb.getBoolean('log.console', false);
    const useFile = sb.getBoolean('log.file.enabled', false);
    const maxBytes = Math.max(1024 * 1024,
        parseInt(sb.getConfig('log.file.maxsize', '5242880'), 10) || 5242880);
    const maxCount = Math.max(1,
        parseInt(sb.getConfig('log.file.maxcount', '3'), 10) || 3);

    const streams = [];
    if (useConsole) {
        streams.push({
            level,
            stream: pino.transport({
                target: 'pino-pretty',
                options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' }
            })
        });
    }
    if (useFile) {
        ensureDir(sb.logsDir);
        const logPath = path.join(sb.logsDir, 'yacy.log');
        // Inject a tiny proxy between pino's multistream and our sink
        // so the sink object matches pino's expected { write } shape.
        const sink = createRollingFileSink(logPath, maxBytes, maxCount);
        streams.push({
            level,
            stream: {
                write: (s) => sink.write(s)
            }
        });
    }

    _logger = pino({ level }, pino.multistream(streams));
    return _logger;
}

export function getLog() {
    if (!_logger) initLog();
    return _logger;
}

// Convenience helpers
export const log = {
    debug: (...args) => getLog().debug(...args),
    info: (...args) => getLog().info(...args),
    warn: (...args) => getLog().warn(...args),
    error: (...args) => getLog().error(...args),
    fatal: (...args) => getLog().fatal(...args)
};

export const ConcurrentLog = {
    config: (cls, msg) => log.info(`[${cls}] ${msg}`),
    info: (cls, msg) => log.info(`[${cls}] ${msg}`),
    warn: (cls, msg) => log.warn(`[${cls}] ${msg}`),
    severe: (cls, msg) => log.error(`[${cls}] ${msg}`),
    fine: (cls, msg) => log.debug(`[${cls}] ${msg}`),
    exception: (cls, msg, e) => log.error({ err: e }, `[${cls}] ${msg}`)
};
