// scripts/native-binding-support.js
// Shared plumbing for build-mac-native.js / build-windows-native.js.
//
// Both platform scripts do the same four things, and both used to do them
// with the version and the ABI typed in as literals. That is a silent
// failure mode, and it has actually fired:
//
//   * backend/package.json moved to better-sqlite3 ^13.0.3 while these
//     scripts still asked for 11.10.0. The 13.0.3 JS layer called an
//     addon that 11.10.0 never had (`addon.initialize is not a function`),
//     so a correctly-ABI'd binary was useless anyway.
//   * better-sqlite3 13.x also ships its own `prebuilds/<platform>-<arch>.node`
//     and `lib/binding.js` prefers it over `build/Release/`. So even a
//     correct binary in `build/Release` is never loaded — the tarball
//     binary wins, it is compiled for plain Node, and it took the app down
//     with SIGSEGV at startup rather than a catchable error.
//   * 13.x pins `NAPI_VERSION=10` and `engines.node >= 22`, while
//     Electron 32.3.3 embeds Node 20.18.1, which tops out at Node-API
//     version 9. Loading a version-10 module into a version-9 runtime is
//     undefined behaviour, hence the segfault instead of a diagnostic.
//
// So: resolve the version from what is actually installed, resolve the ABI
// by asking a real Electron binary, refuse to build if something would
// shadow `build/Release`, and prove the result loads before shipping it.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT = path.resolve(__dirname, '..');

const BINDING_REL = path.join('node_modules', 'better-sqlite3');
export const BINDING_DIR = path.join(ROOT, 'backend', BINDING_REL);
export const RELEASE_DIR = path.join(BINDING_DIR, 'build', 'Release');
export const META_PATH = path.join(RELEASE_DIR, '.forge-meta');
export const NODE_PATH = path.join(RELEASE_DIR, 'better_sqlite3.node');

/** Version of better-sqlite3 npm actually installed under backend/. */
export function installedVersion() {
    const pkg = path.join(BINDING_DIR, 'package.json');
    if (!fs.existsSync(pkg)) {
        throw new Error(
            `${pkg} is missing — run "npm install" in backend/ before packaging.`);
    }
    return JSON.parse(fs.readFileSync(pkg, 'utf8')).version;
}

/**
 * The Electron version the project pins, and the binary that can answer
 * questions about it. `electron-builder` needs this installed anyway, so
 * a missing binary means the build is already doomed — say so here rather
 * than falling back to a guessed ABI, which is the bug all over again.
 */
