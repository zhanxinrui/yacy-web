// src/utils/HTMLToolkit.js
// HTML utilities - mirroring net.yacy.document.parser.htmlParserScraper
import * as cheerio from 'cheerio';
import sanitizeHtml from 'sanitize-html';
import { getDomain, getSubdomain } from 'tldts';

export function parseHTML(html, baseUrl) {
    const $ = cheerio.load(html || '', { decodeEntities: true, base: baseUrl || '' });
    return $;
}

/**
 * Extract visible text from an HTML document.
 * Inserts whitespace at block boundaries so adjacent text from sibling
 * block elements doesn't run together (e.g. `<h1>Title</h1><p>Text</p>`
 * becomes "Title Text" instead of "TitleText").
 */
export function extractText($) {
    if (!$) return '';
    // Clone to avoid mutating
    const $cl = $.root().clone();
    $cl.find('script,style,noscript,header,footer,nav,svg,template').remove();
    // Cheerio's .text() concatenates adjacent text without separators, so
    // "<h1>A</h1><p>B</p>" becomes "AB". Inject a space before each
    // block-level tag boundary on the serialised HTML, then strip tags.
    const html = $cl.html() || '';
    const blockTags = 'h[1-6]|p|div|li|tr|td|th|br|section|article|header|footer|main|aside|blockquote|pre|hr';
    const spaced = html.replace(
        new RegExp(`<\\/?(?:${blockTags})(?:\\s[^>]*)?>`, 'gi'),
        ' '
    );
    const noTags = spaced.replace(/<[^>]+>/g, ' ');
    return noTags.replace(/\s+/g, ' ').trim();
}

/**
 * Extract text + metadata from a parsed document.
 */
export function extractMetadata($, url) {
    const meta = {
        title: null,
        description: null,
        keywords: null,
        author: null,
        canonical: null,
        language: null,
        openGraph: {},
        twitter: {},
        icons: [],
        jsonLD: [],
        bodyText: ''
    };
    if (!$) return meta;
    // Title
    meta.title = $('head title').first().text().trim() || null;
    if (!meta.title) {
        meta.title = $('meta[property="og:title"]').attr('content') || null;
    }
    // Description
    meta.description = $('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || null;
    // Keywords
    meta.keywords = $('meta[name="keywords"]').attr('content') || null;
    // Author
    meta.author = $('meta[name="author"]').attr('content') || null;
    // Canonical
    const canonical = $('link[rel="canonical"]').attr('href');
    if (canonical) meta.canonical = new URL(canonical, url).toString();
    // Language
    meta.language = $('html').attr('lang') || $('meta[http-equiv="content-language"]').attr('content') || null;
    // OG meta
    $('meta[property^="og:"]').each((_, el) => {
        const k = $(el).attr('property');
        const v = $(el).attr('content');
        if (k && v) meta.openGraph[k.slice(3)] = v;
    });
    // Twitter meta
    $('meta[name^="twitter:"]').each((_, el) => {
        const k = $(el).attr('name');
        const v = $(el).attr('content');
        if (k && v) meta.twitter[k.slice(8)] = v;
    });
    // Icons
    $('link[rel*="icon"]').each((_, el) => {
        const href = $(el).attr('href');
        if (href) {
            try { meta.icons.push(new URL(href, url).toString()); } catch (_) { /* ignore */ }
        }
    });
    // JSON-LD
    $('script[type="application/ld+json"]').each((_, el) => {
        try {
            const data = JSON.parse($(el).html() || '{}');
            if (Array.isArray(data)) meta.jsonLD.push(...data);
            else meta.jsonLD.push(data);
        } catch (_) { /* ignore parse errors */ }
    });
    // Body text
    meta.bodyText = extractText($);
    return meta;
}

/**
 * Extract links from a parsed document.
 */
export function extractLinks($, baseUrl) {
    const links = new Set();
    if (!$) return [];
    const absUrl = (href) => {
        try { return new URL(href, baseUrl).toString(); } catch (_) { return null; }
    };
    $('a[href]').each((_, el) => {
        const href = $(el).attr('href');
        if (!href) return;
        if (href.startsWith('#')) return;
        if (href.startsWith('javascript:')) return;
        if (href.startsWith('mailto:')) return;
        const url = absUrl(href);
        if (url) links.add(url);
    });
    return Array.from(links);
}

/**
 * Strip HTML to plain text safely.
 */
export function stripHTML(html) {
    return sanitizeHtml(html || '', { allowedTags: [], allowedAttributes: {} })
        .replace(/\s+/g, ' ').trim();
}

/**
 * Detect host and tld of a URL.
 */
export function parseHost(url) {
    try {
        const u = new URL(url);
        return {
            host: u.hostname,
            protocol: u.protocol.slice(0, -1),
            port: u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80),
            domain: getDomain(url),
            subdomain: getSubdomain(url)
        };
    } catch (_) {
        return null;
    }
}

/**
 * Extract a snippet from text around the first matching query term.
 *
 * The output is HTML-escaped so that it is safe to embed verbatim into any
 * frontend. Historically this function wrapped matches with `<b>…</b>` so
 * that callers could paste the result straight into innerHTML. We now
 * return plain escaped text and let the frontend render the highlight
 * itself (React / Vue / vanilla). When callers need the legacy `<b>` form
 * they can call `legacyHtmlSnippet` instead.
 */
export function makeSnippet(text, query, maxLen = 240) {
    if (!text) return '';
    if (!query) return escapeHtml(text.slice(0, maxLen));
    const terms = query.split(/\s+/).filter(t => t.length >= 2).map(t => t.toLowerCase());
    if (terms.length === 0) return escapeHtml(text.slice(0, maxLen));
    const lower = text.toLowerCase();
    let idx = -1;
    for (const t of terms) {
        const i = lower.indexOf(t);
        if (i >= 0 && (idx === -1 || i < idx)) idx = i;
    }
    if (idx < 0) {
        return escapeHtml(text.slice(0, maxLen));
    }
    const start = Math.max(0, idx - 80);
    const end = Math.min(text.length, idx + maxLen - 80);
    let snippet = text.slice(start, end);
    snippet = escapeHtml(snippet);
    if (start > 0) snippet = '… ' + snippet;
    if (end < text.length) snippet += ' …';
    return snippet;
}

/**
 * Legacy variant: returns an HTML-escaped snippet with `<b>…</b>` markers
 * around each matching term. Use only when the caller renders via
 * `dangerouslySetInnerHTML` (or `innerHTML`) and the resulting snippet is
 * fully under your control.
 */
export function legacyHtmlSnippet(text, query, maxLen = 240) {
    if (!text) return '';
    const plain = makeSnippet(text, query, maxLen);
    if (!query) return plain;
    const terms = query.split(/\s+/).filter(t => t.length >= 2);
    let out = plain;
    for (const t of terms) {
        const re = new RegExp(`(${escapeRegex(t)})`, 'gi');
        out = out.replace(re, '<b>$1</b>');
    }
    return out;
}

function escapeHtml(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
