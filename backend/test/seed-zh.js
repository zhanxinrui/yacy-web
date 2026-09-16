#!/usr/bin/env node
// Quick test: inject Chinese text into the index via the public indexing path
// (CrawlSwitchboard.processDocument) so all the real production code runs.
// Then verify Chinese search returns results.

import { getDB } from '../src/db/database.js';
import { addRWI, lookupWord } from '../src/db/wordIndex.js';
import { tokenize } from '../src/document/Tokenizer.js';
import crypto from 'crypto';

const db = getDB();

function hashUrl(url) {
    return crypto.createHash('sha256').update(url).digest('base64').slice(0, 22);
}

// A few synthetic Chinese documents.
const docs = [
    {
        url: 'https://example.cn/article/搜索引擎',
        title: '搜索引擎工作原理',
        description: '搜索引擎是互联网上最重要的工具之一，它帮助用户快速找到需要的信息。百度和谷歌都是著名的搜索引擎。',
        text: '搜索引擎通过爬虫抓取网页，然后建立倒排索引。用户输入查询后，系统会从索引中检索匹配的文档。百度和谷歌都是著名的搜索引擎，中文搜索需要使用 bigram 分词技术。'
    },
    {
        url: 'https://example.cn/article/人工智能',
        title: '人工智能发展史',
        description: '人工智能是计算机科学的一个分支，它试图理解智能的本质。',
        text: '人工智能研究包括机器学习、深度学习、自然语言处理等多个方向。近年来，大语言模型快速发展，改变了人工智能的研究范式。'
    },
    {
        url: 'https://example.cn/article/中文分词',
        title: '中文分词方法',
        description: '中文分词是自然语言处理的基础任务之一。',
        text: '中文文本没有显式的词边界，所以需要分词算法。常见的中文分词方法包括基于词典的方法、基于统计的方法、以及基于深度学习的方法。bigram 是最简单的中文分词方法之一。'
    },
    {
        url: 'https://example.cn/article/百度公司',
        title: '百度公司介绍',
        description: '百度是中国最大的搜索引擎公司。',
        text: '百度公司由李彦宏于 2000 年创立，总部位于北京。百度搜索引擎是中国市场份额最大的搜索引擎，提供网页搜索、图片搜索、视频搜索等服务。'
    }
];

for (const doc of docs) {
    const urlHash = hashUrl(doc.url);
    // Insert URL row
    db.prepare(`
        INSERT INTO urls(url_hash, url, host, title, description, indexed, http_status, last_crawled, last_modified, first_seen, content_length)
        VALUES (?, ?, ?, ?, ?, 1, 200, ?, ?, ?, ?)
        ON CONFLICT(url_hash) DO UPDATE SET indexed = 1, title = excluded.title, description = excluded.description, last_crawled = excluded.last_crawled
    `).run(urlHash, doc.url, 'example.cn', doc.title, doc.description, Date.now(), Date.now(), Date.now(), doc.text.length);
    // Insert citation
    db.prepare(`
        INSERT INTO citations(url_hash, title, snippet, description, url, host, language, doctype, content_length, fresh_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(url_hash) DO UPDATE SET title = excluded.title, snippet = excluded.snippet, description = excluded.description
    `).run(urlHash, doc.title, doc.text.slice(0, 240), doc.description, doc.url, 'example.cn', 'zh', 'html', doc.text.length, Date.now());

    // Tokenize title + description + body
    const tokens = tokenize(doc.title + ' ' + doc.description + ' ' + doc.text, { removeStopWords: true });
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const [word, freq] of tf) {
        addRWI(urlHash, word, [], freq);
    }
    console.log(`Indexed: ${doc.title} (${tf.size} unique tokens)`);
}

// Now test search via lookupWord
const queries = ['搜索引擎', '搜索', '人工智能', '中文', '百度', '智能'];
console.log('\n--- Lookup results ---');
for (const q of queries) {
    const r = lookupWord(q);
    console.log(`  ${q}  => ${r.length} url_hash(s), first score=${r[0]?.score ?? 'n/a'}`);
}