// scripts/verify-i18n.js
// i18n consistency gate for the two dictionaries.
//
// Usage:  node scripts/verify-i18n.js
//         node scripts/verify-i18n.js --list-unused
//
// Why this exists as a script and not as a habit: the dictionaries are plain
// object literals, so a key added to zh-CN but not to en-US is not an error
// anywhere -- the English UI silently falls back to the key string and the
// user reads "crawlPage.controlStartAll" instead of a button label. The same
// file can also contain a duplicated key, which JavaScript resolves by
// silently keeping the last one, so the first definition might as well not
// exist. Neither mistake shows up at build time; both show up on screen.
//
// Checks, in order:
//   1. duplicate keys within one object level of one dictionary file
//   2. identical flattened key sets between zh-CN and en-US
//   3. every key referenced by t('...') anywhere in frontend/src exists in both
//   4. identical {placeholder} sets for every key present in both

import { readdirSync, readFileSync, statSync } from 'fs';
import { extname, join, relative, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const HERE = fileURLToPath(import.meta.url);
const ROOT = join(HERE, '..', '..');
const SRC = join(ROOT, 'frontend', 'src');
const DICTS = {
    'zh-CN': join(SRC, 'i18n', 'zh-CN.js'),
    'en-US': join(SRC, 'i18n', 'en-US.js'),
};
const LIST_UNUSED = process.argv.includes('--list-unused');
const fail = [];
const warn = [];

function assert(cond, msg) {
    if (!cond) fail.push(msg);
    return cond;
}

// ---- 1. duplicate keys --------------------------------------------------
// Object literals accept a repeated key without complaint, and the later
// value wins. A dictionary where half the definitions are dead is a
// dictionary nobody can maintain, so this is a hard failure rather than a
// style note.
function findDuplicateKeys(file) {
    const src = readFileSync(file, 'utf8');
    const dup = [];
    // Character scan rather than a line scan: a value can contain a brace or
    // a colon (`a: { b: 1 }` on one line, or `title: 'x: y'`), and only the
    // nesting depth itself is meaningful here.
    const seenAtDepth = [new Set()];
    let depth = 0;
    let line = 1;
    let i = 0;
    let str = null; // quote char of the string literal currently open
    while (i < src.length) {
        const c = src[i];
        if (c === '\n') { line++; i++; continue; }
        if (str) {
            if (c === '\\') { i += 2; continue; }
            if (c === str) str = null;
            i++;
            continue;
        }
        if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') {
            i += 2;
            while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
            i += 2;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') { str = c; i++; continue; }
        if (c === '{') {
            depth++;
            seenAtDepth[depth] = new Set();
            i++;
            continue;
        }
        if (c === '}') {
            seenAtDepth[depth] = undefined;
            depth--;
            i++;
            continue;
        }
        if (/[A-Za-z0-9_$]/.test(c)) {
            const start = i;
            while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i++;
            const word = src.slice(start, i);
            // `word:` at this depth is a property. `word:` inside a ternary or
            // a label is not something these dictionaries contain, and a
            // false positive here only costs a look, so no extra guarding.
            let j = i;
            while (j < src.length && /\s/.test(src[j])) j++;
            if (src[j] === ':' && seenAtDepth[depth]) {
                if (seenAtDepth[depth].has(word)) dup.push({ key: word, line });
                seenAtDepth[depth].add(word);
            }
            continue;
        }
        i++;
    }
    return dup;
}

// ---- 2/3. flatten --------------------------------------------------------
function flatten(obj, prefix = '', out = new Map()) {
    for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object') flatten(v, key, out);
        else out.set(key, v);
    }
    return out;
}

const dicts = {};
const flat = {};
for (const [code, file] of Object.entries(DICTS)) {
    const dupe = findDuplicateKeys(file);
    for (const d of dupe) {
        fail.push(`${code}: duplicate key "${d.key}" at line ${d.line} -- the earlier definition is silently dead`);
    }
    try {
        dicts[code] = (await import(pathToFileURL(file))).default;
    } catch (e) {
        fail.push(`${code}: cannot load ${file}: ${e.message}`);
        dicts[code] = {};
    }
    flat[code] = flatten(dicts[code]);
}

const zhKeys = [...flat['zh-CN'].keys()];
const enKeys = [...flat['en-US'].keys()];
const zhSet = new Set(zhKeys);
const enSet = new Set(enKeys);

const onlyZh = zhKeys.filter((k) => !enSet.has(k));
const onlyEn = enKeys.filter((k) => !zhSet.has(k));
for (const k of onlyZh) fail.push(`key "${k}" exists in zh-CN only`);
for (const k of onlyEn) fail.push(`key "${k}" exists in en-US only`);

// ---- 3. referenced keys --------------------------------------------------
function sources(dir, out = []) {
    for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) sources(p, out);
        else if (['.js', '.jsx'].includes(extname(p))) out.push(p);
    }
    return out;
}

