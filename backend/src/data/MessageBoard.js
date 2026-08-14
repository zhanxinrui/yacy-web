// src/data/MessageBoard.js
// Peer-to-peer message board. Mirrors net.yacy.data.MessageBoard
import crypto from 'crypto';
import { getDB } from '../db/database.js';

export function createMessage(opts) {
    const db = getDB();
    const messageId = opts.messageId || crypto.randomBytes(12).toString('hex');
    const fromPeer = opts.fromPeer || 'anonymous';
    const toPeer = opts.toPeer || 'all';
    const subject = opts.subject || '(no subject)';
    const content = opts.content || '';
    const status = opts.status || 'unread';
    const threadId = opts.threadId || messageId;
    db.prepare(`
        INSERT INTO messages(message_id, from_peer, to_peer, subject, content, created_at, received_at, status, thread_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET subject = excluded.subject, content = excluded.content
    `).run(messageId, fromPeer, toPeer, subject, content, Date.now(), Date.now(), status, threadId);
    return messageId;
}

export function listMessages({ limit = 100, offset = 0, status = null, threadId = null } = {}) {
    const db = getDB();
    let sql = 'SELECT * FROM messages WHERE 1=1';
    const params = [];
    if (status) { sql += ' AND status = ?'; params.push(status); }
    if (threadId) { sql += ' AND thread_id = ?'; params.push(threadId); }
    sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);
    return db.prepare(sql).all(...params);
}

export function getMessage(id) {
    const db = getDB();
    return db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
}

export function updateMessageStatus(id, status) {
    const db = getDB();
    db.prepare('UPDATE messages SET status = ? WHERE message_id = ?').run(status, id);
}

export function deleteMessage(id) {
    const db = getDB();
    db.prepare('DELETE FROM messages WHERE message_id = ?').run(id);
}

export function messageStats() {
    const db = getDB();
    const total = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
    const unread = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE status = 'unread'").get().c;
    const threads = db.prepare('SELECT COUNT(DISTINCT thread_id) AS c FROM messages').get().c;
    return { total, unread, threads };
}
