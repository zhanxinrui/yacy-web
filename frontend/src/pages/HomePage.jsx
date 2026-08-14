// src/pages/HomePage.jsx
// Home page - landing page with search hero
import React, { useEffect, useState } from 'react';
import { Input, Button, Card, Row, Col, Typography, Tag, Space, Spin, Empty } from 'antd';
import {
    SearchOutlined, GlobalOutlined, FileSearchOutlined,
    ThunderboltOutlined, ApiOutlined, ClusterOutlined,
    ArrowRightOutlined, RiseOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { statusApi, indexApi, crawlApi, peerApi } from '../services/api.js';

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
    const totalWords = indexStats?.index?.totalWords || 0;
    const peerCount = peers?.peers?.length || 0;
    const activeCrawls = crawlStats?.byStatus?.running || 0;

    return (
        <div>
            {/* Hero */}
            <div className="search-hero">
                <Title level={1} style={{ color: 'white', margin: 0 }}>
                    YaCy Node
                </Title>
                <div className="subtitle">
                    Decentralized · Open Source · Privacy-First
                </div>
                <div className="search-input">
                    <Input.Search
                        size="large"
                        placeholder="Search the decentralized web..."
                        value={q}
                        onChange={(e) => setQ(e.target.value)}
                        onSearch={handleSearch}
                        enterButton={
                            <span>
                                <SearchOutlined /> Search
                            </span>
                        }
                        allowClear
                    />
                </div>
                <div style={{ marginTop: 24, opacity: 0.85 }}>
                    <Space size="large" wrap>
                        <span><GlobalOutlined /> P2P Network</span>
                        <span><FileSearchOutlined /> Full-text Search</span>
                        <span><ThunderboltOutlined /> Web Crawler</span>
                        <span><ApiOutlined /> Solr & MCP API</span>
                    </Space>
                </div>
            </div>

            {/* Stats */}
            <div style={{ padding: 24 }}>
                <Row gutter={[16, 16]}>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label="Indexed URLs"
                            value={totalUrls.toLocaleString()}
                            icon={<FileSearchOutlined style={{ color: '#5090d0' }} />}
                        />
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label="Indexed Words"
                            value={totalWords.toLocaleString()}
                            icon={<RiseOutlined style={{ color: '#52c41a' }} />}
                        />
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label="Active Crawls"
                            value={activeCrawls}
                            icon={<ThunderboltOutlined style={{ color: '#faad14' }} />}
                        />
                    </Col>
                    <Col xs={24} sm={12} md={6}>
                        <StatCard
                            label="P2P Peers"
                            value={peerCount}
                            icon={<ClusterOutlined style={{ color: '#722ed1' }} />}
                        />
                    </Col>
                </Row>

                {/* Quick links */}
                <div style={{ marginTop: 32 }}>
                    <Title level={3}>
                        <ArrowRightOutlined /> Quick start
                    </Title>
                    <Row gutter={[16, 16]}>
                        <Col xs={24} md={8}>
                            <Card hoverable onClick={() => navigate('/crawl')}>
                                <ThunderboltOutlined style={{ fontSize: 24, color: '#5090d0' }} />
                                <Title level={4} style={{ marginTop: 8 }}>Start a crawl</Title>
                                <Paragraph type="secondary">
                                    Submit URLs or domains to be indexed by the web crawler.
                                </Paragraph>
                            </Card>
                        </Col>
                        <Col xs={24} md={8}>
                            <Card hoverable onClick={() => navigate('/search')}>
                                <SearchOutlined style={{ fontSize: 24, color: '#52c41a' }} />
                                <Title level={4} style={{ marginTop: 8 }}>Search the index</Title>
                                <Paragraph type="secondary">
                                    Full-text search with ranking, snippets, and suggestions.
                                </Paragraph>
                            </Card>
                        </Col>
                        <Col xs={24} md={8}>
                            <Card hoverable onClick={() => navigate('/api-explorer')}>
                                <ApiOutlined style={{ fontSize: 24, color: '#722ed1' }} />
                                <Title level={4} style={{ marginTop: 8 }}>API Explorer</Title>
                                <Paragraph type="secondary">
                                    Solr-compatible /solr/select, MCP tools, and REST endpoints.
                                </Paragraph>
                            </Card>
                        </Col>
                    </Row>
                </div>

                {/* Server info */}
                {status && (
                    <div style={{ marginTop: 32 }}>
                        <Title level={3}>System</Title>
                        <Card>
                            <Row gutter={[16, 16]}>
                                <Col xs={24} sm={12} md={8}>
                                    <Text type="secondary">Status: </Text>
                                    <Tag color="green">{status.status || 'running'}</Tag>
                                </Col>
                                <Col xs={24} sm={12} md={8}>
                                    <Text type="secondary">Uptime: </Text>
                                    <Text strong>
                                        {status.uptime ? Math.floor(status.uptime / 60) + ' min' : '-'}
                                    </Text>
                                </Col>
                                <Col xs={24} sm={12} md={8}>
                                    <Text type="secondary">Version: </Text>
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
