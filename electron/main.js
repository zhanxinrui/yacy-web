// electron/main.js
// Electron main process. Boots the YaCy Node backend in-process, waits
// for /api/health to come up, then opens a BrowserWindow pointed at it.
//
// The backend lives in the same process (no IPC, no separate node
// child) so SQLite stays in a single address space and the WebSocket
// upgrade happens on the same port as HTTP — keeping the architecture
// identical to `node src/index.js`.
//
// Lifecycle:
//   - app.whenReady() -> startServer() -> poll /api/health -> open window
//   - second-instance -> focus existing window
//   - window close -> close server -> quit
import { app, BrowserWindow, Menu, dialog, shell, ipcMain, Tray, nativeImage } from 'electron';
import path from 'path';
import fs from 'fs';
import fsp from 'fs/promises';
import { fileURLToPath, pathToFileURL } from 'url';
import http from 'http';
import { spawn } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Stable userData directory ----
// Anchor the data directory to a build-independent name *before* anything
// reads app.getPath('userData') (the single-instance lock below already
// does). Electron derives userData from app.name, which a packaged build
// resolves to electron-builder's productName ("YaCy Node") while dev
// (`electron .`) resolves to package.json name ("yacy-web"). Leaving that
// adrift means a rename or an identity change between versions silently
// points the app at a different, empty directory — the old index looks
// "gone" after an update even though nothing was deleted.
//
// Forcing the name keeps dev, packaged, and future versions on one macOS/
// Windows/Linux directory (~/Library/Application Support/yacy-web, etc.),
// so each machine's own local data survives version updates with zero
// copying. Data is never bundled into the installer; it stays per-machine.
app.setName('yacy-web');

// Mode selection:
//   - Production (packaged) -> always embed.
//   - Dev (running `electron .` from source) -> talk to the dev backend
//     that `npm run dev:backend` is already serving, so the developer
//     gets HMR on both backend (node --watch) and frontend (vite).
//   - Override via env: YACY_EMBED=1 forces embedded mode in dev.
const IS_DEV = !app.isPackaged && !process.env.YACY_EMBED;
const DEV_BACKEND_URL = process.env.YACY_DEV_BACKEND_URL || 'http://127.0.0.1:8091';
const EMBED_PORT = parseInt(process.env.YACY_PORT || '8091', 10);

// ---- Logger ----
// Packaged Electron apps print stdout/stderr to the .app's own log
// stream, which on macOS lands in Console.app and on Windows lands
// in Event Viewer — either way it's noise the user didn't ask for.
// We still want warn/error to surface (useful for first-line triage
// when something is wrong), but info/debug go silent in release.
// Dev (`electron .`) keeps everything so `npm run electron:dev` is
// not a black box.
const appLog = {
    info: (...args) => { if (IS_DEV) console.log(...args); },
    debug: (...args) => { if (IS_DEV) console.debug(...args); },
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args)
};

// ---- Single-instance lock ----
// The second invocation just focuses the existing window instead of
// opening a duplicate copy that would collide on port 8091.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
    process.exit(0);
}
app.on('second-instance', () => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    }
});

