import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import enUS from 'antd/locale/en_US';
import App from './App.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import './styles/global.css';
import { useI18n } from './stores/i18n.js';
import { DEFAULT_LANGUAGE } from './i18n/index.js';

// 根据 locale 选择 antd locale
const antdLocaleMap = {
    'zh-CN': zhCN,
    'en-US': enUS,
};

// 启动时同步 <html lang> 属性
try {
    const stored = localStorage.getItem('yacy_language') || DEFAULT_LANGUAGE;
    document.documentElement.setAttribute('lang', stored);
} catch (_) { /* ignore */ }

// 监听 locale 变化并更新 <html lang>
function useHtmlLangSync() {
    const locale = useI18n((s) => s.locale);
    React.useEffect(() => {
        document.documentElement.setAttribute('lang', locale);
    }, [locale]);
}

function Root() {
    useHtmlLangSync();
    const locale = useI18n((s) => s.locale);
    const antdLocale = antdLocaleMap[locale] || antdLocaleMap[DEFAULT_LANGUAGE];

    return (
        <ConfigProvider
            locale={antdLocale}
            theme={{
                algorithm: theme.defaultAlgorithm,
                token: {
                    colorPrimary: '#5090d0',
                    colorInfo: '#5090d0',
                    borderRadius: 4
                }
            }}
        >
            <ErrorBoundary>
                <BrowserRouter>
                    <App />
                </BrowserRouter>
            </ErrorBoundary>
        </ConfigProvider>
    );
}

ReactDOM.createRoot(document.getElementById('root')).render(
    <Root />
);

// ---------------------------------------------------------------------------
// Global last-resort error surface.
//
// React's ErrorBoundary only catches render-phase exceptions inside its tree.
// Anything else (window.onerror from a stray setTimeout, unhandled promise
// rejections from a fetch, third-party scripts) used to leave the Electron
// BrowserWindow as a totally blank white page with no diagnostic at all.
//
// When one of those fires we drop a fixed-position red banner into the DOM
// so the user can at least see the message and report it. We deliberately
// do NOT throw or block — the running app is left alone in case the error
// was transient. Subsequent errors overwrite the banner; that's fine for
// desktop debug purposes.
function _ensureGlobalErrorBanner() {
    if (document.getElementById('__yacy_global_err_banner__')) return;
    const el = document.createElement('div');
    el.id = '__yacy_global_err_banner__';
    el.style.cssText = [
        'position:fixed', 'left:0', 'right:0', 'bottom:0',
        'max-height:40vh', 'overflow:auto',
        'background:#fff1f0', 'color:#5c0011',
        'border-top:2px solid #c0392b',
        'padding:12px 16px', 'font:13px/1.5 Menlo,Consolas,monospace',
        'white-space:pre-wrap', 'word-break:break-word',
        'z-index:2147483647', 'display:none'
    ].join(';');
    document.body.appendChild(el);
}
function _showGlobalError(label, err) {
    try {
        _ensureGlobalErrorBanner();
        const el = document.getElementById('__yacy_global_err_banner__');
        const msg = (err && (err.stack || err.message)) || String(err);
        el.textContent = `[${label}] ${msg}\n\n(把这个屏幕截图贴给我们 / Please screenshot and file a bug.)`;
        el.style.display = 'block';
    } catch (_) { /* ignore — last-resort path must not throw */ }
}

window.addEventListener('error', (ev) => {
    // ev.error is the Error object when available; fall back to ev.message.
    _showGlobalError('window.error', ev.error || ev.message);
});
window.addEventListener('unhandledrejection', (ev) => {
    _showGlobalError('unhandledrejection', ev.reason);
});