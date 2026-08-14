// src/stores/i18n.js
// i18n 语言状态管理 (Zustand)
import { create } from 'zustand';
import { dictionaries, DEFAULT_LANGUAGE, STORAGE_KEY, getStoredLanguage } from '../i18n';

export const useI18n = create((set, get) => ({
    // 当前语言代码，如 'zh-CN' / 'en-US'
    locale: getStoredLanguage(),

    // 切换语言并持久化到 localStorage
    setLocale: (locale) => {
        if (!dictionaries[locale]) return;
        try {
            localStorage.setItem(STORAGE_KEY, locale);
        } catch (_) { /* ignore */ }
        // 同步更新 <html lang> 属性
        try {
            document.documentElement.setAttribute('lang', locale);
        } catch (_) { /* ignore */ }
        set({ locale });
    },

    // 获取当前字典
    getDict: () => {
        const locale = get().locale || DEFAULT_LANGUAGE;
        return dictionaries[locale] || dictionaries[DEFAULT_LANGUAGE];
    },
}));