// ---- Browser preference ----
// Persisted at <userData>/electron.json so the choice survives reinstalls.
// Format: { "browser": "chrome" | "edge" | "firefox" | "safari" | "default" }.
// "default" falls through to shell.openExternal() — what the app used to do
// unconditionally. Anything else triggers an explicit spawn of that browser's
// executable.
const SUPPORTED_BROWSERS = ['chrome', 'edge', 'firefox', 'safari', 'default'];
function electronConfigPath() {
    return path.join(app.getPath('userData'), 'electron.json');
}
function readElectronConfig() {
    try {
        return JSON.parse(fs.readFileSync(electronConfigPath(), 'utf8')) || {};
    } catch (_) {
        return {};
    }
}
function writeElectronConfig(cfg) {
    try {
        fs.mkdirSync(path.dirname(electronConfigPath()), { recursive: true });
        fs.writeFileSync(electronConfigPath(), JSON.stringify(cfg, null, 2));
    } catch (e) {
        appLog.warn('[YaCy] failed to persist electron config:', e);
    }
}
let electronConfig = readElectronConfig();
if (!SUPPORTED_BROWSERS.includes(electronConfig.browser)) {
    electronConfig.browser = 'chrome';
}
// Lazily computed each launch so a user installing Chrome mid-session still
// gets picked up on next menu click without restarting the app.
function resolveBrowserExe(name) {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const localApp = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    let candidates = [];
    if (process.platform === 'win32') {
        candidates = {
            chrome: [
                path.join(progFiles, 'Google\\Chrome\\Application\\chrome.exe'),
                path.join(progFilesX86, 'Google\\Chrome\\Application\\chrome.exe'),
                path.join(localApp, 'Google\\Chrome\\Application\\chrome.exe')
            ],
            edge: [
                path.join(progFilesX86, 'Microsoft\\Edge\\Application\\msedge.exe'),
                path.join(progFiles, 'Microsoft\\Edge\\Application\\msedge.exe')
            ],
            firefox: [
                path.join(progFiles, 'Mozilla Firefox\\firefox.exe'),
                path.join(progFilesX86, 'Mozilla Firefox\\firefox.exe')
            ],
            safari: []
        }[name] || [];
    } else if (process.platform === 'darwin') {
        candidates = {
            chrome: ['/Applications/Google Chrome.app', path.join(home, 'Applications/Google Chrome.app')],
            edge: ['/Applications/Microsoft Edge.app'],
            firefox: ['/Applications/Firefox.app'],
            safari: ['/Applications/Safari.app']
        }[name] || [];
    } else {
        candidates = {
            chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium', '/snap/bin/chromium'],
            edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
            firefox: ['/usr/bin/firefox', '/snap/bin/firefox'],
            safari: []
        }[name] || [];
    }
    for (const c of candidates) {
        try {
            if (fs.existsSync(c)) return c;
        } catch (_) { /* ignore */ }
    }
    return null;
}
// Launch a URL in the user's chosen browser. Default → OS handler via
// shell.openExternal; named browser → spawn the executable directly so we
// bypass the OS default. If the executable isn't found we degrade silently
// to the OS handler and log a warning so the user knows to install it.
//
// `browserOverride` lets callers (e.g. the tray's "open in Chrome" submenu)
// launch with a one-off browser without persisting it as the new default.
function launchInBrowser(url, browserOverride) {
    const name = browserOverride || electronConfig.browser || 'chrome';
    if (name === 'default') return shell.openExternal(url);
    const exe = resolveBrowserExe(name);
    if (!exe) {
        appLog.warn(`[YaCy] ${name} not installed, falling back to system default`);
        return shell.openExternal(url);
    }
    try {
        if (process.platform === 'darwin' && exe.endsWith('.app')) {
            // macOS .app bundles need `open -a <bundle> <url>` — spawn()'ing
            // the bundle directory directly does nothing useful.
            spawn('open', ['-a', exe, url], { detached: true, stdio: 'ignore' }).unref();
        } else {
            spawn(exe, [url], { detached: true, stdio: 'ignore' }).unref();
        }
    } catch (e) {
        appLog.warn(`[YaCy] failed to launch ${exe}:`, e);
        return shell.openExternal(url);
    }
}
function setBrowser(name) {
    if (!SUPPORTED_BROWSERS.includes(name)) return;
    electronConfig.browser = name;
    writeElectronConfig(electronConfig);
    // Re-render the menu so the radio dot moves to the new selection.
    Menu.setApplicationMenu(appMenu());
}

// ---- Backend lifecycle ----
let backendHandle = null;
let mainWindow = null;

