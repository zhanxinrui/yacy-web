// scripts/rebuild-native.js
// Rebuild native modules (currently only `better-sqlite3`) against the
// Node ABI that Electron ships with. Without this, the app installs
// prebuilt bindings for the host Node runtime and Electron crashes on
// startup with "invalid ELF header" / "wrong NODE_MODULE_VERSION".
//
// Usage:
//   node scripts/rebuild-native.js
//
// Behind the scenes this calls `@electron/rebuild` with the same args
// we use during `electron-builder install-app-deps`, but reports each
// module's outcome so a CI pipeline can fail loudly.
import { spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');

// Detect which native modules need rebuilding. Keep this list small —
// adding a package here forces a rebuild on every install.
const NATIVE_MODULES = [
    { name: 'better-sqlite3', dir: BACKEND, reason: 'sqlite native binding' }
];

function log(...args) { console.log('[rebuild-native]', ...args); }

function electronVersion() {
    // Read the electron version pinned in devDependencies of the root
    // package.json. If we can't find it, fall back to whatever's installed.
    try {
        const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const ver = (rootPkg.devDependencies || {}).electron;
        if (ver) return ver.replace(/^[~^]/, '');
    } catch (_) { /* fall through */ }
    try {
        const out = spawnSync('npx', ['electron', '--version'], { cwd: ROOT, encoding: 'utf8' });
        return (out.stdout || '').trim().split('v').pop();
    } catch (_) { /* ignore */ }
    return null;
}

function run(cmd, args, cwd) {
    log('exec:', cmd, args.join(' '), cwd ? `(cwd=${cwd})` : '');
    const r = spawnSync(cmd, args, {
        cwd,
        stdio: 'inherit',
        env: { ...process.env, npm_config_runtime: 'electron', npm_config_target: electronVersion() }
    });
    return r.status === 0;
}

async function main() {
    const ver = electronVersion();
    if (!ver) {
        log('ERROR: could not determine Electron version. Is electron installed?');
        process.exit(1);
    }
    log('Electron version:', ver);

    // Prefer the official rebuild helper if available (handles many edge
    // cases and module-specific quirks). Fall back to a manual rebuild
    // via npm rebuild with the right env vars.
    let hasElectronRebuild = false;
    try {
        const p = path.join(ROOT, 'node_modules', '@electron', 'rebuild', 'package.json');
        hasElectronRebuild = fs.existsSync(p);
    } catch (_) { /* ignore */ }

    let ok = true;
    for (const mod of NATIVE_MODULES) {
        log(`Rebuilding ${mod.name} (${mod.reason}) in ${mod.dir}...`);
        if (hasElectronRebuild) {
            const script = path.join(ROOT, 'node_modules', '.bin',
                process.platform === 'win32' ? 'electron-rebuild.cmd' : 'electron-rebuild');
            const args = [
                '-f', '-w', mod.name,
                '--module-dir', mod.dir,
                '--electron-version', ver
            ];
            if (!run(script, args, ROOT)) ok = false;
        } else {
            log('  @electron/rebuild not found; falling back to npm rebuild');
            const args = ['rebuild', '--runtime=electron', `--target=${ver}`, mod.name];
            if (!run('npm', args, mod.dir)) ok = false;
        }
    }
    if (!ok) {
        log('FAIL: at least one native module failed to rebuild.');
        process.exit(1);
    }
    log('All native modules rebuilt successfully.');
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});