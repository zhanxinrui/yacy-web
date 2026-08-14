// src/i18n/index.js
// i18n 入口 - 注册所有语言字典
import zhCN from './zh-CN.js';
import enUS from './en-US.js';

export const SUPPORTED_LANGUAGES = [
    { code: 'zh-CN', name: '简体中文', nativeName: '简体中文', flag: '🇨🇳' },
    { code: 'en-US', name: 'English', nativeName: 'English', flag: '🇺🇸' },
];

export const dictionaries = {
    'zh-CN': zhCN,
    'en-US': enUS,
};

export const DEFAULT_LANGUAGE = 'zh-CN';

export const STORAGE_KEY = 'yacy_language';

export function getStoredLanguage() {
    try {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (stored && dictionaries[stored]) return stored;
    } catch (_) { /* ignore */ }
    return DEFAULT_LANGUAGE;
}