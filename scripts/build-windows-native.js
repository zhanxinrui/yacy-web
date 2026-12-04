// scripts/build-windows-native.js
// Replace the host-architecture better-sqlite3 native binding with the
// Windows prebuild that matches Electron's NODE_MODULE_VERSION, so a
// Windows installer built on macOS ships with a working ABI.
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
// We pull the win32-x64 variant and drop the resulting .node into the
// `build/Release` folder electron-builder later copies into the installer.
//
// NOTE: this replaces the binding in the working tree, so afterwards the
// local `npm run dev:backend` cannot open a database — the .node is a PE
// image. Run `node scripts/build-mac-native.js` to put the host binding
// back when you are done packaging.
//
// Run via:
//   node scripts/build-windows-native.js
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
    META_PATH, NODE_PATH,
    clearShadowingPrebuilds, downloadPrebuild, electronAbi, installBinding,
    installedVersion, tempDir, untar,
} from './native-binding-support.js';

const PLATFORM = 'win32';
const ARCH = 'x64';

function log(...args) { console.log('[build-windows-native]', ...args); }

/**
 * A PE image starts with "MZ". Cheap, and it catches the failure that
 * actually bites: a download that 404s into an HTML error page, or a
 * mistaken URL that quietly serves a macOS binary. The real load test
 * cannot run here — a Windows .node will not load on the macOS host that
 * builds the installer — so this stands in for it.
 */
function assertPeImage(file) {
    const fd = fs.openSync(file, 'r');
    const magic = Buffer.alloc(2);
    fs.readSync(fd, magic, 0, 2, 0);
    fs.closeSync(fd);
    if (magic.toString('latin1') !== 'MZ') {
        throw new Error(
            `${file} is not a Windows binary (magic ${JSON.stringify(magic.toString('latin1'))}, `
            + 'expected "MZ"). Refusing to stage it.');
    }
}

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
    const tmp = tempDir('win');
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
    assertPeImage(NODE_PATH);
    log(`Installed ${NODE_PATH} (verified PE)`);
    log(`Wrote ${META_PATH}: ${ARCH}--${abi}`);

    spawnSync('rm', ['-rf', tmp]);
    log('The working tree now holds a Windows binding; run '
        + '"node scripts/build-mac-native.js" to restore the host one.');
    log('Done.');
}

main();
