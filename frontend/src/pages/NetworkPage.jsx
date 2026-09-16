// src/pages/NetworkPage.jsx
// P2P network page - equivalent to htroot/Network.html
import React, { useEffect, useState } from 'react';
import {
    Card, Row, Col, Statistic, Button, Table, Tag, Space, Typography, message, Alert, Tooltip, Progress, Spin
} from 'antd';
import {
    ClusterOutlined, GlobalOutlined, ReloadOutlined, ApiOutlined,
    SyncOutlined, IdcardOutlined, WifiOutlined, ApiFilled, RadarChartOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { peerApi, searchApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;

export default function NetworkPage() {
    const { t } = useTranslation();
    const [peers, setPeers] = useState([]);
    const [stats, setStats] = useState({ total: 0, active: 0, recentlySeen: 0 });
    const [profile, setProfile] = useState(null);
    const [loading, setLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [p2pSearch, setP2pSearch] = useState({ total: 0, remoteHits: 0, peersQueried: 0, peersOk: 0, lastError: null });
    const [p2pLoading, setP2pLoading] = useState(false);

    const loadPeers = async () => {
        setLoading(true);
        try {
            const [p, m] = await Promise.all([
                peerApi.list(),
                peerApi.profile()
            ]);
            setPeers(p.data.peers || []);
            if (p.data.stats) setStats(p.data.stats);
            if (m.data) setProfile((cur) => ({ ...cur, ...m.data }));
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    const loadP2pSearch = async () => {
        setP2pLoading(true);
        try {
            const res = await searchApi.p2pStatus();
            if (res?.data) setP2pSearch(res.data);
        } catch (_) { /* ignore */ }
        setP2pLoading(false);
    };

    useEffect(() => {
        loadPeers();
        loadP2pSearch();
        const t1 = setInterval(loadPeers, 10000);
        const t2 = setInterval(loadP2pSearch, 15000);
        return () => { clearInterval(t1); clearInterval(t2); };
    }, []);

    const onRefresh = async () => {
        setRefreshing(true);
        try {
            const res = await peerApi.refresh();
            message.success(`${t('networkPage.refreshSuccess')} (${res.data.refreshed})`);
            loadPeers();
        } catch (e) {
            message.error(t('networkPage.refreshFailed') + ': ' + e.message);
        }
        setRefreshing(false);
    };

    // Helper to extract a peer record field regardless of whether the backend
    // returned snake_case (peer_hash) or camelCase (peerHash).
    const f = (row, snake, camel) => row[snake] ?? row[camel] ?? '';

    const columns = [
        {
            title: t('networkPage.peerHash'),
            key: 'peerHash',
            render: (_, r) => <Text code style={{ fontSize: 12 }}>{f(r, 'peer_hash', 'peerHash').substring(0, 12)}</Text>
        },
        {
            title: t('networkPage.peerName'),
            key: 'peerName',
            render: (_, r) => f(r, 'peer_name', 'peerName') || t('networkPage.anonymous')
        },
        {
            title: t('networkPage.peerAddress'),
            key: 'peerAddress',
            render: (_, r) => {
                const a = f(r, 'address', 'address');
                const port = f(r, 'port', 'port');
                return a ? `${a}:${port || 8090}` : '-';
            }
        },
        {
            title: t('networkPage.peerType'),
            key: 'peerType',
            render: (_, r) => {
                const tp = (f(r, 'peer_type', 'peerType') || '').toLowerCase();
                const map = {
                    senior: t('networkPage.typeSenior'),
                    junior: t('networkPage.typeJunior'),
                    principal: t('networkPage.typePrincipal')
                };
                return <Tag color={tp === 'senior' ? 'gold' : tp === 'junior' ? 'blue' : 'default'}>{map[tp] || t('networkPage.typeUnknown')}</Tag>;
            }
        },
        {
            title: t('networkPage.peerStatus'),
            key: 'peerStatus',
            render: (_, r) => {
                const status = r.status || (f(r, 'last_ping', 'lastPing') ? 'idle' : 'offline');
                const map = {
                    active: t('networkPage.statusActive'),
                    idle: t('networkPage.statusIdle'),
                    offline: t('networkPage.statusOffline')
                };
                const color = status === 'active' ? 'green' : status === 'offline' ? 'red' : 'default';
                return <Tag color={color}>{map[status] || t('networkPage.typeUnknown')}</Tag>;
            }
        },
        {
            title: t('networkPage.lastSeen'),
            key: 'lastSeen',
            render: (_, r) => {
                const tm = f(r, 'last_seen', 'lastSeen');
                return tm ? dayjs(tm).format('YYYY-MM-DD HH:mm') : '-';
            }
        },
        {
            title: t('networkPage.lastPing'),
            key: 'lastPing',
            render: (_, r) => {
                const tm = f(r, 'last_ping', 'lastPing');
                if (!tm) return <Text type="secondary">-</Text>;
                const ago = dayjs(tm).fromNow?.() || dayjs(tm).format('YYYY-MM-DD HH:mm');
                return <Text type={Date.now() - tm > 30 * 60 * 1000 ? 'secondary' : undefined}>{ago}</Text>;
            }
        }
    ];

    // Local status counts derived from the freshly-loaded peer records so
    // the bar reflects what the user actually sees in the table.
    const statusCounts = peers.reduce((acc, p) => {
        const s = p.status || (f(p, 'last_ping', 'lastPing') ? 'idle' : 'offline');
        acc[s] = (acc[s] || 0) + 1;
        return acc;
    }, {});
    const reachablePct = stats.total ? Math.round((stats.active / stats.total) * 100) : 0;

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <ClusterOutlined /> {t('networkPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button
                    icon={<SyncOutlined spin={refreshing} />}
                    onClick={onRefresh}
                    loading={refreshing}
                >
                    {t('networkPage.refreshSeed')}
                </Button>
                <Button icon={<ReloadOutlined />} onClick={loadPeers} loading={loading} style={{ marginLeft: 8 }}>
                    {t('common.refresh')}
                </Button>
            </div>

            <Alert
                message={t('networkPage.decentralizedTitle')}
                description={t('networkPage.decentralizedDesc')}
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />

            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('networkPage.totalKnown')}
                            value={stats.total}
                            prefix={<ClusterOutlined />}
                            suffix={<Text type="secondary" style={{ fontSize: 12 }}> / {peers.length} {t('networkPage.shown')}</Text>}
                        />
                        <Progress
                            percent={reachablePct}
                            size="small"
                            status={reachablePct < 10 ? 'exception' : 'normal'}
                            format={(p) => `${p}% ${t('networkPage.reachable')}`}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('networkPage.activePeers')}
                            value={stats.active}
                            valueStyle={{ color: '#3f8600' }}
                            prefix={<WifiOutlined />}
                        />
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('networkPage.recentlySeen')}: {stats.recentlySeen}
                        </Text>
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('networkPage.inactivePeers')}
                            value={stats.total - stats.active}
                            valueStyle={{ color: '#cf1322' }}
                            prefix={<ApiFilled />}
                        />
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('networkPage.idleHint')}: {statusCounts.idle || 0} · {t('networkPage.offlineHint')}: {statusCounts.offline || 0}
                        </Text>
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('networkPage.myPeerHash')}
                            value={profile?.hash?.substring(0, 16) || '-'}
                            prefix={<IdcardOutlined />}
                        />
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {profile?.name || t('networkPage.anonymous')}
                        </Text>
                    </Card>
                </Col>
            </Row>

            <Card
                title={<><RadarChartOutlined /> {t('networkPage.p2pSearchTitle')}</>}
                size="small"
                style={{ marginBottom: 16 }}
                extra={
                    <Tooltip title={t('networkPage.p2pSearchHint')}>
                        <Tag color="purple">{t('networkPage.live')}</Tag>
                    </Tooltip>
                }
            >
                <Spin spinning={p2pLoading}>
                    <Row gutter={[16, 16]}>
                        <Col xs={12} md={6}>
                            <Statistic
                                title={t('networkPage.peersQueried')}
                                value={p2pSearch.peersQueried || 0}
                                suffix={
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                        ({p2pSearch.peerStats?.filter(p => p.kind === 'p2p').length || 0} {t('networkPage.p2pPeers')} + {p2pSearch.peerStats?.filter(p => p.kind === 'public').length || 0} {t('networkPage.publicSources')})
                                    </Text>
                                }
                            />
                        </Col>
                        <Col xs={12} md={6}>
                            <Statistic
                                title={t('networkPage.peersOk')}
                                value={p2pSearch.peersOk || 0}
                                valueStyle={{ color: '#3f8600' }}
                            />
                        </Col>
                        <Col xs={12} md={6}>
                            <Statistic
                                title={t('networkPage.remoteHits')}
                                value={p2pSearch.remoteHits || 0}
                                valueStyle={{ color: '#722ed1' }}
                            />
                        </Col>
                        <Col xs={12} md={6}>
                            <Statistic
                                title={t('networkPage.mergedTotal')}
                                value={(p2pSearch.total || 0) + (p2pSearch.remoteHits || 0)}
                                valueStyle={{ color: '#1677ff' }}
                            />
                        </Col>
                    </Row>
                    {p2pSearch.peerStats && p2pSearch.peerStats.length > 0 && (
                        <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {p2pSearch.peerStats.map((p, i) => (
                                <Tooltip
                                    key={i}
                                    title={`${p.kind === 'public' ? t('networkPage.publicSource') : t('networkPage.p2pPeer')}: ${p.peer || p.peerHash || p.address} (${p.items} ${t('networkPage.items')}, ${p.durationMs}ms${p.error ? `, ${p.error}` : ''})`}
                                >
                                    <Tag
                                        color={p.ok ? (p.kind === 'public' ? 'cyan' : 'purple') : 'default'}
                                        style={{ fontSize: 11 }}
                                    >
                                        {p.kind === 'public' ? t('networkPage.publicIcon') : t('networkPage.p2pIcon')} {p.peer || p.peerHash || p.address}
                                        {!p.ok && ' ⚠'}
                                    </Tag>
                                </Tooltip>
                            ))}
                        </div>
                    )}
                    {p2pSearch.lastError ? (
                        <Alert
                            type="warning"
                            showIcon
                            style={{ marginTop: 12 }}
                            message={t('networkPage.p2pLastError')}
                            description={p2pSearch.lastError}
                        />
                    ) : null}
                </Spin>
            </Card>

            {profile && (
                <Card title={t('networkPage.peerProfile')} style={{ marginBottom: 16 }} size="small">
                    <Row gutter={[16, 16]}>
                        <Col xs={24} md={8}>
                            <Text type="secondary">{t('networkPage.profileName')}</Text>
                            <Text strong>{profile.name || t('networkPage.anonymous')}</Text>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">{t('networkPage.profileAddress')}</Text>
                            <Text strong>{profile.address || (profile.ip ? `${profile.ip}:${profile.port}` : '-')}</Text>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">{t('networkPage.profileType')}</Text>
                            <Tag color={profile.type === 'senior' ? 'gold' : 'blue'}>
                                {profile.type === 'senior' ? t('networkPage.typeSenior') : t('networkPage.typeJunior')}
                            </Tag>
                        </Col>
                    </Row>
                </Card>
            )}

            <Card title={<><GlobalOutlined /> {t('networkPage.knownPeersTitle')}</>}>
                <Table
                    dataSource={peers}
                    columns={columns}
                    rowKey={(r) => f(r, 'peer_hash', 'peerHash')}
                    loading={loading}
                    size="small"
                    pagination={{ pageSize: 20 }}
                    locale={{
                        emptyText: t('networkPage.noPeersHint')
                    }}
                />
            </Card>
        </div>
    );
}