export function electronBinary() {
    const name = process.platform === 'win32' ? 'electron.exe' : 'electron';
    const pkgJson = path.join(ROOT, 'node_modules', 'electron', 'package.json');
    if (!fs.existsSync(pkgJson)) {
        throw new Error('electron is not installed — run "npm install" at the repo root first.');
    }
    const version = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version;
    const dist = path.join(ROOT, 'node_modules', 'electron', 'dist');
    const candidates = process.platform === 'darwin'
        ? [path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron')]
        : [path.join(dist, name)];
    const found = candidates.find((p) => fs.existsSync(p));
    if (!found) {
        throw new Error(
            `Electron ${version} is declared but its binary is not on disk (${candidates[0]}). `
            + 'Run "npm install" at the repo root, or "node node_modules/electron/install.js".');
    }
    return { version, bin: found };
}

/** NODE_MODULE_VERSION of the pinned Electron, read from the binary itself. */
export function electronAbi() {
    const { version, bin } = electronBinary();
    const r = spawnSync(bin, ['-p', 'process.versions.modules'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        timeout: 60000,
    });
    if (r.status !== 0) {
        throw new Error(
            `could not read NODE_MODULE_VERSION from Electron ${version} `
            + `(exit ${r.status} ${r.signal || ''}): ${(r.stderr || '').trim()}`);
    }
    const abi = parseInt((r.stdout || '').trim(), 10);
    if (!Number.isInteger(abi)) {
        throw new Error(`Electron ${version} reported NODE_MODULE_VERSION "${r.stdout}"`);
    }
    return { electron: version, abi };
}

/**
 * better-sqlite3 >= 13 resolves its addon through lib/binding.js, which
 * returns prebuilds/<platform>-<arch>.node whenever that file exists and
 * only falls back to build/Release when it does not. Those tarball
 * binaries are built for plain Node, so leaving them in place makes the
 * binary this script just installed dead code.
 *
 * Deleting the directory is deliberate: the point of this script is to
 * leave backend/ holding exactly one binding, the Electron-ABI one. The
 * other platforms' copies are unreachable anyway — getPrebuildPath() keys
 * on process.platform — and they are ~13 MB of installer weight.
 */
export function clearShadowingPrebuilds() {
    const dir = path.join(BINDING_DIR, 'prebuilds');
    if (!fs.existsSync(dir)) return null;
    const bindingJs = path.join(BINDING_DIR, 'lib', 'binding.js');
    if (!fs.existsSync(bindingJs)) {
        // 12.x and earlier never look at prebuilds/, so these are inert.
        return null;
    }
    const removed = fs.readdirSync(dir).length;
    fs.rmSync(dir, { recursive: true, force: true });
    return removed;
}

export function downloadPrebuild(url, dest) {
    // --http1.1 is not optional in practice. GitHub's release CDN answers
    // on HTTP/2, and through some networks (including a sandboxed proxy)
    // that connection dies mid-transfer with
    // "curl: (16) Error in the HTTP2 framing layer" — a truncated file that
    // -f happily reports as success until tar refuses it. HTTP/1.1 with
    // retries turns a flaky fetch into a slow one.
    const r = spawnSync('curl', [
        '--http1.1', '-fSL',
        '--retry', '3', '--retry-delay', '2', '--retry-connrefused',
        '-o', dest, url,
    ], { stdio: 'inherit' });
    return r.status === 0;
}

export function untar(src, destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    const r = spawnSync('tar', ['-xzf', src, '-C', destDir], { stdio: 'inherit' });
    return r.status === 0;
}

const RELAUNCH_GUARD = 'YACY_NATIVE_RELAUNCH';

/** NODE_MODULE_VERSION the installed binding was built for, or null. */
function bindingAbi() {
    if (!fs.existsSync(META_PATH)) return null;
    const m = /--(\d+)$/.exec(fs.readFileSync(META_PATH, 'utf8').trim());
    return m ? parseInt(m[1], 10) : null;
}

/**
 * Re-exec the calling script under the same Electron the app ships with,
 * but only when this interpreter cannot load the binding the app will load.
 *
 * `build/Release/better_sqlite3.node` is one file with one ABI, and two
 * runtimes want it: the app (Electron, NODE_MODULE_VERSION 128) and
 * whatever `node` is on PATH (a different number, and it moves). Any check
 * that opens a real database is therefore runnable under only one of them
 * at a time. Silently skipping those checks is the tempting fix and it is
 * the wrong one -- a suite that stops exercising the schema stops
 * guarding it, and nothing announces that.
 *
 * `.forge-meta` is the honest arbiter: the build scripts write it at the
 * moment they install a binding, so it records what is actually on disk
 * rather than what some table says should be there. If it is missing the
 * binding came straight from npm, so let the script run and report the
 * real dlopen error instead of guessing which runtime to pick.
 */
export function relaunchUnderBindingRuntime(scriptUrl) {
    if (process.env[RELAUNCH_GUARD] || process.versions.electron) return false;

    const abi = parseInt(process.versions.modules, 10);
    const want = bindingAbi();
    if (want === null || want === abi) return false;

    const { version, bin } = electronBinary();
    const rel = path.relative(ROOT, fileURLToPath(scriptUrl));
    console.log(
        `[native-binding] the installed binding is ABI ${want} (Electron ${version}), `
        + `but node ${process.versions.node} is ABI ${abi}. `
        + `Re-running ${rel} under Electron so it tests the binding the app loads.`);
    const r = spawnSync(bin, [fileURLToPath(scriptUrl), ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            [RELAUNCH_GUARD]: '1',
        },
    });
    process.exit(r.status === null ? 1 : r.status);
}

export function installBinding(src, { arch, abi }) {
    fs.mkdirSync(RELEASE_DIR, { recursive: true });
    fs.copyFileSync(src, NODE_PATH);
    fs.writeFileSync(META_PATH, `${arch}--${abi}`);
}

export function tempDir(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `better-sqlite3-${tag}-`));
}

/**
 * Load the binding the way the app will — through the packaged Electron,
 * as a real Electron — and run a statement through it.
 *
 * `require` alone is not a sufficient check. An ABI mismatch only fails
 * once Node validates NODE_MODULE_VERSION, and a Node-API version that the
 * runtime does not implement fails *inside* module registration, where the
 * only symptom is a segfault. Querying sqlite_version() also proves the
 * addon is callable, which catches the "right ABI, wrong major version"
 * case that loads cleanly and then dies on a missing method.
 */
export function smokeTest(log) {
    const { bin } = electronBinary();
    const code = `
        const Database = require(${JSON.stringify(BINDING_DIR)});
        const db = new Database(':memory:');
        const row = db.prepare('select sqlite_version() as v').get();
        db.close();
        process.stdout.write(JSON.stringify(row));
    `;
    const r = spawnSync(bin, ['-e', code], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        timeout: 120000,
    });
    if (r.status !== 0) {
        throw new Error(
            `the freshly installed binding does not load in Electron `
            + `(exit ${r.status}, signal ${r.signal || 'none'}).\n`
            + (r.stderr || '').trim()
            + (r.signal ? '\nIt segfaulted. That is the Node-API-version-too-new '
                + 'failure: the binding was built against a Node-API level this '
                + 'Electron does not implement.' : ''));
    }
    const sqlite = JSON.parse((r.stdout || '').trim()).v;
    log(`Binding loads in Electron and answers queries (SQLite ${sqlite}).`);
    return sqlite;
}
