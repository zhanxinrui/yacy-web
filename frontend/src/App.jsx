// src/App.jsx
import React, { useEffect, useMemo } from 'react';
import { Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { Layout, Menu, Spin } from 'antd';
import {
    HomeOutlined, SearchOutlined, DashboardOutlined, GlobalOutlined,
    SettingOutlined, BarChartOutlined, BookOutlined, ClusterOutlined,
    ApiOutlined, SafetyOutlined, MessageOutlined, FileSearchOutlined,
    UserOutlined
} from '@ant-design/icons';
import { useAuth } from './stores/auth.js';
import { useTranslation } from './hooks/useTranslation.js';
import LanguageSwitcher from './components/LanguageSwitcher.jsx';
import HomePage from './pages/HomePage.jsx';
import SearchPage from './pages/SearchPage.jsx';
import StatusPage from './pages/StatusPage.jsx';
import CrawlPage from './pages/CrawlPage.jsx';
import IndexPage from './pages/IndexPage.jsx';
import NetworkPage from './pages/NetworkPage.jsx';
import ConfigPage from './pages/ConfigPage.jsx';
import PerformancePage from './pages/PerformancePage.jsx';
import AIPage from './pages/AIPage.jsx';
import BookmarksPage from './pages/BookmarksPage.jsx';
import MessagesPage from './pages/MessagesPage.jsx';
import BlacklistPage from './pages/BlacklistPage.jsx';
import APIPage from './pages/APIPage.jsx';
import AccountPage from './pages/AccountPage.jsx';
import LoginPage from './pages/LoginPage.jsx';

const { Header, Sider, Content } = Layout;

// Canonical menu → route mapping. Order is also the visible order.
// `key` MUST match a real path so Ant Design's `selectedKeys` can
// highlight the active item. Keeping it as data lets us add a
// "Reset navigation state" handler in one place if we ever need it.
const MENU_ITEMS = [
    { path: '/',              icon: HomeOutlined,        labelKey: 'menu.home' },
    { path: '/search',        icon: SearchOutlined,      labelKey: 'menu.search' },
    { path: '/status',        icon: DashboardOutlined,   labelKey: 'menu.status' },
    { path: '/crawl',         icon: GlobalOutlined,      labelKey: 'menu.crawl' },
    { path: '/index',         icon: FileSearchOutlined,  labelKey: 'menu.index' },
    { path: '/network',       icon: ClusterOutlined,     labelKey: 'menu.network' },
    { path: '/bookmarks',     icon: BookOutlined,         labelKey: 'menu.bookmarks' },
    { path: '/messages',      icon: MessageOutlined,     labelKey: 'menu.messages' },
    { path: '/ai',            icon: ApiOutlined,         labelKey: 'menu.ai' },
    { path: '/performance',   icon: BarChartOutlined,    labelKey: 'menu.performance' },
    { path: '/blacklist',     icon: SafetyOutlined,      labelKey: 'menu.blacklist' },
    { path: '/account',       icon: UserOutlined,        labelKey: 'menu.account' },
    { path: '/config',        icon: SettingOutlined,     labelKey: 'menu.config' },
    { path: '/api-explorer',  icon: ApiOutlined,         labelKey: 'menu.api' }
];

/**
 * Compute which top-level menu item should be highlighted given the
 * current URL. The longest matching prefix wins so e.g. `/search/foo`
 * still highlights `Search`, and `/status` only highlights itself.
 */
function _resolveSelectedKey(currentPath) {
    if (!currentPath) return '/';
    let best = '/';
    for (const item of MENU_ITEMS) {
        if (currentPath === item.path || currentPath.startsWith(item.path + '/')) {
            if (item.path.length > best.length) best = item.path;
        }
    }
    return best;
}

function MainLayout({ children }) {
    const { account, logout } = useAuth();
    const { t } = useTranslation();
    const navigate = useNavigate();
    const location = useLocation();

    // Sync the menu's selected item with the current URL. Without this
    // the highlight stays on whatever was clicked first because Ant
    // Design's Menu is uncontrolled by default.
    const selectedKey = _resolveSelectedKey(location.pathname);

    const menuItems = useMemo(
        () => MENU_ITEMS.map((item) => ({
            key: item.path,
            icon: React.createElement(item.icon),
            label: t(item.labelKey)
        })),
        [t]
    );

    // Single left-click handler. We deliberately use `navigate()` instead
    // of wrapping each label in `<a href>` so React Router can do an
    // SPA-side transition — the previous `<a href>` approach forced a full
    // page reload on every click, which is what produced the white
    // screen during the brief `<Spin />` window while fetchMe/fetchAuthRequired
    // re-ran on the new page.
    //
    // The Menu's `label` is plain text now, so Cmd-click / middle-click
    // no longer opens a new tab. Trade-off accepted: desktop Electron
    // windows don't really benefit from new-tab behaviour, and the SPA
    // navigation is dramatically faster than the previous hard reload.
    const onMenuClick = ({ key }) => navigate(key);

    return (
        <Layout className="app-layout">
            <Header className="yacy-header" style={{ display: 'flex', alignItems: 'center', padding: '0 24px' }}>
                <div className="yacy-logo">
                    <span>{t('common.appName')}</span>
                    <span className="tagline">{t('common.tagline')}</span>
                </div>
                <div style={{ flex: 1 }} />
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginRight: 16 }}>
                    <LanguageSwitcher type="text" />
                </div>
                {account ? (
                    <span style={{ color: 'white' }}>
                        {account.username} ({account.role}) ·{' '}
                        <a onClick={logout} style={{ color: 'white', textDecoration: 'underline', cursor: 'pointer' }}>{t('common.logout')}</a>
                    </span>
                ) : (
                    <a
                        onClick={(e) => { e.preventDefault(); navigate('/login'); }}
                        href="/login"
                        style={{ color: 'white', cursor: 'pointer' }}
                    >{t('common.login')}</a>
                )}
            </Header>
            <Layout>
                <Sider width={240} style={{ background: '#fff' }}>
                    <Menu
                        mode="inline"
                        selectedKeys={[selectedKey]}
                        onClick={onMenuClick}
                        style={{ height: '100%', borderRight: 0 }}
                        items={menuItems}
                    />
                </Sider>
                <Content style={{ padding: 24, overflow: 'auto' }}>
                    {children}
                </Content>
            </Layout>
        </Layout>
    );
}

