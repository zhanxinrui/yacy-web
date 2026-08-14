import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import enUS from 'antd/locale/en_US';
import App from './App.jsx';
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
            <BrowserRouter>
                <App />
            </BrowserRouter>
        </ConfigProvider>
    );
}

ReactDOM.createRoot(document.getElementById('root')).render(
    <Root />
);