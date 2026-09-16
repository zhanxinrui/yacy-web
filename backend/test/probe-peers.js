#!/usr/bin/env node
// Probe every peer we know about and see who actually responds to /solr/select.
// Run with: node test/probe-peers.js
import axios from 'axios';
import https from 'https';
import { getDB } from '../src/db/database.js';
import { ConcurrentLog } from '../src/log/ConcurrentLog.js';

const db = getDB();
const httpsAgent = new https.Agent({ rejectUnauthorized: false });

const rows = db.prepare(`
    SELECT id, peer_hash, peer_name, address, port, last_seen, peer_type
    FROM peers
    WHERE address IS NOT NULL AND address != ''
`).all();
console.log(`Total peers with address: ${rows.length}`);

async function probeOne(p) {
    const proto = (p.port === 443 ? 'https' : 'http');
    const t0 = Date.now();
    try {
        // Try /api/status first (cheap)
        const status = await axios.get(`${proto}://${p.address}:${p.port}/api/status`, {
            timeout: 5000, httpsAgent, validateStatus: () => true
        }).catch(() => null);
        const elapsed = Date.now() - t0;
        if (status && status.status === 200) {
            return { ...p, ok: true, status: status.status, elapsed, protocol: proto };
        }
        // Fallback: try /solr/select?q=test (the actual query endpoint)
        const solr = await axios.get(`${proto}://${p.address}:${p.port}/solr/select?q=test&rows=1&wt=json`, {
            timeout: 5000, httpsAgent, validateStatus: () => true
        }).catch(() => null);
        const elapsed2 = Date.now() - t0;
        if (solr && solr.status === 200) {
            return { ...p, ok: true, status: solr.status, elapsed: elapsed2, protocol: proto, viaSolr: true };
        }
        return { ...p, ok: false, status: status?.status || solr?.status, elapsed: elapsed2, protocol: proto, error: status ? 'status failed' : 'solr failed' };
    } catch (e) {
        return { ...p, ok: false, error: e.code || e.message, elapsed: Date.now() - t0 };
    }
}

// Probe in batches of 20 with concurrency limit.
const results = [];
const batch = 20;
for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    const settled = await Promise.allSettled(slice.map(probeOne));
    for (const s of settled) {
        if (s.status === 'fulfilled') results.push(s.value);
    }
    process.stdout.write(`\rProbed ${Math.min(i + batch, rows.length)}/${rows.length}`);
}
console.log();

const ok = results.filter(r => r.ok);
const fail = results.filter(r => !r.ok);
const errors = {};
for (const f of fail) {
    const k = f.error || `HTTP ${f.status}`;
    errors[k] = (errors[k] || 0) + 1;
}

console.log(`\n=== Results ===`);
console.log(`OK: ${ok.length}, FAIL: ${fail.length}`);
console.log(`\nFailure breakdown:`);
for (const [e, n] of Object.entries(errors).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${e.padEnd(40)} ${n}`);
}

console.log(`\nActive peers (sample):`);
for (const r of ok.slice(0, 10)) {
    console.log(`  ${r.peer_name.padEnd(30)} ${r.address}:${r.port}  ${r.elapsed}ms  ${r.viaSolr ? '(via solr)' : ''}`);
}