async function startEmbeddedBackend() {
    // Resolve the backend directory. In dev: two dirs up from electron/
    // (…/yacy-web/backend). When packaged: backend lives at
    // resources/app/backend (electron-builder copies the project tree).
    const backendRoot = app.isPackaged
        ? path.join(process.resourcesPath, 'app', 'backend')
        : path.join(__dirname, '..', 'backend');
    const indexPath = path.join(backendRoot, 'src', 'index.js');
    if (!fs.existsSync(indexPath)) {
        throw new Error(`Backend entry not found at ${indexPath}`);
    }

    // Per-user data lives outside the asar AND outside the install dir so
    // it survives reinstall. The directory name is pinned to "yacy-web"
    // by app.setName() at module load (see top of file), so it is the same
    // across dev / packaged / future versions.
    //   <userData>/            (= %APPDATA%\yacy-web on Windows,
    //                            ~/Library/Application Support/yacy-web on macOS,
    //                            ~/.config/yacy-web on Linux)
    //     DATA/SETTINGS/yacy.conf     — runtime config
    //     DATA/INDEX/yacy-index.db    — sqlite
    //     DATA/HTCACHE/...            — crawled HTML
    //     LOGS/                       — log files
    const dataHome = path.join(app.getPath('userData'), 'DATA');
    fs.mkdirSync(dataHome, { recursive: true });

    // -- Migration: pre-fix builds wrote data into <install>/resources/app/
    //    backend/data/DATA because configManager.js resolved `./data/DATA`
    //    against BACKEND_ROOT instead of the explicit dataHome. Copy any
    //    surviving data out of the install dir before we hand off to the
    //    backend so the index, settings, and HTCACHE come back online. This
    //    is best-effort and idempotent: it only fires when the destination
    //    is empty and the source still has files (which is the install/
    //    reinstall-but-not-yet-uninstalled window).
    const legacyDataHome = path.join(backendRoot, 'data', 'DATA');
    await migrateLegacyDataIfNeeded(dataHome, legacyDataHome);

    // -- Backup: snapshot the DATA tree into <userData>/BACKUPS once per
    //    session, but only if there is real content. Gives the user a
    //    recovery point even if a later bug or accidental delete nukes
    //    the live tree.
    //
    //    Deliberately not awaited. The snapshot is a courtesy, not a
    //    precondition for running, and holding the window hostage until
    //    it finishes means a slow disk reads as a dead application.
    //    backupDataTree skips oversized files, so this stays small even
    //    on a large index.
    backupDataTree(dataHome).catch((err) => {
        appLog.warn('[YaCy] Data backup failed (non-fatal):', err);
    });

    // Make sure the backend can resolve its node_modules. After
    // asarUnpack the actual filesystem path is process.resourcesPath
    // + "/app.asar.unpacked/backend" — but import('file://…') works
    // either way because Node patches it inside Electron.
    const moduleUrl = pathToFileURL(indexPath).href;
    const backendModule = await import(moduleUrl);

    process.env.YACY_ELECTRON = '1';
    const handle = await backendModule.startServer({
        dataHome,
        appHome: backendRoot,
        port: EMBED_PORT,
        host: '127.0.0.1'
    });
    return handle;
}

// Largest single file we will duplicate into a snapshot, and the most
// files one snapshot may contain. The index database is both the biggest
// file and the least worth copying byte-for-byte: it is a cache of pages
// that the crawler can fetch again, whereas SETTINGS is the user's actual
// configuration. Copying a multi-gigabyte database synchronously on every
// launch blocked the main process long enough that the app looked dead,
// and filled the disk with duplicates of a file the user cannot restore
// from any other snapshot anyway.
const SNAPSHOT_MAX_FILE_BYTES = 512 * 1024 * 1024;
const SNAPSHOT_MAX_FILES = 20000;

