// src/data/DictionaryLoader.js
// Dictionary / wordlist loader. Mirrors net.yacy.document.WordTokenizer / Dictionary
import crypto from 'crypto';
import { getDB } from '../db/database.js';
import { addRWI } from '../db/wordIndex.js';

const DEFAULT_DICT_WORDS = [
    'search','engine','web','internet','browser','index','crawl','server','database','query',
    'document','content','metadata','ranking','result','page','site','host','domain','url',
    'http','https','protocol','link','anchor','text','title','description','keyword','snippet',
    'api','json','xml','html','css','javascript','node','python','java','go','rust','cpp','ruby',
    'react','vue','angular','vite','webpack','babel','typescript','deno','npm','yarn','pnpm',
    'linux','macos','windows','unix','docker','kubernetes','git','github','gitlab','bitbucket',
    'ai','ml','llm','gpt','claude','openai','rag','agent','tool','prompt','embedding','vector',
    'database','sql','nosql','mongodb','redis','postgres','mysql','sqlite','elasticsearch','solr',
    'security','authentication','authorization','oauth','jwt','cookie','session','csrf','xss','csp',
    'network','tcp','udp','dns','http2','http3','quic','tls','ssl','proxy','vpn','firewall','nat'
];

export function ensureDefaultDictionary() {
    const db = getDB();
    const row = db.prepare('SELECT COUNT(*) AS c FROM words').get();
    if (row.c === 0) {
        for (const w of DEFAULT_DICT_WORDS) {
            db.prepare('INSERT OR IGNORE INTO words(word_hash, word, freq) VALUES (?, ?, 1)').run(hash(w), w);
        }
    }
}

function hash(w) {
    return crypto.createHash('sha256').update(w).digest('base64').slice(0, 22);
}

/**
 * Load a wordlist file (one word per line).
 */
export async function loadWordlist(content) {
    const db = getDB();
    const lines = content.split(/\r?\n/);
    let count = 0;
    for (const line of lines) {
        const word = line.trim().toLowerCase();
        if (!word || word.startsWith('#')) continue;
        if (!/^[a-z]{2,30}$/.test(word)) continue;
        try {
            db.prepare('INSERT OR IGNORE INTO words(word_hash, word, freq) VALUES (?, ?, 1)').run(hash(word), word);
            count++;
        } catch (_) { /* skip */ }
    }
    return count;
}

export function dictionaryStats() {
    const db = getDB();
    const total = db.prepare('SELECT COUNT(*) AS c FROM words').get().c;
    const freq = db.prepare('SELECT COALESCE(MAX(freq), 0) AS m, COALESCE(AVG(freq), 0) AS a FROM words').get();
    return { total, maxFreq: freq.m, avgFreq: Math.round(freq.a * 100) / 100 };
}
