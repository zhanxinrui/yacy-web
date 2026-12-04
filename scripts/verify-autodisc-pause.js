// scripts/verify-autodisc-pause.js
//
// Static verification for the auto-discovery scheduler kill switch: the
// paused flag, what it blocks, what it deliberately does NOT block, and how
// the three UI states are derived from it.
//
// Mirrors
//   backend/src/crawler/AutoDiscovery.js   _paused / runAutoDiscovery /
//                                          pauseAutoDiscovery /
//                                          resumeAutoDiscovery / autoDiscoveryStatus
//   backend/src/api/apiRoutes.js           POST /api/autodiscovery/pause,
//                                          /resume, /run
//   frontend/src/pages/crawl/ExplorePanel.jsx   the tri-state Tag
//
// Usage:  node scripts/verify-autodisc-pause.js

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'backend', 'src');
const FRONT = join(HERE, '..', 'frontend', 'src');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, expected, actual) {
    if (cond) passed++;
    else { failed++; failures.push({ name, expected, actual }); }
}
function eq(name, actual, expected) {
    ok(name, actual === expected, expected, actual);
}

// ============================================================
// Section 1: the pause state machine
// ============================================================
console.log('\n=== Pause state machine ===');

// Two orthogonal things are modelled, and conflating them is the bug this
// guards: the timer (is the scheduler installed?) and the pause flag (may a
// tick do work?). stopAutoDiscovery() tears the timer down; pause does not,
// which is what makes resume instant.
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;   // 1h, mirrors AutoDiscovery.js
const TICK_FLOOR_MS = 5 * 60 * 1000;          // 5min de-dup, mirrors it too

function makeScheduler() {
    let timer = null;
    let paused = false;
    let lastTick = 0;
    let ticks = 0;
    let status = { lastTick: 0 };
    return {
        start(now) {
            if (timer) return;
            timer = { nextAt: now + REFRESH_INTERVAL_MS };
        },
        stop() { timer = null; },
        pause() { paused = true; },
        resume() { paused = false; },
        // The scheduled fire. Honours the pause flag.
        fireScheduled(now) { return this._run(now, {}); },
        // The manual "Scan now" route. Passes force.
        fireManual(now) { return this._run(now, { force: true }); },
        _run(now, options) {
            if (paused && !options.force) return { ran: false, reason: 'paused' };
            if (!options.force && now - lastTick < TICK_FLOOR_MS) return { ran: false, reason: 'floor' };
            lastTick = now;
            ticks++;
            status.lastTick = now;
            return { ran: true };
        },
        get state() {
            return { running: !!timer && !paused, paused, timerArmed: !!timer, ticks };
        },
        get lastTick() { return lastTick; }
    };
}

const S = makeScheduler();
S.start(0);
eq('start arms the timer', S.state.timerArmed, true);
eq('...and the scheduler reports running', S.state.running, true);
eq('...and is not paused', S.state.paused, false);

// The three-state Tag in ExplorePanel reads exactly these two booleans.
// A fourth combination must not be reachable through the UI's own logic.
function tagColor(state) {
    return state.paused ? 'warning' : state.running ? 'processing' : 'default';
}
function tagKey(state) {
    return state.paused ? 'autodiscPaused' : state.running ? 'autodiscRunning' : 'autodiscStopped';
}
eq('armed + unpaused renders as running', tagKey(S.state), 'autodiscRunning');
eq('...with the processing colour', tagColor(S.state), 'processing');

// --- pause ---
S.pause();
eq('pause does NOT tear down the timer', S.state.timerArmed, true);
eq('pause clears the running flag', S.state.running, false);
eq('pause sets paused', S.state.paused, true);
eq('a paused scheduler renders as paused, not stopped', tagKey(S.state), 'autodiscPaused');
eq('...with the warning colour', tagColor(S.state), 'warning');
eq('the scheduled tick is skipped while paused', S.fireScheduled(REFRESH_INTERVAL_MS).reason, 'paused');
eq('...and does no work', S.state.ticks, 0);

// --- the manual button still works while paused ---
// This is the decision the whole file exists to pin: "pause the scheduler"
// must not mean "the Scan now button silently answers 200 and does nothing".
{
    const manual = S.fireManual(REFRESH_INTERVAL_MS + 1);
    eq('a manual tick runs while paused', manual.ran, true);
    eq('...and the work actually happened', S.state.ticks, 1);
    eq('...but the scheduler is still reported paused', S.state.paused, true);
    eq('...and still reported not running', S.state.running, false);
}

// --- resume ---
S.resume();
eq('resume clears the flag', S.state.paused, false);
eq('resume needs no re-start (timer survived)', S.state.timerArmed, true);
eq('resume makes it running again', S.state.running, true);
eq('and the Tag goes back to running', tagKey(S.state), 'autodiscRunning');