// Recursive directory copy. Async so a multi-gigabyte copy yields the
// event loop between files instead of freezing the window, and so the
// caller can decide whether to await it. `budget` carries the running
// totals across the whole walk; files over the caps are recorded and
// skipped rather than truncated — a partial SQLite file is worse than no
// backup at all.
async function copyDirRecursive(src, dst, budget = { files: 0, bytes: 0, skipped: [] }) {
    if (!fs.existsSync(src)) return budget;
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        for (const entry of fs.readdirSync(src)) {
            await copyDirRecursive(path.join(src, entry), path.join(dst, entry), budget);
        }
    } else if (stat.isFile()) {
        if (stat.size > SNAPSHOT_MAX_FILE_BYTES) {
            budget.skipped.push({ file: src, bytes: stat.size, reason: 'oversized' });
            return budget;
        }
        if (budget.files >= SNAPSHOT_MAX_FILES) {
            budget.skipped.push({ file: src, bytes: stat.size, reason: 'file-count' });
            return budget;
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        // Use copyFile so we get a real bytes-on-disk duplicate, not a
        // hardlink that would still evaporate if the source is wiped.
        await fsp.copyFile(src, dst);
        budget.files += 1;
        budget.bytes += stat.size;
    }
    return budget;
}

// Returns true if `dir` exists and contains at least one entry (file or
// subdir). The migration only fires when the new tree is truly empty so
// users with a partially-populated userData tree (e.g. an earlier partial
// copy) don't get clobbered.
function isTreeNonEmpty(dir) {
    if (!fs.existsSync(dir)) return false;
    try {
        return fs.readdirSync(dir).length > 0;
    } catch (_) {
        return false;
    }
}

// Migrate any data still sitting inside the install dir over to the new
// userData location. Safe to call on every boot — it only does work when
// the new tree is empty AND the legacy tree is non-empty.
async function migrateLegacyDataIfNeeded(newDataHome, legacyDataHome) {
    try {
        if (isTreeNonEmpty(newDataHome)) {
            // New tree already populated — nothing to do.
            return;
        }
        if (!isTreeNonEmpty(legacyDataHome)) {
            // Nothing in either place (fresh install / dev mode).
            return;
        }
        appLog.info('[YaCy] Migrating legacy data:');
        appLog.info('[YaCy]   from', legacyDataHome);
        appLog.info('[YaCy]   to  ', newDataHome);
        // No size cap here, unlike the snapshot below: this is a
        // one-way move of data that exists nowhere else, and skipping a
        // file would lose it. Awaited because the backend opens the
        // index on the very next line and must find it already in place.
        const budget = await copyDirRecursive(legacyDataHome, newDataHome, { files: 0, bytes: 0, skipped: [] });
        appLog.info('[YaCy] Legacy data migration complete.',
            `${budget.files} file(s), ${(budget.bytes / 1048576).toFixed(1)} MB`);
    } catch (err) {
        appLog.warn('[YaCy] Legacy data migration failed (non-fatal):', err);
    }
}

