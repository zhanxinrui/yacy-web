// scripts/verify-jsx-scope.js
//
// Reports identifiers a frontend file references but does not declare or
// import. Nothing else in this toolchain does that check: vite/esbuild
// transpile without resolving names, so a free variable is a clean build and
// a ReferenceError at render.
//
// It exists because of how CrawlPage was split. One 3800-line component became
// CrawlConsole + four panels + a hook, and every name that used to be in scope
// by sitting in the same file had to arrive as a prop, an import or a hook
// return. A missed one is invisible until a person opens that tab — which is
// the worst possible time, because the panel that fails is the one nobody
// clicked yet.
//
// The check is deliberately FLAT: a name declared anywhere in the file counts
// as declared. That is weaker than real scoping and it is the right weakness
// here — the bug class is "this name came from the parent component and never
// came with us", which a flat set answers exactly, and answers without a scope
// tracker to maintain. It will not find a use-before-declare inside a block,
// and it is not trying to.
//
// Parser resolution: acorn(+acorn-jsx) is preferred because it is a real
// dependency a repo can state. If it is not installed the script falls back to
// @babel/parser, which the frontend build already carries through
// @vitejs/plugin-react. If NEITHER is resolvable the script exits non-zero and
// says so: a suite that silently stops exercising an invariant has stopped
// guarding it, which is worse than a red run.
//
// Usage:
//   node scripts/verify-jsx-scope.js [file.jsx ...]
// with no arguments it checks the crawl console it was written for.

'use strict';

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The split products plus the pages that were edited around them. A list, not
// a glob: adding a file here is a decision, and a panel that is not in the
// list is a panel nobody is checking.
const DEFAULT_FILES = [
    'frontend/src/pages/CrawlPage.jsx',
    'frontend/src/pages/crawl/CrawlConsole.jsx',
    'frontend/src/pages/crawl/TasksPanel.jsx',
    'frontend/src/pages/crawl/LanPanel.jsx',
    'frontend/src/pages/crawl/SchedulePanel.jsx',
    'frontend/src/pages/crawl/ExplorePanel.jsx',
    'frontend/src/pages/crawl/shared.jsx',
    'frontend/src/pages/crawl/useCrawlConsole.jsx',
    'frontend/src/pages/crawl/consoleContext.js',
    'frontend/src/pages/BlacklistPage.jsx'
];

// Built-ins plus the React/browser surface these files are allowed to name
// without importing. Anything missing from this list shows up as a failure,
// which is the intended direction for the error: a wrong entry here silently
// hides a lost name in the files above.
const GLOBALS = new Set(`
undefined NaN Infinity globalThis eval isFinite isNaN parseFloat parseInt
Object Array Number String Boolean Symbol BigInt Date RegExp Error TypeError
RangeError SyntaxError ReferenceError Map Set WeakMap WeakSet Promise Proxy
Reflect JSON Math console encodeURIComponent decodeURIComponent
encodeURI decodeURI escape unescape URL URLSearchParams Blob File FileReader
FormData Headers AbortController AbortSignal TextEncoder TextDecoder
setTimeout clearTimeout setInterval clearInterval queueMicrotask
requestAnimationFrame cancelAnimationFrame structuredClone crypto performance
atob btoa window document navigator location history localStorage
sessionStorage Intl WebAssembly SharedArrayBuffer
Float32Array Float64Array Int8Array Int16Array Int32Array
Uint8Array Uint8ClampedArray Uint16Array Uint32Array
process module require exports __dirname __filename
`.split(/\s+/).filter(Boolean));

// HTML tags, which appear as JSXIdentifier and are not names in scope. Only
// elements whose tag starts lowercase are treated as tags — an uppercase JSX
// name is a component and must be imported or declared, which is the half of
// this check that actually catches a bad split.
const JSX_TAGS = new Set(['div', 'span', 'a', 'p', 'ul', 'ol', 'li', 'pre',
    'code', 'strong', 'em', 'b', 'i', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5',
    'h6', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'form', 'input',
    'label', 'button', 'img', 'svg', 'path', 'section', 'header', 'footer',
    'nav', 'main']);