// Resume is instant *because* the timer was kept. After resume, the next
// scheduled fire is gated only by the 5-minute de-dup, not by a restart.
{
    const after = S.fireScheduled(REFRESH_INTERVAL_MS + 2);
    eq('the first scheduled tick after resume is absorbed by the 5min floor',
        after.reason, 'floor');
    const later = S.fireScheduled(REFRESH_INTERVAL_MS + 2 + TICK_FLOOR_MS);
    eq('past the floor the scheduler ticks again', later.ran, true);
    eq('...so two ticks happened in total', S.state.ticks, 2);
}

// --- pause is idempotent, resume on an unpause'd scheduler is a no-op ---
S.pause();
S.pause();
eq('double pause is idempotent', S.state.paused, true);
S.resume();
S.resume();
eq('double resume is idempotent', S.state.paused, false);
eq('...and leaves the scheduler running', S.state.running, true);

// --- stop is the harder action, and pause must not be confused with it ---
{
    const T = makeScheduler();
    T.start(0);
    T.pause();
    eq('paused still has a timer (unlike stopped)', T.state.timerArmed, true);
    T.stop();
    eq('stop removes the timer', T.state.timerArmed, false);
    eq('stop also clears running', T.state.running, false);
    eq('a stopped scheduler renders as stopped even if still flagged paused',
        tagKey(T.state), 'autodiscPaused');
    // The rendering above is deliberate: paused outranks stopped in the Tag so
    // an operator who paused then quit the app sees "paused", which is the
    // state they left it in. Assert it so swapping the precedence is a choice
    // and not an accident.
    eq('...because pause is checked before running', tagColor(T.state), 'warning');
}

// A scheduler that was never started cannot be resumed into a running state.
{
    const U = makeScheduler();
    U.resume();
    eq('resume without start does not invent a timer', U.state.timerArmed, false);
    eq('...and still reports not running', U.state.running, false);
}

// ============================================================
// Section 2: status contract consumed by the UI
// ============================================================
console.log('\n=== status payload contract ===');

// The ExplorePanel Tag and the pause/resume button both read `paused` and
// `running` off GET /api/autodiscovery/status. If either field is dropped,
// the UI collapses to two states and the operator cannot tell a pause from a
// shutdown -- which is precisely the complaint this feature answers.
{
    const src = readFileSync(join(SRC, 'crawler', 'AutoDiscovery.js'), 'utf8');
    const statusFn = src.slice(src.indexOf('export function autoDiscoveryStatus'));
    ok('status exposes `paused`', /paused:\s*_paused/.test(statusFn), true, false);
    ok('status derives `running` from the timer AND the pause flag',
        /running:\s*!!_timer\s*&&\s*!_paused/.test(statusFn), true, false);
    ok('`running` does not read the pause flag alone (a stopped scheduler must not look running)',
        !/running:\s*!_paused\s*,/.test(statusFn), true, false);
}

// ============================================================
// Section 3: the routes and the flag they set
// ============================================================
console.log('\n=== routes ===');

{
    const src = readFileSync(join(SRC, 'api', 'apiRoutes.js'), 'utf8');
    ok('POST /api/autodiscovery/pause exists',
        src.includes("app.post('/api/autodiscovery/pause'"), true, false);
    ok('POST /api/autodiscovery/resume exists',
        src.includes("app.post('/api/autodiscovery/resume'"), true, false);
    ok('the pause route calls pauseAutoDiscovery()',
        /autodiscovery\/pause[\s\S]{0,400}?pauseAutoDiscovery\(\)/.test(src), true, false);
    ok('the resume route calls resumeAutoDiscovery()',
        /autodiscovery\/resume[\s\S]{0,400}?resumeAutoDiscovery\(\)/.test(src), true, false);
    // Both routes must answer with the state they set, so the UI can trust
    // the response instead of re-polling to find out whether it worked.
    ok('pause answers the resulting flag',
        /\/api\/autodiscovery\/pause[\s\S]{0,600}?paused:\s*true/.test(src), true, false);
    ok('resume answers the resulting flag',
        /\/api\/autodiscovery\/resume[\s\S]{0,600}?paused:\s*false/.test(src), true, false);
    // The manual run route passes force; without it, "Scan now" is dead while
    // paused and the assertions in Section 1 do not describe the real app.
    ok('/run sends force: true so a manual tick bypasses the pause',
        /autodiscovery\/run[\s\S]{0,900}?force:\s*true/.test(src), true, false);
}

