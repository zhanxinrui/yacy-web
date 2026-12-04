// scripts/verify-console-perf-lan.js
//
// Static (source-assertion) verification for the "console performance +
// LAN linkage" work. Like the other verify-* scripts it opens no database and
// spawns no server -- it pins the decisions down at the source level so a
// later edit that quietly reverts one of them fails here rather than showing
// up as "the console spins again" or "auto-discovery stopped covering the LAN".
//
// The three behaviours guarded:
//   A. electron/main.js pins the userData directory to a build-independent
//      name before anything reads it, so a version update keeps the local data.
//   B. useCrawlConsole.jsx polls each panel only while its section is visible,
//      guards every poller against overlapping in-flight requests, and no
//      longer binds the crawl table's spinner to the slow stats round trip.
//   C. AutoDiscovery.js derives enableLan (tri-state: explicit on / explicit
//      off / authorised + enabled-segment) and re-reads it live each tick, so
//      the scheduled tick actually reaches the LAN channel.
//
// Usage:  node scripts/verify-console-perf-lan.js

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, actual) {
    if (cond) { passed++; console.log(`  ok ${name}`); }
    else { failed++; failures.push(name); console.log(`  ✗ ${name}${actual !== undefined ? ` (got ${JSON.stringify(actual)})` : ''}`); }
}
function contains(haystack, needle, name) {
    ok(name, haystack.includes(needle), needle);
}

const mainSrc = readFileSync(join(ROOT, 'electron', 'main.js'), 'utf8');
const hookSrc = readFileSync(join(ROOT, 'frontend', 'src', 'pages', 'crawl', 'useCrawlConsole.jsx'), 'utf8');
const consoleSrc = readFileSync(join(ROOT, 'frontend', 'src', 'pages', 'crawl', 'CrawlConsole.jsx'), 'utf8');
const apiSrc = readFileSync(join(ROOT, 'frontend', 'src', 'services', 'api.js'), 'utf8');
const autoSrc = readFileSync(join(ROOT, 'backend', 'src', 'crawler', 'AutoDiscovery.js'), 'utf8');
const exploreSrc = readFileSync(join(ROOT, 'frontend', 'src', 'pages', 'crawl', 'ExplorePanel.jsx'), 'utf8');
const enSrc = readFileSync(join(ROOT, 'frontend', 'src', 'i18n', 'en-US.js'), 'utf8');
const zhSrc = readFileSync(join(ROOT, 'frontend', 'src', 'i18n', 'zh-CN.js'), 'utf8');

// ============================================================
// A. userData directory pinned for cross-version data retention
// ============================================================
console.log('\n=== A. userData directory pinning (electron/main.js) ===');

{
    contains(mainSrc, "app.setName('yacy-web')", "main.js pins app name to 'yacy-web'");
    // It must be pinned BEFORE the first thing that derives a path from it.
    // requestSingleInstanceLock resolves the lock file under userData, so a
    // setName after it would leave the lock (and every later path) on the old
    // name for that first call.
    const setNameIdx = mainSrc.indexOf("app.setName('yacy-web')");
    const lockIdx = mainSrc.indexOf('requestSingleInstanceLock');
    // The first real (non-comment) userData path resolution is the dataHome
    // assignment inside the boot function; the pin must precede it too.
    const firstUserDataIdx = mainSrc.indexOf("const dataHome = path.join(app.getPath('userData')");
    ok('setName precedes the single-instance lock', setNameIdx >= 0 && lockIdx >= 0 && setNameIdx < lockIdx, { setNameIdx, lockIdx });
    ok('setName precedes the dataHome resolution', setNameIdx >= 0 && firstUserDataIdx >= 0 && setNameIdx < firstUserDataIdx, { setNameIdx, firstUserDataIdx });
    // Data still lives under userData/DATA, so the pin translates directly into
    // "same directory every version" -- no copy, no new path.
    contains(mainSrc, "path.join(app.getPath('userData'), 'DATA')", 'dataHome stays <userData>/DATA (zero-copy)');
}

// ============================================================
// B. per-section lazy polling + in-flight dedup + split loading
// ============================================================
console.log('\n=== B. console performance (useCrawlConsole.jsx) ===');