// ---------------------------------------------------------------------------
// parser
// ---------------------------------------------------------------------------
async function loadParser() {
    const attempts = [];
    // Resolution is anchored per directory: the repo root for acorn, frontend/
    // for anything the web build carries. Anchoring at this script's own
    // directory would miss both, because scripts/ has no node_modules.
    const requireFrom = (dir) => createRequire(path.join(dir, 'anchor.js'));
    try {
        const req = requireFrom(ROOT);
        const acorn = req('acorn');
        const jsx = req('acorn-jsx');
        return {
            kind: 'acorn',
            parse: (text) => acorn.Parser.extend(jsx()).parse(text, {
                ecmaVersion: 'latest', sourceType: 'module', locations: true
            })
        };
    } catch (e) {
        attempts.push(`acorn + acorn-jsx (from ${ROOT}): ${e.message.split('\n')[0]}`);
    }
    try {
        const parser = requireFrom(path.join(ROOT, 'frontend'))('@babel/parser');
        return {
            kind: 'babel',
            parse: (text) => parser.parse(text, {
                sourceType: 'module',
                plugins: ['jsx'],
                errorRecovery: false,
                allowReturnOutsideFunction: false
            }).program
        };
    } catch (e) {
        attempts.push(`@babel/parser (from ${path.join(ROOT, 'frontend')}): `
            + e.message.split('\n')[0]);
    }
    return { kind: null, attempts };
}

// ---------------------------------------------------------------------------
// walking
// ---------------------------------------------------------------------------

/** Binding positions: everything on the left of `=`, every parameter, every
 *  import name, every catch binding. */
function patternNames(node, out) {
    if (!node) return;
    switch (node.type) {
        case 'Identifier': out.add(node.name); break;
        case 'ObjectPattern':
            for (const pr of node.properties) {
                if (pr.type === 'RestElement') patternNames(pr.argument, out);
                // acorn nests under value; babel under value as well, but a
                // getter/setter property in a pattern is not a binding.
                else patternNames(pr.value, out);
            }
            break;
        case 'ArrayPattern':
            for (const el of node.elements) patternNames(el, out);
            break;
        case 'RestElement': patternNames(node.argument, out); break;
        case 'AssignmentPattern': patternNames(node.left, out); break;
        default: break;
    }
}