// Comments are blanked (not removed, so line numbers survive) before keys are
// looked for. Without this, the JSDoc example in useTranslation.js --
// `{t('home.resultsCount', { count: 5 })}` -- is read as a real call site and
// the gate asks for a key nobody displays. String bodies must survive, because
// interpolation happens inside template literals: t('a.b') embedded in
// `${t('a.b')} #${id}` is a use of that key.
function blankComments(src) {
    const out = src.split('');
    let i = 0;
    let mode = 'code';
    // One entry per `${` currently open. The count is the braces still to be
    // closed inside that interpolation, so an object literal in `${ {a:1}.a }`
    // does not end the template early -- and, which is the bug this guards,
    // the template's own closing backtick is not mistaken for an opening one.
    const interp = [];
    const blank = (from, to) => {
        for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
    };
    while (i < src.length) {
        const c = src[i];
        if (mode === 'code') {
            if (c === '/' && src[i + 1] === '/') {
                let j = i + 2;
                while (j < src.length && src[j] !== '\n') j++;
                blank(i, j);
                i = j;
                continue;
            }
            if (c === '/' && src[i + 1] === '*') {
                let j = i + 2;
                while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) j++;
                blank(i, Math.min(j + 2, src.length));
                i = j + 2;
                continue;
            }
            if (c === '"' || c === "'") {
                let j = i + 1;
                while (j < src.length) {
                    if (src[j] === '\\') { j += 2; continue; }
                    if (src[j] === c) { j++; break; }
                    if (src[j] === '\n') break; // unterminated: bail out, the
                    j++;                        // scanner must not eat the file
                }
                i = j;
                continue;
            }
            if (c === '`') { mode = 'template'; i++; continue; }
            if (interp.length && c === '{') interp[interp.length - 1]++;
            if (interp.length && c === '}') {
                interp[interp.length - 1]--;
                if (interp[interp.length - 1] === 0) { interp.pop(); mode = 'template'; }
            }
            i++;
            continue;
        }
        // Inside a template literal: its text is real content (never a
        // comment), and `${ ... }` hands control back to code mode above.
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { mode = 'code'; i++; continue; }
        if (c === '$' && src[i + 1] === '{') { interp.push(1); mode = 'code'; i += 2; continue; }
        i++;
    }
    return out.join('');
}

const NAMESPACES = new Set(zhKeys.concat(enKeys).map((k) => k.split('.')[0]));
const used = new Map();
// Two shapes, because a key can be handed to t() directly or stored in a
// table first -- runBatch(rows, fn, 'crawlPage.allPaused') is the second, and
// scanning only t('...') would let a typo in the table pass the gate.
//   1. t('a.b') / t("a.b")
//   2. any string literal that looks like `<namespace>.<path>`
const KEYRE = /\bt\(\s*(['"])([A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]+)+)\1/g;
const LITRE = /(['"])((?:[A-Za-z0-9_$]+\.){1,6}[A-Za-z0-9_$]+)\1/g;
for (const file of sources(SRC)) {
    if (file.split(sep).includes('i18n')) continue;
    const txt = blankComments(readFileSync(file, 'utf8'));
    const note = (key) => {
        if (!used.has(key)) used.set(key, new Set());
        used.get(key).add(relative(ROOT, file));
    };
    let m;
    KEYRE.lastIndex = 0;
    while ((m = KEYRE.exec(txt))) note(m[2]);
    LITRE.lastIndex = 0;
    while ((m = LITRE.exec(txt))) {
        if (NAMESPACES.has(m[2].split('.')[0])) note(m[2]);
    }
}

for (const [key, where] of [...used].sort()) {
    const missing = [];
    if (!zhSet.has(key)) missing.push('zh-CN');
    if (!enSet.has(key)) missing.push('en-US');
    if (missing.length) {
        fail.push(`t('${key}') used in ${[...where].join(', ')} but missing in ${missing.join(' and ')}`);
    }
}

// ---- 4. placeholder parity ----------------------------------------------
// Interpolation is applied by name, so a zh string that kept `{count}` while
// the en string dropped it renders as a literal "{count}" for one language
// only -- the kind of bug that survives code review because each file looks
// right on its own.
const PLACEHOLDERRE = /\{\s*([A-Za-z0-9_$]+)\s*\}/g;
function placeholders(s) {
    const out = new Set();
    let m;
    PLACEHOLDERRE.lastIndex = 0;
    while ((m = PLACEHOLDERRE.exec(String(s)))) out.add(m[1]);
    return out;
}
for (const key of zhKeys) {
    if (!enSet.has(key)) continue;
    const a = placeholders(flat['zh-CN'].get(key));
    const b = placeholders(flat['en-US'].get(key));
    const aOnly = [...a].filter((x) => !b.has(x));
    const bOnly = [...b].filter((x) => !a.has(x));
    if (aOnly.length || bOnly.length) {
        fail.push(`placeholder mismatch on "${key}": zh-CN {${[...a].join(',')}} vs en-US {${[...b].join('')}}`);
    }
}

// Empty strings are a real rendering bug (an unwritten label collapses to
// nothing next to the control it names) but plenty of legacy keys use them
// intentionally as "same as English", so this only reports.
for (const key of zhKeys) {
    const v = flat['zh-CN'].get(key);
    if (typeof v === 'string' && !v.trim()) warn.push(`"${key}" is an empty string in zh-CN`);
}

if (LIST_UNUSED) {
    const unused = zhKeys.filter((k) => !used.has(k) && enSet.has(k));
    console.log(`\nkeys defined in both but not referenced by a literal t('...') call (${unused.length}):`);
    for (const k of unused) console.log('  ' + k);
}

console.log(`zh-CN: ${zhKeys.length} keys | en-US: ${enKeys.length} keys | referenced: ${used.size}`);
if (warn.length) {
    console.log(`\n${warn.length} warning(s):`);
    for (const w of warn) console.log('  ~ ' + w);
}
if (fail.length) {
    console.error(`\nFAIL: ${fail.length} i18n problem(s)`);
    for (const f of fail) console.error('  x ' + f);
    process.exit(1);
}
console.log('\nOK: dictionaries are consistent and cover every referenced key.');
