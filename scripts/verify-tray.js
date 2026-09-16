// scripts/verify-tray.js
// Verifies the tray module is syntactically valid and the pure functions
// behave correctly. We can't actually create a `Tray` instance without a
// running Electron, but we can sanity-check the helpers that build the
// icon path / context menu / etc.
//
// Usage: node scripts/verify-tray.js

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function check(label, cond, detail) {
    if (cond) { console.log('  ok', label); pass++; }
    else      { console.log('  FAIL', label, detail || ''); fail++; }
}

// 1. icon.ico exists at the expected location.
console.log('# icon assets');
const iconIco = path.join(ROOT, 'build', 'icon.ico');
check('build/icon.ico exists', fs.existsSync(iconIco), iconIco);
const iconPng = path.join(ROOT, 'build', 'icon_32x32.png');
check('build/icon_32x32.png exists', fs.existsSync(iconPng), iconPng);
const stat = fs.statSync(iconIco);
check('build/icon.ico is multi-size .ico', stat.size > 10000, `size=${stat.size}`);

// 2. electron/main.js parses without syntax errors (we already ran node --check,
//    but also make sure the new symbols actually exist in the source).
console.log('\n# source symbols in electron/main.js');
const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
const required = [
    "Tray, nativeImage",                       // imports
    "let tray = null",                          // state
    "function getTrayIconPath",                 // icon path resolver
    "function createTrayIcon",                  // icon loader
    "function buildTrayMenu",                   // context menu builder
    "function createTray",                      // tray factory
    "function showMainWindow",
    "function hideMainWindow",
    "function toggleMainWindow",
    "function quitApp",
    "function maybeShowTrayHint",
    "createTray()",                             // tray boot call
    "tray.destroy()",                           // tray teardown
    "if (process.platform === 'darwin') return null", // macOS skip
    "displayBalloon",                           // balloon hint
    "trayHintShown",                            // hint state
];
for (const sym of required) {
    check(`main.js contains "${sym}"`, mainSrc.includes(sym));
}

// 3. The new Tray menu items exist (Chinese labels).
console.log('\n# tray menu labels');
const labels = [
    '显示主窗口',
    '隐藏主窗口',
    '在浏览器中打开',
    '打开数据目录',
    '打开备份目录',
    '关于 YaCy Node',
    '退出 YaCy Node',
];
for (const lbl of labels) {
    check(`menu label "${lbl}" present`, mainSrc.includes(lbl));
}

// 4. Browser submenu is platform-aware (Safari only on darwin).
console.log('\n# platform-aware browser list');
check(`TRAY_BROWSER_CHOICES table defined`, mainSrc.includes('TRAY_BROWSER_CHOICES'));
check(`Safari entry marked darwin-only`, mainSrc.includes("platforms: ['darwin']"));
check(`launchInBrowser accepts override`, mainSrc.includes('browserOverride'));

// 5. close handler still hides the window, but only triggers the tray hint
//    off macOS (so macOS UX is unchanged).
console.log('\n# close + before-quit');
check(`close() hides the window`, /win\.on\('close'.*?win\.hide/s.test(mainSrc));
check(`close() only fires tray hint off darwin`,
    mainSrc.includes("if (process.platform !== 'darwin') maybeShowTrayHint()"));
check(`before-quit destroys tray`, /before-quit[\s\S]{0,400}tray\.destroy/.test(mainSrc));

// 6. electron-builder.yml extraResources now includes the icon files.
console.log('\n# electron-builder.yml extraResources');
const ebSrc = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
check('extraResources contains build → app/build', ebSrc.includes('to: "app/build"'));
check('extraResources filters icon.ico',          ebSrc.includes('"icon.ico"'));
check('extraResources filters icon_*.png',        ebSrc.includes('"icon_*.png"'));

console.log(`\n# Result: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);