// Take a one-shot snapshot of the DATA tree on the first boot of each
// session so the user has a recoverable point. Backups go to
// <userData>/BACKUPS/yacy-data-<timestamp>/. We keep only the two most
// recent to avoid filling the disk.
//
// Oversized files are skipped rather than copied (see
// SNAPSHOT_MAX_FILE_BYTES), which is what keeps this affordable on an
// index of any size: the snapshot ends up holding SETTINGS plus whatever
// of HTCACHE fits, not a second copy of the database. The skip is logged
// rather than silent, because "my backup has no index" is a surprise the
// user should be able to account for.
async function backupDataTree(dataHome) {
    if (!isTreeNonEmpty(dataHome)) return;
    const userData = app.getPath('userData');
    const backupRoot = path.join(userData, 'BACKUPS');
    fs.mkdirSync(backupRoot, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(backupRoot, 'yacy-data-' + stamp);
    // Skip if a backup with this exact timestamp already exists (idempotent
    // when the user re-launches within the same second).
    if (fs.existsSync(backupDir)) return;
    appLog.info('[YaCy] Snapshotting data tree to', backupDir);
    const budget = await copyDirRecursive(dataHome, backupDir, { files: 0, bytes: 0, skipped: [] });
    for (const s of budget.skipped) {
        appLog.info('[YaCy]   skipped', path.relative(dataHome, s.file),
            `(${(s.bytes / 1048576).toFixed(1)} MB, ${s.reason})`);
    }
    appLog.info('[YaCy] Snapshot done:',
        `${budget.files} file(s), ${(budget.bytes / 1048576).toFixed(1)} MB, ${budget.skipped.length} skipped`);
    // Best-effort prune: keep at most two most-recent backups.
    const existing = fs.readdirSync(backupRoot)
        .filter((n) => n.startsWith('yacy-data-'))
        .map((n) => ({ name: n, mtime: fs.statSync(path.join(backupRoot, n)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    for (const old of existing.slice(2)) {
        try {
            fs.rmSync(path.join(backupRoot, old.name), { recursive: true, force: true });
        } catch (_) { /* ignore */ }
    }
}

async function waitForHealth(url, timeoutMs = 30000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        try {
            const ok = await new Promise((resolve) => {
                const req = http.get(`${url}/api/health`, { timeout: 1500 }, (res) => {
                    resolve(res.statusCode === 200);
                    res.resume();
                });
                req.on('error', () => resolve(false));
                req.on('timeout', () => { req.destroy(); resolve(false); });
            });
            if (ok) return true;
        } catch (_) { /* keep polling */ }
        await new Promise((r) => setTimeout(r, 500));
    }
    return false;
}

function appMenu() {
    const isMac = process.platform === 'darwin';
    const current = electronConfig.browser || 'chrome';
    return Menu.buildFromTemplate([
        ...(isMac ? [{ role: 'appMenu' }] : []),
        { role: 'fileMenu' },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        { role: 'windowMenu' },
        {
            role: 'help',
            submenu: [
                {
                    label: 'Open data folder',
                    click: () => shell.openPath(app.getPath('userData'))
                },
                {
                    label: 'Open backups folder',
                    click: () => {
                        const dir = path.join(app.getPath('userData'), 'BACKUPS');
                        fs.mkdirSync(dir, { recursive: true });
                        shell.openPath(dir);
                    }
                },
                {
                    label: 'Browser for external links',
                    submenu: [
                        { label: 'Chrome',          type: 'radio', checked: current === 'chrome',  click: () => setBrowser('chrome') },
                        { label: 'Microsoft Edge',  type: 'radio', checked: current === 'edge',    click: () => setBrowser('edge') },
                        { label: 'Firefox',         type: 'radio', checked: current === 'firefox', click: () => setBrowser('firefox') },
                        { label: 'Safari',          type: 'radio', checked: current === 'safari',  click: () => setBrowser('safari') },
                        { type: 'separator' },
                        { label: 'System default',  type: 'radio', checked: current === 'default', click: () => setBrowser('default') }
                    ]
                },
                {
                    label: 'About YaCy Node',
                    click: () => dialog.showMessageBox(mainWindow, {
                        type: 'info',
                        title: 'YaCy Node',
                        message: 'YaCy Node ' + app.getVersion(),
                        detail: 'P2P decentralized search engine.\n' +
                            'Data folder: ' + app.getPath('userData') + '\n' +
                            'Backups:     ' + path.join(app.getPath('userData'), 'BACKUPS') + '\n' +
                            'Browser:     ' + (electronConfig.browser || 'chrome') + '\n' +
                            '\nOn each launch the app takes a snapshot of the data\n' +
                            'tree so you can recover after an upgrade gone wrong.'
                    })
                }
            ]
        }
    ]);
}

// ---- Tray (Windows/Linux system tray icon) ----
// Windows users expect "close" to send the app to the system tray so the
// backend keeps indexing in the background. The tray also gives us a
// stable entry point for "open in browser" and a real Quit action — the
// default X button does not exit the app.
//
// macOS is left alone: the dock icon is enough and the standard Cmd-Q
// path keeps working.
let tray = null;
let trayHintShown = false;
const TRAY_HINT_KEY = 'trayHintShown';

// Resolve the tray icon. In dev we read straight off `build/`; in a
// packaged build electron-builder copies build/ into extraResources so
// it lands at <resources>/app/build/icon.ico at runtime.
function getTrayIconPath() {
    const candidates = app.isPackaged
        ? [path.join(process.resourcesPath, 'app', 'build', 'icon.ico')]
        : [path.join(__dirname, '..', 'build', 'icon.ico')];
    for (const c of candidates) {
        try {
            if (fs.existsSync(c)) return c;
        } catch (_) { /* ignore */ }
    }
    return candidates[0];
}

function createTrayIcon() {
    const iconPath = getTrayIconPath();
    let image = nativeImage.createFromPath(iconPath);
    // The packaged .ico should always load; the fallback only fires when
    // someone runs the dev build without `npm run icon:gen` having been
    // executed yet.
    if (image.isEmpty()) {
        const pngFallback = path.join(__dirname, '..', 'build', 'icon_32x32.png');
        if (fs.existsSync(pngFallback)) image = nativeImage.createFromPath(pngFallback);
    }
    if (process.platform === 'darwin') image.setTemplateImage(true);
    return image;
}

// Browsers offered in the tray menu. Filtered by platform because
// Safari doesn't exist off macOS and Edge/Firefox lookups on macOS only
// cover the obvious /Applications paths; we still show the names that
// actually have a chance of resolving.
const TRAY_BROWSER_CHOICES = [
    { name: 'chrome',  label: 'Chrome' },
    { name: 'edge',    label: 'Microsoft Edge', platforms: ['win32', 'darwin', 'linux'] },
    { name: 'firefox', label: 'Firefox',         platforms: ['win32', 'darwin', 'linux'] },
    { name: 'safari',  label: 'Safari',          platforms: ['darwin'] },
    { name: 'default', label: '系统默认',         platforms: ['win32', 'darwin', 'linux'] },
];

function buildTrayMenu() {
    const browserLabel = (electronConfig.browser || 'chrome').replace(/^./, (c) => c.toUpperCase());
    const browserSubmenu = TRAY_BROWSER_CHOICES
        .filter((b) => !b.platforms || b.platforms.includes(process.platform))
        .map((b) => ({
            label: b.label,
            click: () => launchInBrowser(`http://127.0.0.1:${EMBED_PORT}`, b.name),
        }));
    return Menu.buildFromTemplate([
        {
            label: mainWindow && mainWindow.isVisible() ? '隐藏主窗口' : '显示主窗口',
            click: () => toggleMainWindow(),
        },
        { type: 'separator' },
        {
            label: '在浏览器中打开',
            submenu: browserSubmenu,
        },
        {
            label: '打开数据目录',
            click: () => shell.openPath(app.getPath('userData')),
        },
        {
            label: '打开备份目录',
            click: () => {
                const dir = path.join(app.getPath('userData'), 'BACKUPS');
                fs.mkdirSync(dir, { recursive: true });
                shell.openPath(dir);
            },
        },
        { type: 'separator' },
        {
            label: '关于 YaCy Node',
            click: () => dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: 'YaCy Node',
                message: 'YaCy Node ' + app.getVersion(),
                detail: 'P2P 去中心化搜索引擎。\n' +
                    '数据目录: ' + app.getPath('userData') + '\n' +
                    '默认浏览器: ' + browserLabel + '\n' +
                    '\n点击托盘图标可以显示/隐藏主窗口。',
            }),
        },
        { type: 'separator' },
        {
            label: '退出 YaCy Node',
            click: () => quitApp(),
        },
    ]);
}

function refreshTrayMenu() {
    if (!tray) return;
    try { tray.setContextMenu(buildTrayMenu()); } catch (_) { /* tray gone */ }
}

function createTray() {
    if (tray) return tray;
    if (process.platform === 'darwin') return null; // macOS uses the dock.
    try {
        tray = new Tray(createTrayIcon());
        tray.setToolTip('YaCy Node');
        tray.setContextMenu(buildTrayMenu());
        // Single click toggles the window. On Windows + Linux this is the
        // expected behaviour; on macOS the click is ignored (dock handles it).
        tray.on('click', () => toggleMainWindow());
        tray.on('double-click', () => showMainWindow());
        return tray;
    } catch (err) {
        // Tray creation can fail on headless Linux setups; the app still
        // works, the user just loses the tray affordance.
        appLog.warn('[YaCy] failed to create tray icon:', err);
        tray = null;
        return null;
    }
}

function showMainWindow() {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    refreshTrayMenu();
}

function hideMainWindow() {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) mainWindow.hide();
    refreshTrayMenu();
}

function toggleMainWindow() {
    if (!mainWindow) return;
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
        hideMainWindow();
    } else {
        showMainWindow();
    }
}

