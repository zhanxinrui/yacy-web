// src/pages/HomePage.jsx
// 首页 - 带搜索 hero、统计卡片和快速开始
import React, { useEffect, useState } from 'react';
import { Input, Button, Card, Row, Col, Typography, Tag, Space, Spin } from 'antd';
import {
    SearchOutlined, GlobalOutlined, FileSearchOutlined,
    ThunderboltOutlined, ApiOutlined, ClusterOutlined,
    ArrowRightOutlined, RiseOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { statusApi, indexApi, crawlApi, peerApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Paragraph, Text } = Typography;

function StatCard({ label, value, suffix, icon }) {
    return (
        <Card className="stat-card" bordered={false}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {icon}
                <div className="stat-label" style={{ flex: 1 }}>{label}</div>
            </div>
            <div className="stat-value" style={{ marginTop: 4 }}>
                {value ?? <Spin size="small" />}
                {value !== undefined && suffix && <span className="stat-suffix">{suffix}</span>}
            </div>
        </Card>
    );
}

export default function HomePage() {
    const [q, setQ] = useState('');
    const navigate = useNavigate();
    const [status, setStatus] = useState(null);
    const [indexStats, setIndexStats] = useState(null);
    const [crawlStats, setCrawlStats] = useState(null);
    const [peers, setPeers] = useState(null);
    const { t } = useTranslation();

    useEffect(() => {
        const load = async () => {
            try {
                const [s, i, c, p] = await Promise.all([
                    statusApi.getStatus(),
                    indexApi.stats(),
                    crawlApi.stats(),
                    peerApi.list()
                ]);
                setStatus(s.data);
                setIndexStats(i.data);
                setCrawlStats(c.data);
                setPeers(p.data);
            } catch (_) { /* ignore */ }
        };
        load();
        const t = setInterval(load, 10000);
        return () => clearInterval(t);
    }, []);

    const handleSearch = (value) => {
        if (!value) return;
        navigate(`/search?q=${encodeURIComponent(value)}`);
    };

    const totalUrls = indexStats?.urls?.total || 0;
    const totalWords = indexStats?.index?.words ?? indexStats?.index?.totalWords ?? 0;
    const totalRwi = indexStats?.index?.rwi || 0;
    const totalCitations = indexStats?.index?.citations || indexStats?.urls?.citations || 0;
    const peerCount = peers?.stats?.total ?? peers?.total ?? peers?.peers?.length ?? 0;
    const activeCrawls = crawlStats?.byStatus?.running ?? crawlStats?.running ?? 0;
    const finishedCrawls = crawlStats?.byStatus?.finished ?? crawlStats?.finished ?? 0;

    return (
        <div>
            {/* Hero */}
            <div className="search-hero">
                <Title level={1} style={{ color: 'white', margin: 0 }}>
                    {t('home.heroTitle')}
                </Title>
                <div className="subtitle">
                    {t('home.heroSubtitle')}
                </div>
                <div className="search-input">
                    <Input.Search
                        size="large"
                        placeholder={t('home.searchPlaceholder')}
                        value={q}
                        onChange={(e) => setQ(e.target.value)}
                        onSearch={handleSearch}
                        enterButton={
                            <span>
                                <SearchOutlined /> {t('home.searchButton')}
                            </span>
                        }
                        allowClear
                    />
                </div>
                <div style={{ marginTop: 24, opacity: 0.85 }}>
                    <Space size="large" wrap>
                        <span><GlobalOutlined /> {t('home.featureP2P')}</span>
                        <span><FileSearchOutlined /> {t('home.featureFulltext')}</span>
                        <span><ThunderboltOutlined /> {t('home.featureCrawler')}</span>
                        <span><ApiOutlined /> {t('home.featureAPI')}</span>
                    </Space>
                </div>
            </div>

            {/* Stats */}
            <div style={{ padding: 24 }}>
                <Row gutter={[16, 16]}>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label={t('home.statIndexedUrls')}
                            value={totalUrls.toLocaleString()}
                            icon={<FileSearchOutlined style={{ color: '#5090d0' }} />}
                        />
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label={t('home.statIndexedWords')}
                            value={totalWords.toLocaleString()}
                            icon={<RiseOutlined style={{ color: '#52c41a' }} />}
                        />
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label={t('home.statActiveCrawls')}
                            value={activeCrawls}
                            icon={<ThunderboltOutlined style={{ color: '#faad14' }} />}
                        />
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label={t('home.statPeers')}
                            value={peerCount}
                            icon={<ClusterOutlined style={{ color: '#722ed1' }} />}
                        />
                    </Col>
                </Row>

                {/* Quick links */}
                <div style={{ marginTop: 32 }}>
                    <Title level={3}>
                        <ArrowRightOutlined /> {t('home.quickStart')}
                    </Title>
                    <Row gutter={[16, 16]}>
                        <Col xs={24} md={8}>
                            <Card hoverable onClick={() => navigate('/crawl')}>
                                <ThunderboltOutlined style={{ fontSize: 24, color: '#5090d0' }} />
                                <Title level={4} style={{ marginTop: 8 }}>{t('home.quickStartCrawlTitle')}</Title>
                                <Paragraph type="secondary">
                                    {t('home.quickStartCrawlDesc')}
                                </Paragraph>
                            </Card>
                        </Col>
                        <Col xs={24} md={8}>
                            <Card hoverable onClick={() => navigate('/search')}>
                                <SearchOutlined style={{ fontSize: 24, color: '#52c41a' }} />
                                <Title level={4} style={{ marginTop: 8 }}>{t('home.quickStartSearchTitle')}</Title>
                                <Paragraph type="secondary">
                                    {t('home.quickStartSearchDesc')}
                                </Paragraph>
                            </Card>
                        </Col>
                        <Col xs={24} md={8}>
                            <Card hoverable onClick={() => navigate('/api-explorer')}>
                                <ApiOutlined style={{ fontSize: 24, color: '#722ed1' }} />
                                <Title level={4} style={{ marginTop: 8 }}>{t('home.quickStartApiTitle')}</Title>
                                <Paragraph type="secondary">
                                    {t('home.quickStartApiDesc')}
                                </Paragraph>
                            </Card>
                        </Col>
                    </Row>
                </div>

                {/* Server info */}
                {status && (
                    <div style={{ marginTop: 32 }}>
                        <Title level={3}>{t('home.systemSection')}</Title>
                        <Card>
                            <Row gutter={[16, 16]}>
                                <Col xs={24} sm={12} md={8}>
                                    <Text type="secondary">{t('home.systemStatus')}</Text>
                                    <Tag color="green">{status.status || t('home.systemRunning')}</Tag>
                                </Col>
                                <Col xs={24} sm={12} md={8}>
                                    <Text type="secondary">{t('home.systemUptime')}</Text>
                                    <Text strong>
                                        {status.uptime ? Math.floor(status.uptime / 60) + ' min' : '-'}
                                    </Text>
                                </Col>
                                <Col xs={24} sm={12} md={8}>
                                    <Text type="secondary">{t('home.systemVersion')}</Text>
                                    <Text strong>2.0.0 (node)</Text>
                                </Col>
                            </Row>
                        </Card>
                    </div>
                )}
            </div>
        </div>
    );
}