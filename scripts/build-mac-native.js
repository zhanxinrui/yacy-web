// scripts/build-mac-native.js
// Replace the host-architecture better-sqlite3 native binding with the
// macOS prebuild that matches Electron's NODE_MODULE_VERSION, so a
// .dmg built on macOS ships with a working ABI.
//
// The better-sqlite3 version comes from what npm installed and the ABI is
// read from the pinned Electron binary, so neither can drift away from
// what the app will actually load. See native-binding-support.js for why
// hardcoding either of them is how this shipped a segfaulting app once.
//
// better-sqlite3 publishes matching prebuilts at:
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
import {
    BINDING_DIR, META_PATH, NODE_PATH,
    clearShadowingPrebuilds, downloadPrebuild, electronAbi, installBinding,
    installedVersion, smokeTest, tempDir, untar,
} from './native-binding-support.js';

const PLATFORM = 'darwin';
// Default to the host arch (most macs are arm64 since 2020); allow
// override via env so CI runners can pin Intel builds.
const ARCH = process.env.ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');

function log(...args) { console.log('[build-mac-native]', ...args); }

function main() {
    const version = installedVersion();
    const { electron, abi } = electronAbi();
    const url = `https://github.com/WiseLibs/better-sqlite3/releases/download/v${version}/better-sqlite3-v${version}-electron-v${abi}-${PLATFORM}-${ARCH}.tar.gz`;

    log(`Target: better-sqlite3 v${version} electron-v${abi} ${PLATFORM}-${ARCH} (Electron ${electron})`);

    const shadowed = clearShadowingPrebuilds();
    if (shadowed) {
        log(`Removed ${shadowed} file(s) from prebuilds/ — better-sqlite3 >= 13 prefers `
            + 'them over build/Release, and the ones npm ships target plain Node.');
    }

    log(`Downloading ${url}`);
    const tmp = tempDir('mac');
    const tarPath = path.join(tmp, 'prebuild.tar.gz');
    if (!downloadPrebuild(url, tarPath)) {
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

    installBinding(src, { arch: ARCH, abi });
    log(`Installed ${NODE_PATH}`);
    log(`Wrote ${META_PATH}: ${ARCH}--${abi}`);

    // Only the host's own binding can be exercised here; a Windows build
    // produced on macOS has no way to be loaded by this machine.
    if (ARCH === (process.arch === 'arm64' ? 'arm64' : 'x64')) {
        smokeTest(log);
    } else {
        log(`Skipping the load test: ARCH=${ARCH} does not match this ${process.arch} host.`);
    }

    spawnSync('rm', ['-rf', tmp]);
    log(`better-sqlite3 under ${BINDING_DIR} now holds exactly one binding.`);
    log('Done.');
}

main();