// Real shutdown path: mark `isQuitting` so the close handler actually
// tears the window down, destroy the tray so Windows stops showing it,
// then quit. Without the explicit tray.destroy() the tray icon lingers
// for a few seconds after the backend process exits.
function quitApp() {
    app.isQuitting = true;
    if (tray) {
        try { tray.destroy(); } catch (_) { /* ignore */ }
        tray = null;
    }
    if (backendHandle) {
        backendHandle.close().catch(() => { /* ignore */ });
        backendHandle = null;
    }
    app.quit();
}

// One-shot balloon notification the first time the user sends the app
// to the tray, so they know where it went. We persist the "shown" flag
// in electron.json so it only fires once per install — getting a
// notification every launch would be annoying.
function maybeShowTrayHint() {
    if (trayHintShown) return;
    const cfg = readElectronConfig();
    if (cfg[TRAY_HINT_KEY]) {
        trayHintShown = true;
        return;
    }
    trayHintShown = true;
    cfg[TRAY_HINT_KEY] = true;
    writeElectronConfig(cfg);
    if (!tray) return;
    if (process.platform === 'win32') {
        try {
            tray.displayBalloon({
                iconType: 'info',
                title: 'YaCy Node 仍在运行',
                content: '窗口已最小化到系统托盘。右键托盘图标可以退出程序。',
            });
        } catch (_) {
            // displayBalloon isn't supported on every Windows version; the
            // tooltip already says "YaCy Node" so the user has a fallback.
        }
    } else if (process.platform === 'linux' && typeof tray.displayBalloon === 'function') {
        try {
            tray.displayBalloon({
                iconType: 'info',
                title: 'YaCy Node 仍在运行',
                content: '窗口已最小化到系统托盘。',
            });
        } catch (_) { /* libunity not available */ }
    }
}