function collect(node, decl, refs) {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
        for (const c of node) collect(c, decl, refs);
        return;
    }
    if (typeof node !== 'object' || !node.type) return;
    const t = node.type;

    if (t === 'ImportSpecifier' || t === 'ImportDefaultSpecifier'
        || t === 'ImportNamespaceSpecifier' || t === 'ExportSpecifier') {
        // The local binding is the only side of the specifier that is a name
        // in this file; `import { a as b }` declares b.
        patternNames(node.local ?? node.exported, decl);
        return;
    }
    if (t === 'VariableDeclarator') {
        patternNames(node.id, decl);
        collect(node.init, decl, refs);
        return;
    }
    if (t === 'FunctionDeclaration' || t === 'FunctionExpression'
        || t === 'ArrowFunctionExpression') {
        if (node.id) patternNames(node.id, decl);
        for (const p of node.params) patternNames(p, decl);
        collect(node.body, decl, refs);
        return;
    }
    if (t === 'ClassDeclaration' || t === 'ClassExpression') {
        if (node.id) patternNames(node.id, decl);
        collect(node.body, decl, refs);
        return;
    }
    if (t === 'CatchClause') {
        patternNames(node.param, decl);
        collect(node.body, decl, refs);
        return;
    }
    if (t === 'LabeledStatement') { collect(node.body, decl, refs); return; }
    if (t === 'BreakStatement' || t === 'ContinueStatement') {
        // A label is not a variable, and its name would read as a free one.
        return;
    }

    // Object / class members. acorn calls an object literal entry Property,
    // babel calls it ObjectProperty; a plain key is a name, not a reference,
    // so only a shorthand or a computed key is evaluated.
    if (t === 'Property' || t === 'ObjectProperty') {
        if (node.shorthand || node.computed) {
            collect(node.key.type === 'Identifier' && !node.computed
                && !node.shorthand ? null : node.key, decl, refs);
        }
        if (node.kind === 'get' || node.kind === 'set') collect(node.value, decl, refs);
        else collect(node.value, decl, refs);
        return;
    }
    if (t === 'MethodDefinition' || t === 'PropertyDefinition'
        || t === 'ClassMethod' || t === 'ClassProperty') {
        if (node.computed) collect(node.key, decl, refs);
        collect(node.value, decl, refs);
        return;
    }
    if (t === 'MemberExpression') {
        collect(node.object, decl, refs);
        if (node.computed) collect(node.property, decl, refs);
        return;
    }
    if (t === 'ChainExpression' || t === 'OptionalMemberExpression') {
        collect(node.object ?? node.expression, decl, refs);
        if (node.computed) collect(node.property, decl, refs);
        return;
    }
    if (t === 'OptionalCallExpression' || t === 'CallExpression') {
        collect(node.callee, decl, refs);
        collect(node.arguments, decl, refs);
        return;
    }
    if (t === 'NewExpression') {
        collect(node.callee, decl, refs);
        collect(node.arguments, decl, refs);
        return;
    }
    if (t === 'AssignmentExpression' && node.left && node.left.type === 'MemberExpression') {
        collect(node.left, decl, refs);
        collect(node.right, decl, refs);
        return;
    }

    if (t === 'Identifier') { refs.push(node); return; }
    if (t === 'JSXIdentifier') { refs.push(node); return; }
    if (t === 'JSXMemberExpression') { collect(node.object, decl, refs); return; }
    if (t === 'JSXNamespacedName') { return; }
    if (t === 'JSXAttribute') { collect(node.value, decl, refs); return; }
    if (t === 'JSXOpeningElement' || t === 'JSXClosingElement') {
        const n = node.name;
        if (n && n.type === 'JSXIdentifier' && /^[a-z]/.test(n.name)) {
            // A tag: its own name is not a reference, its attributes are.
            for (const a of node.attributes || []) collect(a, decl, refs);
            if (t === 'JSXOpeningElement') collect(node.children, decl, refs);
            return;
        }
    }

    for (const k of Object.keys(node)) {
        // loc/range/start/end/regex carry positions, and babel's `extra`
        // carries the raw source text of a literal — none of them are names.
        if (k === 'type' || k === 'loc' || k === 'start' || k === 'end'
            || k === 'range' || k === 'regex' || k === 'extra') continue;
        collect(node[k], decl, refs);
    }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const parser = await loadParser();
if (!parser.kind) {
    console.error('verify-jsx-scope: no JavaScript parser could be loaded, so '
        + 'nothing was checked.');
    for (const a of parser.attempts) console.error(`  tried ${a}`);
    console.error('\nInstall one of them, then re-run:');
    console.error(`  npm install --prefix ${ROOT} --save-dev acorn acorn-jsx`);
    process.exit(2);
}

const files = process.argv.slice(2).map(f => path.resolve(ROOT, f));
if (!files.length) files.push(...DEFAULT_FILES.map(f => path.resolve(ROOT, f)));

let problems = 0;
for (const file of files) {
    const text = readFileSync(file, 'utf8');
    let ast;
    try {
        ast = parser.parse(text);
    } catch (e) {
        console.log(`PARSE FAIL ${path.relative(ROOT, file)}: ${e.message.split('\n')[0]}`);
        problems++;
        continue;
    }
    const decl = new Set();
    const refs = [];
    collect(ast, decl, refs);
    const miss = new Map();
    for (const r of refs) {
        const n = r.name;
        if (decl.has(n) || GLOBALS.has(n)) continue;
        // Lowercase JSX tags were already skipped by the walker; this catches a
        // tag name that also appears in an attribute value expression.
        if (/^[a-z]/.test(n) && JSX_TAGS.has(n)) continue;
        if (!miss.has(n)) miss.set(n, r.loc ? r.loc.start.line : 0);
    }
    if (miss.size) {
        console.log(`\n${path.relative(ROOT, file)}`);
        for (const [n, ln] of [...miss].sort((a, b) => a[1] - b[1])) {
            console.log(`  line ${ln}: ${n} — not imported and not declared here`);
        }
        problems++;
    } else {
        console.log(`OK ${path.relative(ROOT, file)}`);
    }
}

console.log(`\nverify-jsx-scope: ${files.length - problems}/${files.length} files clean `
    + `(parser: ${parser.kind})`);
if (problems) {
    console.log('Every name above has to arrive as an import, a prop or a '
        + 'declaration in its own file.');
}
process.exit(problems ? 1 : 0);
