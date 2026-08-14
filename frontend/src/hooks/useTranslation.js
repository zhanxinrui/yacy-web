// src/hooks/useTranslation.js
// 轻量级翻译 hook - 支持点号路径查找 + 变量插值 + fallback
import { useCallback, useMemo } from 'react';
import { useI18n } from '../stores/i18n.js';
import { dictionaries, DEFAULT_LANGUAGE } from '../i18n/index.js';

/**
 * 在对象中按点号路径查找值
 * e.g. lookup({a:{b:'x'}}, 'a.b') -> 'x'
 */
function lookup(obj, path) {
    if (!obj || !path) return undefined;
    const keys = path.split('.');
    let cur = obj;
    for (const k of keys) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[k];
    }
    return cur;
}

/**
 * 字符串插值: 将 {name} 占位符替换为 params 中对应值
 */
function interpolate(str, params) {
    if (!params || typeof str !== 'string') return str;
    return str.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`));
}

/**
 * useTranslation - 返回 t() 翻译函数和当前 locale
 *
 * 用法:
 *   const { t, locale, setLocale } = useTranslation();
 *   <h1>{t('home.heroTitle')}</h1>
 *   <p>{t('home.resultsCount', { count: 5 })}</p>
 */
export function useTranslation() {
    const locale = useI18n((s) => s.locale);
    const setLocale = useI18n((s) => s.setLocale);

    const dict = useMemo(
        () => dictionaries[locale] || dictionaries[DEFAULT_LANGUAGE],
        [locale]
    );
    const fallback = useMemo(() => dictionaries[DEFAULT_LANGUAGE], []);

    /**
     * 翻译函数
     * @param {string} key - 点号分隔的路径，如 'menu.home'
     * @param {object} [params] - 插值参数
     * @param {string} [defaultValue] - 未找到时的回退值（默认为 key 本身）
     */
    const t = useCallback((key, params, defaultValue) => {
        let value = lookup(dict, key);
        // Fallback 到默认语言
        if (value === undefined) value = lookup(fallback, key);
        // 再 fallback 到 defaultValue / key
        if (value === undefined) value = defaultValue !== undefined ? defaultValue : key;
        return interpolate(value, params);
    }, [dict, fallback]);

    return { t, locale, setLocale };
}

export default useTranslation;