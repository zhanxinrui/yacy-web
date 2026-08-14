// src/template/TemplateEngine.js
// YaCy template engine. Supports:
//   #{list}#...#{/list}#
//   #(...condition)...#value#(...condition)#
//   #[value]#
//   #%path/to/template%#
//   <!--#include virtual="path"-->
//
// Equivalent to net.yacy.server.http.TemplateEngine
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTROOT = path.resolve(__dirname, '..', '..', 'htroot');
const TEMPLATES_DIR = path.join(HTROOT, 'env', 'templates');

/**
 * Recursively render a template with the given serverObjects.
 * @param {string} templateSource - raw template
 * @param {object} serverObjects - has get/put/putList/getList
 * @param {object} helpers - { include, listItem, navigation, ... }
 * @param {object} env - environment: { baseUrl, host, port }
 */
export function render(templateSource, serverObjects, helpers = {}, env = {}) {
    let out = templateSource;
    // Process #%template%# includes (must come first)
    out = out.replace(/#%([^%]+)%#/g, (_, name) => {
        return resolveTemplate(name.trim(), helpers, env);
    });
    // <!--#include virtual="..."--> (deferred until after lists so #[item]# resolves per-iteration)
    // Process #{list}#...#{/list}# blocks (with optional separator)
    out = renderLists(out, serverObjects, helpers, env);
    out = out.replace(/<!--\s*#include\s+virtual="([^"]+)"\s*-->/g, (_, virtual) => {
        return resolveInclude(virtual.trim(), helpers, env, serverObjects);
    });
    // Process #(...condition...)#value#(/...condition)# blocks
    out = renderConditionals(out, serverObjects, env);
    // Process #[value]# (with optional default format specifier)
    out = out.replace(/#\[([^\]]+)\]#/g, (_, expr) => {
        return getExpr(expr, serverObjects, env);
    });
    // Process #{key}#simpleVar substitution
    out = out.replace(/#\{([a-zA-Z0-9_.\-]+)\}#/g, (_, key) => {
        return escapeHtml(serverObjects.get(key, ''));
    });
    return out;
}

function renderLists(template, serverObjects, helpers, env) {
    // Pattern: #{listName}#...#{/listName}#
    // Each iteration uses values like listName_key
    // Optional separator: #{listName}#{sep}#ITEM#{/listName}#
    return template.replace(/#\{([a-zA-Z0-9_.\-]+)\}(?:#\{sep\}#)?([\s\S]*?)#\{\/\1\}#/g, (match, listName, body) => {
        const items = serverObjects.getList(listName) || [];
        if (items.length === 0) return '';
        const sepMatch = body.match(/^(.*?)\#\{sep\}\#([\s\S]*)$/);
        let preSep = '', sep = '', postSep = '';
        if (sepMatch) {
            preSep = sepMatch[1];
            const remainder = sepMatch[2];
            const sepEnd = remainder.lastIndexOf('#{sep}#');
            if (sepEnd >= 0) {
                sep = remainder.slice(0, sepEnd);
                postSep = remainder.slice(sepEnd + '#{sep}#'.length);
            } else {
                postSep = remainder;
            }
        }
        const renderedItems = items.map((item, idx) => {
            const child = makeChildObjects(serverObjects, listName, item, idx);
            const itemBody = sepMatch ? postSep : body;
            return render(itemBody, child, helpers, env);
        });
        return (sepMatch ? preSep : '') + renderedItems.join(sep) + (sepMatch ? '' : '');
    });
}

function renderConditionals(template, serverObjects, env) {
    // Pattern: #(...condition)...#value#(/...condition)#
    // Conditional variants: #(name)#...::...::...#(/name)#
    let out = template;
    let maxIterations = 100;
    while (maxIterations-- > 0) {
        const re = /#\(\s*([a-zA-Z0-9_.\-]+)\s*\)#([\s\S]*?)#\(\/\s*\1\s*\)#/;
        const m = re.exec(out);
        if (!m) break;
        const name = m[1];
        const inner = m[2];
        const value = serverObjects.get(name, '');
        const rendered = pickConditional(inner, value, serverObjects, env);
        out = out.slice(0, m.index) + rendered + out.slice(m.index + m[0].length);
    }
    return out;
}

function pickConditional(inner, value, serverObjects, env) {
    // Variants separated by :: pick based on value.
    // YaCy convention:
    //   Pattern: `#(name)#v0::v1::v2::v3...#(/name)#`
    //     - whichPattern=0 (false): pick v0 (often the default/hidden state)
    //     - whichPattern=1 (true):  pick v1
    //     - whichPattern=N (numeric): pick vN
    //   Pattern: `#(name)#::v1::v2::v3...#(/name)#` (with leading ::)
    //     - whichPattern=0 (false): pick v0='' (empty/hidden)
    //     - whichPattern=1 (true):  pick v1 (first variant)
    //     - whichPattern=N (numeric): pick v(N-1) (since leading :: shifts index)
    if (!inner.includes('::')) {
        // Boolean check: render only if value is truthy
        if (value && value !== 'false' && value !== '0') return inner;
        return '';
    }
    let parts = splitConditional(inner);
    // Detect leading :: (pattern with empty first part)
    const hasLeadingEmpty = parts.length > 0 && parts[0] === '';
    let idx;
    if (typeof value === 'boolean') {
        if (value) idx = 1;             // true -> first visible variant (idx=1 if leading ::, else idx=1)
        else idx = 0;                    // false -> default (idx=0)
    } else if (typeof value === 'number') {
        if (hasLeadingEmpty) idx = Math.max(1, Math.min(value + 1, parts.length - 1));
        else idx = Math.max(0, Math.min(value, parts.length - 1));
    } else if (value === 'true') idx = 1;
    else if (value === 'false') idx = 0;
    else if (value === '' || value === null || value === undefined) idx = 0;
    else idx = 1;
    let choice = (parts[idx] !== undefined && parts[idx] !== null) ? parts[idx] : parts[parts.length - 1];
    return render(choice, serverObjects, {}, env);
}

