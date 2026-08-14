// src/App.jsx
import React, { useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { Layout, Menu, Spin } from 'antd';
import {
    HomeOutlined, SearchOutlined, DashboardOutlined, GlobalOutlined,
    SettingOutlined, BarChartOutlined, BookOutlined, ClusterOutlined,
    ApiOutlined, SafetyOutlined, MessageOutlined, FileSearchOutlined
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
import LoginPage from './pages/LoginPage.jsx';

const { Header, Sider, Content } = Layout;

function MainLayout({ children }) {
    const { account, logout } = useAuth();
    const { t } = useTranslation();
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
                    <a href="/login" style={{ color: 'white' }}>{t('common.login')}</a>
                )}
            </Header>
            <Layout>
                <Sider width={240} style={{ background: '#fff' }}>
                    <Menu
                        mode="inline"
                        defaultSelectedKeys={['/']}
                        style={{ height: '100%', borderRight: 0 }}
                        items={[
                            { key: '/', icon: <HomeOutlined />, label: <a href="/">{t('menu.home')}</a> },
                            { key: '/search', icon: <SearchOutlined />, label: <a href="/search">{t('menu.search')}</a> },
                            { key: '/status', icon: <DashboardOutlined />, label: <a href="/status">{t('menu.status')}</a> },
                            { key: '/crawl', icon: <GlobalOutlined />, label: <a href="/crawl">{t('menu.crawl')}</a> },
                            { key: '/index', icon: <FileSearchOutlined />, label: <a href="/index">{t('menu.index')}</a> },
                            { key: '/network', icon: <ClusterOutlined />, label: <a href="/network">{t('menu.network')}</a> },
                            { key: '/bookmarks', icon: <BookOutlined />, label: <a href="/bookmarks">{t('menu.bookmarks')}</a> },
                            { key: '/messages', icon: <MessageOutlined />, label: <a href="/messages">{t('menu.messages')}</a> },
                            { key: '/ai', icon: <ApiOutlined />, label: <a href="/ai">{t('menu.ai')}</a> },
                            { key: '/performance', icon: <BarChartOutlined />, label: <a href="/performance">{t('menu.performance')}</a> },
                            { key: '/blacklist', icon: <SafetyOutlined />, label: <a href="/blacklist">{t('menu.blacklist')}</a> },
                            { key: '/config', icon: <SettingOutlined />, label: <a href="/config">{t('menu.config')}</a> },
                            { key: '/api', icon: <ApiOutlined />, label: <a href="/api-explorer">{t('menu.api')}</a> }
                        ]}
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
    const { account, fetchMe } = useAuth();
    const [ready, setReady] = React.useState(false);
    const { t } = useTranslation();

    useEffect(() => {
        fetchMe().finally(() => setReady(true));
    }, []);

    if (!ready) {
        return (
            <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
                <Spin size="large" tip={`${t('common.loading')} ${t('common.appName')}...`} />
            </div>
        );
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
            <Route path="/config" element={<MainLayout><ConfigPage /></MainLayout>} />
            <Route path="/api-explorer" element={<MainLayout><APIPage /></MainLayout>} />
            <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    );
}