{
    contains(hookSrc, 'export function useCrawlConsole(section = ', 'hook receives the active section (default tasks)');

    // Each panel's poll is armed only while its section is visible.
    for (const sec of ['tasks', 'explore', 'lan', 'schedule', 'ip']) {
        ok(`section '${sec}' gated effect present`, hookSrc.includes(`if (section !== '${sec}') return;`), sec);
    }
    // Leaving a section tears its interval down (return clearInterval), so five
    // panels no longer each keep a background timer alive at once.
    ok('section effects clear their intervals', (hookSrc.match(/return \(\) => clearInterval/g) || []).length >= 3,
        (hookSrc.match(/return \(\) => clearInterval/g) || []).length);

    // In-flight guards: a poll tick that fires while the previous round is on
    // the wire must skip, not stack requests onto SQLite/WAL.
    for (const ref of ['loadBusy', 'frontierStatsBusy', 'ipOverviewBusy', 'autodiscBusy', 'discoveredBusy']) {
        ok(`in-flight guard '${ref}' declared`, hookSrc.includes(`const ${ref} = useRef(false);`), ref);
        ok(`in-flight guard '${ref}' short-circuits`, hookSrc.includes(`if (${ref}.current && !force) return;`), ref);
    }

    // The table spinner is decoupled from the slow stats call: the list is
    // awaited on its own and setLoading(false) runs before stats/control,
    // which resolve into a separate statsLoading flag.
    const listIdx = hookSrc.indexOf('const c = await crawlApi.list(');
    const listDoneIdx = hookSrc.indexOf('setLoading(false);', listIdx);
    const statsIdx = hookSrc.indexOf('crawlApi.stats()', listIdx);
    ok('crawl list awaited before the table spinner clears', listIdx >= 0 && listDoneIdx > listIdx, { listIdx, listDoneIdx });
    ok('stats resolved after the list spinner clears', statsIdx > listDoneIdx, { listDoneIdx, statsIdx });
    ok('stats/control drive their own flag', hookSrc.includes('setStatsLoading(true);') && hookSrc.includes('setStatsLoading(false);'), 'statsLoading');
    // The old single-spinner Promise.all that bound the table to the ~2M-row
    // frontier scan must be gone.
    ok('old combined list+stats Promise.all removed',
        !/Promise\.all\(\[\s*crawlApi\.list/.test(hookSrc), 'Promise.all([crawlApi.list');

    // ip-overview background poll asks for the lightweight (host-less) shape.
    ok('ip poll skips the expensive host list',
        hookSrc.includes("loadIpOverview({ force: false, hosts: false })"), 'hosts:false poll');
    // api service forwards the flag and the ?hosts=0 query the backend keys on.
    contains(apiSrc, "ipOverview: ({ limit = 200, hosts = true } = {})", 'api.ipOverview accepts hosts');
    contains(apiSrc, '{ limit, hosts: 0 }', 'api.ipOverview sends ?hosts=0 when off');
}

// CrawlConsole feeds the live section into the hook (declared before it).
console.log('\n=== B. section wiring (CrawlConsole.jsx) ===');
{
    const sectionIdx = consoleSrc.indexOf('useState(readSection)');
    const hookIdx = consoleSrc.indexOf('useCrawlConsole(section)');
    ok('section declared before the hook call', sectionIdx >= 0 && hookIdx >= 0 && sectionIdx < hookIdx, { sectionIdx, hookIdx });
    contains(consoleSrc, 'useCrawlConsole(section)', 'hook is passed the active section');
}

// ============================================================
// C. auto-discovery <-> LAN linkage (AutoDiscovery.js)
// ============================================================
console.log('\n=== C. LAN linkage (AutoDiscovery.js) ===');
{
    // enableLan is tri-state: an explicit 'true'/'false' wins; when the key is
    // unset it derives from (authorised && an enabled segment exists). The
    // explicit 'false' branch is what lets the UI switch turn LAN off without
    // snapping back on.
    contains(autoSrc, "const lanProbeFlag = String(sb.getConfig('autodiscovery.lanProbe', '')", 'enableLan reads lanProbe as tri-state (default unset)');
    ok('explicit-on branch present', autoSrc.includes("lanProbeFlag === 'true'"), "=== 'true'");
    ok('explicit-off branch present', autoSrc.includes("lanProbeFlag === 'false'"), "=== 'false'");
    ok('derive branch is authorised AND an enabled segment',
        autoSrc.includes('(lanAuthorized && hasEnabledSegment)'), 'lanAuthorized && hasEnabledSegment');
    ok('authorization read from the safety flag', autoSrc.includes('sb.getConfig(AUTH_CONFIG_KEY'), 'AUTH_CONFIG_KEY');
    ok('enabled segments counted from the segment store',
        autoSrc.includes('listSegments({ enabledOnly: true })'), 'listSegments enabledOnly');

    // The tick must take the *derived* enableLan every round, never a stale
    // caller snapshot -- otherwise the boot-time raw read re-pins it to false.
    contains(autoSrc, 'enableLan: resolved.enableLan', 'tick honours the live derived enableLan');
    ok('tick still reaches the LAN channel under enableLan',
        /if \(enableLan\) \{[\s\S]{0,400}?scanLanOnly\(/.test(autoSrc), 'enableLan -> scanLanOnly');
    // Discovered LAN roots are enqueued for crawling regardless of autoQueue.
    ok('discovered LAN root URLs are enqueued', autoSrc.includes("discoveredVia: 'lan-scan'"), 'lan-scan enqueue');
}

// ExplorePanel + i18n for the linkage switch.
console.log('\n=== C. linkage switch UI + i18n ===');
{
    contains(exploreSrc, "t('crawlPage.autodiscLanEnableTip')", 'ExplorePanel explains the linkage');
    // The switch reflects the derived value and writes the explicit override.
    contains(exploreSrc, 'checked={!!autodisc.config?.enableLan}', 'switch bound to derived enableLan');
    contains(exploreSrc, "onAutodiscToggle('lanProbe', v)", 'switch writes the lanProbe override');
    for (const [label, src] of [['en-US', enSrc], ['zh-CN', zhSrc]]) {
        ok(`${label} has autodiscLanEnableTip`, src.includes('autodiscLanEnableTip:'), label);
    }
}

// ============================================================
// Summary
// ============================================================
console.log('\n==================================================');
console.log(`verify-console-perf-lan: ${passed} passed, ${failed} failed`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
console.log('All assertions passed.');