export default function App() {
    const { account, localhost, authRequired, fetchMe, fetchAuthRequired } = useAuth();
    const [ready, setReady] = React.useState(false);
    const { t } = useTranslation();

    useEffect(() => {
        // Probe identity and config in parallel — /api/auth/me always succeeds
        // (it's in PUBLIC_API_PATHS), and /api/config/auth.required is only
        // blocked when `auth.required` is on AND caller isn't logged in. If
        // that fetch 401s we just leave authRequired=false and the SPA stays
        // unlocked.
        Promise.all([fetchMe(), fetchAuthRequired()]).finally(() => setReady(true));
    }, []);

    if (!ready) {
        // IMPORTANT: Antd's <Spin> only honours the `tip` prop in `nested` or
        // `fullscreen` mode. In normal mode the tip text is silently dropped
        // and only the small spinner icon renders — which on a white
        // background is so inconspicuous the user reads the page as
        // "completely blank white screen" during the (re-)boot window.
        //
        // Render an explicit loading screen with both a large spinner AND
        // readable text so it's unambiguous what the app is doing. This
        // also survives even if the user re-runs an old installer that
        // pre-dates the SPA-navigation fix.
        return (
            <div
                role="status"
                aria-live="polite"
                style={{
                    position: 'fixed',
                    inset: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 16,
                    background: '#f5f7fa',
                    color: '#1f2937',
                    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                    zIndex: 9999
                }}
            >
                <Spin size="large" />
                <div style={{ fontSize: 18, fontWeight: 500 }}>
                    {t('common.loading')} {t('common.appName')}…
                </div>
                <div style={{ fontSize: 13, color: '#6b7280' }}>
                    {t('common.appName')} v2.0.0
                </div>
            </div>
        );
    }

    // Detect Electron renderer so we never force the desktop app to the
    // login screen even if the backend `/api/auth/me` endpoint fails to
    // report `localhost: true` for some reason. In a normal web browser the
    // value comes from the server; here we trust the User-Agent fallback.
    const isElectronRenderer = typeof window !== 'undefined'
        && !!(window.electron || (typeof navigator !== 'undefined'
            && /Electron/i.test(navigator.userAgent || '')));

    // When auth.required is on and the visitor is unauthenticated AND not on
    // localhost (Electron desktop always falls through this branch), force
    // them to /login. `/login` itself stays reachable so the form can render.
    const isLoginPath = window.location.pathname === '/login';
    const effectiveLocalhost = !!(localhost || isElectronRenderer);
    const needsLogin = authRequired && !account && !effectiveLocalhost;
    if (needsLogin && !isLoginPath) {
        return <Navigate to="/login" replace />;
    }

    return (
        <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/" element={<MainLayout><HomePage /></MainLayout>} />
            <Route path="/search" element={<MainLayout><SearchPage /></MainLayout>} />
            <Route path="/search/:query" element={<MainLayout><SearchPage /></MainLayout>} />
            <Route path="/status" element={<MainLayout><StatusPage /></MainLayout>} />
            <Route path="/crawl" element={<MainLayout><CrawlPage /></MainLayout>} />
            <Route path="/index" element={<MainLayout><IndexPage /></MainLayout>} />
            <Route path="/network" element={<MainLayout><NetworkPage /></MainLayout>} />
            <Route path="/bookmarks" element={<MainLayout><BookmarksPage /></MainLayout>} />
            <Route path="/messages" element={<MainLayout><MessagesPage /></MainLayout>} />
            <Route path="/ai" element={<MainLayout><AIPage /></MainLayout>} />
            <Route path="/performance" element={<MainLayout><PerformancePage /></MainLayout>} />
            <Route path="/blacklist" element={<MainLayout><BlacklistPage /></MainLayout>} />
            <Route path="/account" element={<MainLayout><AccountPage /></MainLayout>} />
            <Route path="/config" element={<MainLayout><ConfigPage /></MainLayout>} />
            <Route path="/api-explorer" element={<MainLayout><APIPage /></MainLayout>} />
            <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    );
}