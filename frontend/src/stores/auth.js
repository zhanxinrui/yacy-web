// src/stores/auth.js
// Auth state management
import { create } from 'zustand';
import { authApi, configApi } from '../services/api.js';

export const useAuth = create((set, get) => ({
    account: null,
    // `localhost` mirrors what the backend told us on /api/auth/me — when
    // true the request bypassed auth (Electron desktop client always lands
    // here). Used by App.jsx to decide whether to enforce RequireAuth.
    localhost: false,
    // Mirror of yacy.conf `auth.required`. Fetched on boot so the SPA can
    // decide whether to redirect anonymous visitors to /login.
    authRequired: false,
    token: localStorage.getItem('yacy_token') || null,
    loading: false,
    error: null,

    async login(username, password) {
        set({ loading: true, error: null });
        try {
            const res = await authApi.login(username, password);
            const { token, username: user, role } = res.data;
            localStorage.setItem('yacy_token', token);
            set({
                account: { username: user, role },
                // Login is always via the same backend, but the session may be
                // served from a LAN host so localhost may legitimately be false.
                token,
                loading: false
            });
            return true;
        } catch (e) {
            set({ error: e.response?.data?.error || 'Login failed', loading: false });
            return false;
        }
    },

    async logout() {
        try { await authApi.logout(); } catch (_) { /* ignore */ }
        localStorage.removeItem('yacy_token');
        set({ account: null, token: null });
    },

    async fetchMe() {
        try {
            const res = await authApi.me();
            set({
                account: res.data.account,
                localhost: !!res.data.localhost
            });
        } catch (_) { /* ignore */ }
    },

    async fetchAuthRequired() {
        try {
            const r = await configApi.getKey('auth.required');
            // Config values come back as strings from the key/value store.
            // !!'false' === true, so a coerced boolean would flip the meaning
            // of the setting every time and lock the SPA into the login
            // screen. Compare as a string instead.
            const raw = String(r.data.value ?? '').trim().toLowerCase();
            const truthy = raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
            set({ authRequired: truthy });
        } catch (_) {
            set({ authRequired: false });
        }
    }
}));
