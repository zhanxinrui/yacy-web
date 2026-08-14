// src/document/parsers.js
// Document parsers - mirror net.yacy.document.parser.* classes
// Handles various document types: HTML, JSON, XML, plain text, PDF (basic), RSS, Atom.
import * as cheerio from 'cheerio';
import iconv from 'iconv-lite';
import sax from 'sax';
import { parseHTML, extractMetadata, extractLinks, extractText } from '../utils/HTMLToolkit.js';

/**
 * Detect document type from Content-Type header.
 */
export function detectDocType(contentType, url) {
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml')) return 'html';
    if (ct.includes('application/json') || url.endsWith('.json')) return 'json';
    if (ct.includes('application/xml') || ct.includes('text/xml')) return 'xml';
    if (ct.includes('application/rss') || ct.includes('application/atom')) return 'feed';
    if (ct.includes('text/plain')) return 'text';
    if (ct.includes('application/pdf')) return 'pdf';
    if (ct.includes('text/css')) return 'css';
    if (ct.includes('javascript') || ct.includes('ecmascript')) return 'js';
    if (ct.includes('image/')) return 'image';
    if (ct.includes('audio/')) return 'audio';
    if (ct.includes('video/')) return 'video';
    if (url.endsWith('.pdf')) return 'pdf';
    if (url.endsWith('.xml')) return 'xml';
    if (url.endsWith('.json')) return 'json';
    if (url.endsWith('.txt')) return 'text';
    return 'binary';
}

/**
 * Parse any document and return a unified structure:
 *   { title, description, content, links, keywords, author, language, images, ... }
 */
export function parseDocument(buffer, contentType, url) {
    const docType = detectDocType(contentType, url);
    let result;
    try {
        switch (docType) {
            case 'html': result = parseHTMLDoc(buffer, url); break;
            case 'json': result = parseJSONDoc(buffer, url); break;
            case 'xml': result = parseXMLDoc(buffer, url); break;
            case 'feed': result = parseFeedDoc(buffer, url); break;
            case 'text': result = parseTextDoc(buffer, url); break;
            case 'css':
            case 'js':
            case 'image':
            case 'audio':
            case 'video':
            case 'pdf':
            case 'binary': result = { docType, content: '', contentLength: buffer.length }; break;
            default: result = { docType: 'binary', content: '', contentLength: buffer.length };
        }
    } catch (e) {
        result = { docType, error: e.message, content: '', contentLength: buffer.length };
    }
    result.docType = docType;
    result.url = url;
    if (!result.contentLength) result.contentLength = buffer.length;
    return result;
}

function decode(buf, contentType) {
    const m = (contentType || '').match(/charset=([\w\-]+)/i);
    const enc = m ? m[1].toLowerCase() : 'utf-8';
    try {
        if (iconv.encodingExists(enc)) return iconv.decode(buf, enc);
    } catch (_) { /* fallthrough */ }
    return buf.toString('utf8');
}

function parseHTMLDoc(buffer, url) {
    const html = decode(buffer, 'text/html; charset=utf-8');
    const $ = parseHTML(html, url);
    const meta = extractMetadata($, url);
    const links = extractLinks($, url);
    return {
        title: meta.title,
        description: meta.description,
        keywords: meta.keywords,
        author: meta.author,
        language: meta.language,
        canonical: meta.canonical,
        openGraph: meta.openGraph,
        twitter: meta.twitter,
        icons: meta.icons,
        jsonLD: meta.jsonLD,
        content: meta.bodyText,
        links
    };
}

function parseJSONDoc(buffer, url) {
    const text = decode(buffer, 'application/json; charset=utf-8');
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) {
        return { content: text, title: url, description: '', links: [], error: e.message };
    }
    let title = '';
    let description = '';
    let body = text;
    if (typeof parsed === 'object' && parsed !== null) {
        title = parsed.title || parsed.name || parsed['@title'] || '';
        description = parsed.description || parsed.summary || parsed.subtitle || '';
        if (Array.isArray(parsed)) {
            body = parsed.map(item => item.title || item.name || item.text || JSON.stringify(item)).join('\n\n');
        } else {
            // Convert to text representation
            body = JSON.stringify(parsed, null, 2);
        }
    }
    return {
        title: title || url,
        description,
        content: body,
        links: []
    };
}

function parseXMLDoc(buffer, url) {
    const text = decode(buffer, 'application/xml; charset=utf-8');
    return { title: url, description: 'XML document', content: text.slice(0, 1024 * 1024), links: [] };
}

function parseFeedDoc(buffer, url) {
    const text = decode(buffer, 'application/rss+xml; charset=utf-8');
    const parser = sax.parser(true, { trim: true, normalize: true, lowercase: true });
    let currentItem = null;
    let currentField = null;
    const items = [];
    let feedTitle = '';
    let feedDescription = '';
    let channelStarted = false;
    parser.onerror = () => { /* swallow */ };
    parser.onopentag = (node) => {
        const name = node.name;
        if (name === 'item' || name === 'entry') {
            currentItem = { title: '', description: '', link: '', pubDate: '' };
        } else if (currentItem) {
            currentField = name;
        } else if (name === 'channel' || name === 'feed') {
            channelStarted = true;
        } else if (channelStarted && (name === 'title' || name === 'subtitle' || name === 'description')) {
            currentField = name === 'subtitle' ? 'description' : name;
        } else if (channelStarted && name === 'link') {
            currentField = 'link';
        }
    };
    parser.ontext = (text) => {
        if (!text) return;
        if (currentItem && currentField) {
            currentItem[currentField] = (currentItem[currentField] || '') + text;
        } else if (channelStarted && currentField) {
            if (currentField === 'title') feedTitle += text;
            if (currentField === 'description') feedDescription += text;
        }
    };
    parser.onclosetag = (name) => {
        if ((name === 'item' || name === 'entry') && currentItem) {
            items.push(currentItem);
            currentItem = null;
            currentField = null;
        } else if (currentItem && name === currentField) {
            currentField = null;
        } else if (!currentItem && name === currentField) {
            currentField = null;
        }
    };
    try {
        parser.write(text).close();
    } catch (_) { /* ignore */ }
    const content = items.slice(0, 50).map(it =>
        `${it.title}\n${it.link}\n${(it.pubDate || '')}\n${stripHtmlFromText(it.description || '')}`
    ).join('\n\n');
    return {
        title: feedTitle || url,
        description: feedDescription || `RSS/Atom feed with ${items.length} entries`,
        content,
        links: items.map(it => it.link).filter(Boolean)
    };
}

function parseTextDoc(buffer, url) {
    const text = decode(buffer, 'text/plain; charset=utf-8');
    return { title: url.split('/').pop() || url, description: '', content: text, links: [] };
}

function stripHtmlFromText(s) {
    return s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
