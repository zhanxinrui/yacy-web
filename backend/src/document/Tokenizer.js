// src/document/Tokenizer.js
// Text tokenizer & token analyzer. Mirrors net.yacy.document.Tokenizer
import { parse as parseDomain } from 'tldts';

const STOP_WORDS = new Set([
    'a','an','the','and','or','but','if','then','else','of','to','in','on','at',
    'by','for','with','from','up','down','out','over','under','again','further',
    'is','are','was','were','be','been','being','have','has','had','having',
    'do','does','did','doing','i','you','he','she','it','we','they','them','their',
    'me','him','her','us','my','your','his','its','our','this','that','these',
    'those','as','am','not','no','can','will','would','should','could','may',
    'might','must','shall','about','into','through','during','before','after',
    'above','below','so','than','also','too','very','just','such','only','own',
    'same','any','all','each','few','more','most','other','some','what','which',
    'who','whom','when','where','why','how','here','there','now','all','each',
    's','t','m','d','ll','re','ve','y','don'
]);

/**
 * Tokenize a piece of text. Returns an array of normalized terms.
 */
export function tokenize(text, options = {}) {
    const {
        minLength = 2,
        maxLength = 30,
        removeStopWords = true,
        lowercase = true,
        stem = false,
        keepNumbers = true
    } = options;
    if (!text) return [];
    const s = lowercase ? text.toLowerCase() : text;
    // Split on non-word characters but keep intra-word dots
    const raw = s.split(/[^a-zA-Z0-9_\u00C0-\u024F\u4E00-\u9FFF]+/);
    const out = [];
    for (const tok of raw) {
        if (!tok) continue;
        if (tok.length < minLength) continue;
        if (tok.length > maxLength) continue;
        if (!keepNumbers && /^\d+$/.test(tok)) continue;
        if (removeStopWords && STOP_WORDS.has(tok.toLowerCase())) continue;
        if (/^[a-z]+$/.test(tok) && tok.length < 3) continue;
        out.push(tok);
    }
    return out;
}

/**
 * Compute term frequency from text.
 */
export function termFrequency(text, options = {}) {
    const tokens = tokenize(text, options);
    const tf = new Map();
    for (const t of tokens) {
        tf.set(t, (tf.get(t) || 0) + 1);
    }
    return tf;
}

/**
 * Detect document language using a simple stop-word heuristic.
 */
export function detectLanguage(text) {
    if (!text || text.length < 50) return null;
    const lower = text.toLowerCase();
    // Very basic heuristic using stopword ratios
    const checks = {
        'en': new Set(['the','and','is','in','that','it','for','with','as','on']),
        'de': new Set(['der','die','das','und','ist','mit','von','den','ein','eine']),
        'fr': new Set(['le','la','les','et','est','avec','pour','dans','un','une']),
        'es': new Set(['el','la','los','las','y','es','con','para','un','una']),
        'zh': new Set(['的','了','和','是','在','也','都','有','就','这']),
        'ja': new Set(['の','に','は','を','が','と','で','も','から','まで']),
    };
    let bestLang = null, bestCount = 0;
    for (const [lang, stop] of Object.entries(checks)) {
        let count = 0;
        for (const word of stop) {
            const m = lower.match(new RegExp(`\\b${word}\\b`, 'g'));
            if (m) count += m.length;
        }
        if (count > bestCount) { bestCount = count; bestLang = lang; }
    }
    return bestCount > 3 ? bestLang : null;
}

/**
 * Extract domain from URL.
 */
export function domainOf(url) {
    const d = parseDomain(url);
    return d ? d.domain : null;
}

/**
 * Extract host from URL.
 */
export function hostOf(url) {
    try { return new URL(url).hostname; } catch (_) { return null; }
}

/**
 * Try to detect content doctype from URL.
 */
export function doctypeOf(url) {
    try {
        const u = new URL(url);
        const ext = (u.pathname.split('.').pop() || '').toLowerCase();
        const map = {
            'html': 'html', 'htm': 'html', 'xhtml': 'html',
            'pdf': 'pdf',
            'doc': 'doc', 'docx': 'doc',
            'mp3': 'audio', 'ogg': 'audio', 'wav': 'audio',
            'mp4': 'video', 'webm': 'video', 'mov': 'video',
            'jpg': 'image', 'jpeg': 'image', 'png': 'image', 'gif': 'image', 'webp': 'image', 'svg': 'image',
            'txt': 'text', 'csv': 'text', 'log': 'text',
            'json': 'json',
            'xml': 'xml',
            'rss': 'rss', 'atom': 'atom'
        };
        return map[ext] || 'html';
    } catch (_) { return 'html'; }
}