function createWindow(backendUrl) {
    // Hard guard: BrowserWindow construction is illegal before
    // `app.whenReady()` resolves. Every caller should gate on
    // `app.isReady()`, but this is a belt-and-braces backstop so a
    // stray caller logs a clear error instead of crashing the app.
    if (!app.isReady()) {
        throw new Error('createWindow called before app.isReady()');
    }
    const win = new BrowserWindow({
        width: 1280,
        height: 860,
        minWidth: 960,
        minHeight: 600,
        title: 'YaCy Node',
        backgroundColor: '#f5f5f5',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            zoomFactor: 1.0
        }
    });
    win.once('ready-to-show', () => win.show());
    win.on('close', (e) => {
        // Two exit paths:
        //   1. Real quit (Quit menu / Cmd-Q / before-quit) -> app.isQuitting
        //      is already true, so we fall through and let the window die.
        //   2. Window X button ->
        //      - macOS: hide to dock (current behaviour).
        //      - Windows / Linux: hide to system tray and, on the first
        //        occurrence, pop a balloon so the user knows the app is
        //        still running in the background. The backend keeps
        //        crawling/searching until the user explicitly chooses
        //        "退出 YaCy Node" from the tray menu.
        if (!app.isQuitting) {
            e.preventDefault();
            win.hide();
            if (process.platform !== 'darwin') maybeShowTrayHint();
            return;
        }
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
        // Force external links into the user-chosen browser so the Electron
        // window only ever shows YaCy Node itself. The choice lives in
        // <userData>/electron.json and can be flipped from the Help menu.
        if (/^https?:/i.test(url)) launchInBrowser(url);
        return { action: 'deny' };
    });
    // Clear HTTP cache once per launch. The backend now sends index.html
    // with no-store, but existing installs already have a stale entry from
    // the previous maxAge=1d policy sitting in the WebView cache. Wiping it
    // on startup guarantees the user sees the current build immediately
    // after upgrading, without needing Cmd+Shift+R.
    win.webContents.session.clearCache().catch(() => { /* non-fatal */ });
    win.loadURL(backendUrl);
    return win;
}

