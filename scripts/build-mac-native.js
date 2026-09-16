// scripts/build-mac-native.js
// Replace the host-architecture better-sqlite3 native binding with the
// macOS prebuild that matches Electron's NODE_MODULE_VERSION, so a
// .dmg built on macOS ships with a working ABI.
//
// Electron 32 ships with Node 22 + V8 12.8; its NODE_MODULE_VERSION is 128.
// better-sqlite3 publishes a matching prebuilt at:
//
//   https://github.com/WiseLibs/better-sqlite3/releases/download/v<ver>/better-sqlite3-v<ver>-electron-v<ABI>-<plat>-<arch>.tar.gz
//
// We pull the darwin variant matching the host arch and drop the .node
// into build/Release. We deliberately avoid `npm rebuild` here because
// npm rebuild runs node-gyp against the host Node (not Electron), which
// on macOS:
//   1. Tries to compile from source (no host prebuilt for arm64 macOS),
//   2. Often fails on the host's toolchain, and
//   3. When it fails midway, npm leaves the package directory in a
//      half-installed state (LICENSE + build/ + deps/ but no
//      package.json / lib / src). Electron then fails to resolve the
//      module and crashes with ERR_INTERNAL_ASSERTION at
//      legacyMainResolve — a misleading symptom far from the real cause.
//
// Run via:
//   node scripts/build-mac-native.js
//   ARCH=x64 node scripts/build-mac-native.js   # for Intel macs
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const RELEASE_DIR = path.join(ROOT, 'backend', 'node_modules', 'better-sqlite3', 'build', 'Release');
const META_PATH = path.join(RELEASE_DIR, '.forge-meta');

const VERSION = '11.10.0';
const ABI = 128;            // Electron 32 — must match project electron version
const PLATFORM = 'darwin';
// Default to the host arch (most macs are arm64 since 2020); allow
// override via env so CI runners can pin Intel builds.
const ARCH = process.env.ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
const URL = `https://github.com/WiseLibs/better-sqlite3/releases/download/v${VERSION}/better-sqlite3-v${VERSION}-electron-v${ABI}-${PLATFORM}-${ARCH}.tar.gz`;

function log(...args) { console.log('[build-mac-native]', ...args); }

function curl(url, dest) {
    const r = spawnSync('curl', ['-fSL', '-o', dest, url], { stdio: 'inherit' });
    return r.status === 0;
}

function untar(src, destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    const r = spawnSync('tar', ['-xzf', src, '-C', destDir], { stdio: 'inherit' });
    return r.status === 0;
}

function main() {
    log(`Target: better-sqlite3 v${VERSION} electron-v${ABI} ${PLATFORM}-${ARCH}`);
    log(`Downloading ${URL}`);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'better-sqlite3-mac-'));
    const tarPath = path.join(tmp, 'prebuild.tar.gz');
    if (!curl(URL, tarPath)) {
        log('ERROR: prebuild download failed.');
        process.exit(1);
    }
    log(`Downloaded ${(fs.statSync(tarPath).size / 1024).toFixed(1)} KB`);

    if (!untar(tarPath, tmp)) {
        log('ERROR: tar extraction failed.');
        process.exit(1);
    }

    const src = path.join(tmp, 'build', 'Release', 'better_sqlite3.node');
    if (!fs.existsSync(src)) {
        log(`ERROR: expected ${src} not found after extract.`);
        process.exit(1);
    }

    fs.mkdirSync(RELEASE_DIR, { recursive: true });
    fs.copyFileSync(src, path.join(RELEASE_DIR, 'better_sqlite3.node'));
    fs.writeFileSync(META_PATH, `${ARCH}--${ABI}`);
    log(`Installed ${path.join(RELEASE_DIR, 'better_sqlite3.node')}`);
    log(`Wrote ${META_PATH}: ${ARCH}--${ABI}`);

    spawnSync('rm', ['-rf', tmp]);
    log('Done.');
}

main();
