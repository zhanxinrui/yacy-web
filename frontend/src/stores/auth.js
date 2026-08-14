// src/stores/auth.js
// Auth state management
import { create } from 'zustand';
import { authApi } from '../services/api.js';

export const useAuth = create((set, get) => ({
    account: null,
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
            set({ account: res.data.account });
        } catch (_) { /* ignore */ }
    }
}));
