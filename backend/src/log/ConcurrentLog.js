// src/log/ConcurrentLog.js
// Simple wrapper around pino with YaCy-style config file.
// Mirrors net.yacy.cora.util.ConcurrentLog
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { getServerSwitch } from '../core/serverSwitch.js';

let _logger = null;

function ensureDir(p) {
    try { fs.mkdirSync(p, { recursive: true }); } catch (_) { /* ignore */ }
}

export function initLog() {
    if (_logger) return _logger;
    const sb = getServerSwitch();
    const level = sb.getConfig('log.level', 'info');
    const useConsole = sb.getBoolean('log.console', true);
    const useFile = sb.getBoolean('log.file.enabled', true);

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
        streams.push({
            level,
            stream: pino.destination({ dest: logPath, sync: false, mkdir: true })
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
