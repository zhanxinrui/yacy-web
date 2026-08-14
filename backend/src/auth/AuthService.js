// src/auth/AuthService.js
// Authentication & authorization. Mirrors net.yacy.http.AdminSecurity + AccountManager
import crypto from 'crypto';
import { getDB } from '../db/database.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { ConcurrentLog } from '../log/ConcurrentLog.js';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.YACY_JWT_SECRET || 'yacy-web-dev-secret-change-me';

function md5(s) {
    return crypto.createHash('md5').update(s).digest('hex');
}

export class AuthService {
    constructor() {
        this.sb = getServerSwitch();
        this._ensureDefaultAdmin();
    }

    _ensureDefaultAdmin() {
        const db = getDB();
        const row = db.prepare('SELECT id FROM accounts WHERE username = ?').get('admin');
        if (!row) {
            const username = this.sb.getConfig('admin.account.username', 'admin');
            const password = this.sb.getConfig('admin.account.password', 'yacy');
            this.createAccount({
                username,
                password,
                role: 'admin',
                properties: { default: true }
            });
            ConcurrentLog.info('AUTH', `Default admin created: ${username}/${password}`);
        }
    }

    /**
     * Create or update an account.
     */
    createAccount(opts) {
        const db = getDB();
        const { username, password, role = 'user', enabled = true, properties = {} } = opts;
        if (!username || !password) throw new Error('username and password required');
        const passwordMd5 = md5(password);
        const existing = db.prepare('SELECT id FROM accounts WHERE username = ?').get(username);
        if (existing) {
            db.prepare(`UPDATE accounts SET password = ?, password_md5 = ?, role = ?, enabled = ?, updated_at = ? WHERE id = ?`)
                .run(password, passwordMd5, role, enabled ? 1 : 0, Date.now(), existing.id);
            return existing.id;
        }
        const id = db.prepare(`
            INSERT INTO accounts(username, password, password_md5, role, enabled, created_at, updated_at, properties)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(username, password, passwordMd5, role, enabled ? 1 : 0, Date.now(), Date.now(), JSON.stringify(properties)).lastInsertRowid;
        return id;
    }

    /**
     * Verify credentials. Returns { username, role } on success or null.
     */
    authenticate(username, password) {
        const db = getDB();
        if (!username || !password) return null;
        const row = db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
        if (!row || !row.enabled) return null;
        const providedMd5 = md5(password);
        if (row.password === password || row.password_md5 === providedMd5) {
            // Update last login
            db.prepare('UPDATE accounts SET last_login = ? WHERE id = ?').run(Date.now(), row.id);
            return {
                username: row.username,
                role: row.role,
                properties: row.properties ? JSON.parse(row.properties) : {}
            };
        }
        return null;
    }

    /**
     * Issue a JWT for the given user.
     */
    issueToken(username, ip) {
        const payload = { username, ip, ts: Date.now() };
        return jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
    }

    /**
     * Verify a JWT. Returns { username } or null.
     */
    verifyToken(token) {
        if (!token) return null;
        try {
            const decoded = jwt.verify(token, JWT_SECRET);
            return decoded;
        } catch (e) {
            return null;
        }
    }

    /**
     * Authenticate from request (cookie Authorization header or session cookie).
     */
    authenticateRequest(req) {
        const auth = req.headers.authorization;
        if (auth) {
            const m = auth.match(/^Bearer\s+(.+)$/);
            if (m) {
                const decoded = this.verifyToken(m[1]);
                if (decoded) return decoded;
            }
        }
        // Session cookie
        if (req.cookies && req.cookies.yacy_session) {
            const db = getDB();
            const session = db.prepare('SELECT * FROM sessions WHERE session_id = ? AND expires_at > ?').get(req.cookies.yacy_session, Date.now());
            if (session) return { username: session.username };
        }
        // Basic auth
        if (auth && auth.startsWith('Basic ')) {
            const b64 = auth.slice(6);
            const decoded = Buffer.from(b64, 'base64').toString('utf8');
            const [user, pass] = decoded.split(':');
            const result = this.authenticate(user, pass);
            if (result) return result;
        }
        return null;
    }

    /**
     * Check if the request is from localhost (which often bypasses auth).
     */
    isLocalhost(req) {
        const ip = req.ip || req.connection?.remoteAddress || '';
        return ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1';
    }

    /**
     * Determine if request is authorized.
     */
    isAuthorized(req, requiredRole = 'user') {
        const account = this.sb.getBoolean('admin.account.allpages', false);
        const local = this.sb.getBoolean('admin.account.localhost', true);
        const auth = this.authenticateRequest(req);
        if (auth) {
            if (requiredRole === 'admin' && auth.role !== 'admin') return false;
            return true;
        }
        // Admin role can be granted without login if account_all_pages = false but the request is localhost
        if (this.isLocalhost(req) && local && requiredRole === 'user') return true;
        return false;
    }

    listAccounts() {
        const db = getDB();
        return db.prepare('SELECT id, username, role, enabled, created_at, updated_at, last_login, last_ip FROM accounts').all();
    }

    deleteAccount(username) {
        const db = getDB();
        db.prepare('DELETE FROM accounts WHERE username = ?').run(username);
    }

    createSession(username, ip, userAgent) {
        const db = getDB();
        const sessionId = crypto.randomBytes(20).toString('hex');
        const expiresAt = Date.now() + 24 * 3600 * 1000;
        db.prepare(`
            INSERT INTO sessions(session_id, username, created_at, expires_at, ip, user_agent)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(sessionId, username, Date.now(), expiresAt, ip, userAgent || '');
        return sessionId;
    }

    destroySession(sessionId) {
        const db = getDB();
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    }

    cleanupSessions() {
        const db = getDB();
        const result = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
        return result.changes;
    }
}

let _instance = null;
export function getAuth() {
    if (!_instance) _instance = new AuthService();
    return _instance;
}