app.on('before-quit', () => {
    app.isQuitting = true;
    if (tray) {
        try { tray.destroy(); } catch (_) { /* ignore */ }
        tray = null;
    }
    if (backendHandle) {
        backendHandle.close().catch(() => { /* ignore */ });
        backendHandle = null;
    }
});

// IPC: renderer asks main to hand a URL to the chosen browser.
// (chrome by default; switchable via the Help menu.)
ipcMain.handle('yacy:open-external', async (_e, url) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) {
        await launchInBrowser(url);
        return { ok: true };
    }
    return { ok: false, error: 'invalid url' };
});

app.on('window-all-closed', () => {
    // macOS apps stay alive until Cmd-Q; elsewhere we quit.
    if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
    // Reopen window when dock icon is clicked (macOS). The event can fire
    // before `app.whenReady()` resolves (e.g. when the user clicks the
    // dock icon immediately while the embedded backend is still booting),
    // and `new BrowserWindow()` throws ERR_NOT_READY if you don't gate on
    // `app.isReady()`. Bail out and let the whenReady() handler create
    // the window — it'll pick up `mainWindow === null` on its own.
    if (!app.isReady()) return;
    if (BrowserWindow.getAllWindows().length === 0 && mainWindow === null) {
        // In embed mode the backend may still be booting even though
        // whenReady() already resolved. Wait for the URL to be set; if
        // it isn't, fall back to the dev backend URL so dev runs still
        // pick up `npm run dev:backend`'s instance.
        const url = activeBackendUrl || DEV_BACKEND_URL;
        mainWindow = createWindow(url);
    } else if (mainWindow) {
        mainWindow.show();
    }
});

// ---- Boot ----
let activeBackendUrl = DEV_BACKEND_URL;

app.whenReady().then(async () => {
    Menu.setApplicationMenu(appMenu());

    if (!IS_DEV) {
        try {
            backendHandle = await startEmbeddedBackend();
            activeBackendUrl = `http://${backendHandle.host}:${backendHandle.port}`;
        } catch (err) {
            dialog.showErrorBox('YaCy Node failed to start', String(err.stack || err));
            app.quit();
            return;
        }
    } else {
        // Wait for the dev backend (vite + node) to come up.
        const ok = await waitForHealth(DEV_BACKEND_URL);
        if (!ok) {
            const msg = 'Timed out waiting for ' + DEV_BACKEND_URL + '. Start it with "npm run dev:backend" then retry.';
            dialog.showErrorBox('YaCy dev backend not reachable', msg);
            app.quit();
            return;
        }
    }

    mainWindow = createWindow(activeBackendUrl);

    // Spin up the system tray (Windows / Linux). On macOS the dock icon is
    // enough; the tray would just be a redundant entry point.
    createTray();
}).catch((err) => {
    dialog.showErrorBox('YaCy Node crashed during boot', String(err.stack || err));
    app.exit(1);
});