function splitConditional(inner) {
    // Split by '::' that are not inside #[...]#, #{...}#, or #(name)...#(/name)#
    const parts = [];
    let depth = 0, current = '';
    for (let i = 0; i < inner.length; i++) {
        // Detect #(name)# opening (followed by alphanumeric name) - increments depth
        if (inner[i] === '#' && inner[i + 1] === '(' && inner[i + 2] !== '/') {
            depth++; current += '#('; i++; continue;
        }
        // Detect #(name)# closing (with /) - decrements depth
        if (inner[i] === '#' && inner[i + 1] === '(' && inner[i + 2] === '/') {
            depth--; current += '#('; i++; continue;
        }
        if (inner[i] === '#' && inner[i + 1] === '[') { depth++; current += inner[i] + inner[i + 1]; i++; continue; }
        if (inner[i] === ']' && inner[i + 1] === '#' && depth > 0) { depth--; current += inner[i] + inner[i + 1]; i++; continue; }
        if (inner[i] === '#' && inner[i + 1] === '{') { depth++; current += inner[i] + inner[i + 1]; i++; continue; }
        if (inner[i] === '}' && inner[i + 1] === '#' && depth > 0) { depth--; current += inner[i] + inner[i + 1]; i++; continue; }
        if (inner.substr(i, 2) === '::' && depth === 0) {
            parts.push(current); current = '';
            i++; continue;
        }
        current += inner[i];
    }
    parts.push(current);
    return parts;
}

function makeChildObjects(parent, listName, item, idx) {
    // Creates a new ServerObjects-like with `listName_key` mappings from item.
    // Also exposes item as if it were directly a serverObject context.
    return {
        get(key, def) {
            // First try item directly
            if (item && typeof item === 'object' && key in item) return item[key];
            // Then look for listName_key
            if (item && typeof item === 'object' && (`${listName}_${key}` in item)) return item[`${listName}_${key}`];
            return parent.get(key, def);
        },
        put(k, v) { parent.put(`${listName}_${k}`, v); },
        containsKey(k) { return (item && typeof item === 'object' && k in item); },
        getList(k) { return parent.getList(k); },
        putList(k, l) { parent.putList(k, l); }
    };
}

function getExpr(expr, serverObjects, env) {
    // Expressions like:
    //   former  (simple value)
    //   query|escape   (filter)
    //   thisaddress
    //   host:port  (template placeholder)
    const trimmed = expr.trim();
    // Handle filters: name|filter1|filter2
    const [name, ...filters] = trimmed.split('|').map(s => s.trim());
    let value = serverObjects.get(name, '');
    for (const filter of filters) {
        value = applyFilter(filter, value, serverObjects, env);
    }
    return escapeHtml(String(value));
}

function applyFilter(filter, value, serverObjects, env) {
    switch (filter) {
        case 'escape': return escapeHtml(value);
        case 'urlencode': return encodeURIComponent(value);
        case 'html': return value; // already escaped
        case 'date': return new Date(parseInt(value, 10)).toISOString();
        case 'env':
            // Replace env vars
            return value.replace(/\$\{([^}]+)\}/g, (_, k) => process.env[k] || '');
        default: return value;
    }
}

function escapeHtml(s) {
    if (s === null || s === undefined) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function resolveTemplate(name, helpers, env) {
    if (name.includes('${')) {
        name = name.replace(/\$\{([^}]+)\}/g, (_, k) => env[k] || '');
    }
    // Includes in YaCy htroot templates use paths like "env/templates/metas.template"
    // which are relative to the htroot directory (NOT env/templates).
    const p = path.join(HTROOT, name);
    try {
        if (!fs.existsSync(p)) return '';
        return fs.readFileSync(p, 'utf8');
    } catch (e) {
        return '';
    }
}

function resolveInclude(virtual, helpers, env, serverObjects) {
    // Strip query string
    const [pathPart, queryPart] = virtual.split('?');
    if (pathPart.includes('${')) {
        return ''; // include with template variables - call server later
    }
    const fullPath = path.join(HTROOT, pathPart);
    try {
        if (!fs.existsSync(fullPath)) return '';
        const content = fs.readFileSync(fullPath, 'utf8');
        // If there's a query string, build a child serverObjects that exposes those params
        // so that #[item]#, #[eventID]# etc. resolve inside the included template.
        let localObjects = serverObjects;
        if (queryPart && serverObjects) {
            const params = Object.fromEntries(new URLSearchParams(queryPart));
            const parent = serverObjects;
            localObjects = {
                get(k, d) {
                    if (k in params) return params[k];
                    return parent.get(k, d);
                },
                put(k, v) { parent.put(k, v); },
                containsKey(k) { return k in params || parent.containsKey(k); },
                getList(k) { return parent.getList(k); },
                putList(k, l) { parent.putList(k, l); }
            };
        }
        return render(content, localObjects, helpers, env);
    } catch (_) {
        return '';
    }
}

/**
 * Load a template file from htroot (e.g., 'Status.html').
 */
export function loadTemplate(name) {
    const p = path.join(HTROOT, name);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p, 'utf8');
}

/**
 * List all templates in htroot.
 */
export function listTemplates() {
    if (!fs.existsSync(HTROOT)) return [];
    return fs.readdirSync(HTROOT);
}

export const HTROOT_PATH = HTROOT;
export const TEMPLATES_PATH = TEMPLATES_DIR;