// The scheduler itself must never pass force -- otherwise pausing would be
// bypassable by the very path it is meant to block.
{
    const src = readFileSync(join(SRC, 'crawler', 'AutoDiscovery.js'), 'utf8');
    const intervalCalls = src.match(/runAutoDiscovery\(([^)]*)\)/g) || [];
    const forced = intervalCalls.filter((c) => c.includes('force'));
    eq('no in-module call site passes force (only the HTTP route does)', forced.length, 0);
    ok('the scheduled fire calls runAutoDiscovery with no options',
        src.includes('runAutoDiscovery()'), true, false);
    ok('runAutoDiscovery honours the flag before doing any work',
        /if\s*\(_paused\s*&&\s*!options\.force\)\s*return\s+_status/.test(src), true, false);
    ok('the 5-minute floor is also bypassed only by force',
        /if\s*\(!options\.force\s*&&\s*Date\.now\(\)\s*-\s*_lastTick/.test(src), true, false);
    // pause/resume must be exported or the dynamic import in the route throws.
    ok('pauseAutoDiscovery is exported', /export function pauseAutoDiscovery/.test(src), true, false);
    ok('resumeAutoDiscovery is exported', /export function resumeAutoDiscovery/.test(src), true, false);
    ok('pause sets the flag rather than clearing the timer',
        /export function pauseAutoDiscovery\(\)\s*\{\s*_paused\s*=\s*true/.test(src), true, false);
    ok('resume clears the flag',
        /export function resumeAutoDiscovery\(\)\s*\{\s*_paused\s*=\s*false/.test(src), true, false);
}

// ============================================================
// Section 4: the frontend reads the same three states
// ============================================================
console.log('\n=== ExplorePanel tri-state ===');

{
    const src = readFileSync(join(FRONT, 'pages', 'crawl', 'ExplorePanel.jsx'), 'utf8');
    ok('the Tag branches on autodisc.paused', /\.paused\s*\?/.test(src), true, false);
    ok('paused renders autodiscPaused', src.includes("t('crawlPage.autodiscPaused')"), true, false);
    ok('running renders autodiscRunning', src.includes("t('crawlPage.autodiscRunning')"), true, false);
    ok('otherwise renders autodiscStopped', src.includes("t('crawlPage.autodiscStopped')"), true, false);
    ok('a pause button is offered', src.includes("t('crawlPage.autodiscPause')"), true, false);
    ok('a resume button is offered', src.includes("t('crawlPage.autodiscResume')"), true, false);
    // Pause and resume are one toggling control: showing both at once lets the
    // operator click the wrong one and wonder why nothing changed.
    ok('the two are mutually exclusive in the source (ternary toggle)',
        /paused\s*\?[\s\S]{0,600}?autodiscResume[\s\S]{0,600}?autodiscPause/.test(src)
        || /paused\s*\?[\s\S]{0,600}?autodiscPause[\s\S]{0,600}?autodiscResume/.test(src), true, false);
    ok('the panel wires the pause handler', /onAutodiscPause/.test(src), true, false);
    ok('the panel wires the resume handler', /onAutodiscResume/.test(src), true, false);
}

{
    const src = readFileSync(join(FRONT, 'services', 'api.js'), 'utf8');
    ok('api exposes autodiscovery.pause', /pause:\s*\(\)\s*=>\s*api\.post\('\/api\/autodiscovery\/pause'\)/.test(src), true, false);
    ok('api exposes autodiscovery.resume', /resume:\s*\(\)\s*=>\s*api\.post\('\/api\/autodiscovery\/resume'\)/.test(src), true, false);
}

{
    const src = readFileSync(join(FRONT, 'pages', 'crawl', 'useCrawlConsole.jsx'), 'utf8');
    ok('the hook reports a pause failure instead of swallowing it',
        src.includes("t('crawlPage.autodiscPauseFailed')"), true, false);
    ok('...and a resume failure too',
        src.includes("t('crawlPage.autodiscResumeFailed')"), true, false);
    ok('...and reloads status after pausing',
        /autodiscoveryApi\.pause\(\)[\s\S]{0,300}?loadAutodiscovery\(\)/.test(src), true, false);
    ok('...and after resuming',
        /autodiscoveryApi\.resume\(\)[\s\S]{0,300}?loadAutodiscovery\(\)/.test(src), true, false);
    // Both handlers must be exported through the context or the panel gets
    // undefined and the click is a silent no-op.
    ok('the hook returns onAutodiscPause', /return\s*\{[\s\S]*onAutodiscPause/.test(src), true, false);
    ok('the hook returns onAutodiscResume', /return\s*\{[\s\S]*onAutodiscResume/.test(src), true, false);
}

// ============================================================
// Summary
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`verify-autodisc-pause: ${passed} passed, ${failed} failed`);
if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) {
        console.log(`  ✗ ${f.name}`);
        console.log(`    expected: ${JSON.stringify(f.expected)}`);
        console.log(`    actual:   ${JSON.stringify(f.actual)}`);
    }
    process.exit(1);
} else {
    console.log('All assertions passed.');
}
