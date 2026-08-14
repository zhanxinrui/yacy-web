// src/pages/NetworkPage.jsx
// P2P network page - equivalent to htroot/Network.html
import React, { useEffect, useState } from 'react';
import {
    Card, Row, Col, Statistic, Button, Table, Tag, Space, Typography, message, Tabs, Alert
} from 'antd';
import {
    ClusterOutlined, GlobalOutlined, ReloadOutlined, ApiOutlined,
    SyncOutlined, IdcardOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { peerApi } from '../services/api.js';

const { Title, Text, Paragraph } = Typography;
const { TabPane } = Tabs;

export default function NetworkPage() {
    const [peers, setPeers] = useState([]);
    const [profile, setProfile] = useState(null);
    const [loading, setLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);

    const load = async () => {
        setLoading(true);
        try {
            const [p, m] = await Promise.all([
                peerApi.list(),
                peerApi.profile()
            ]);
            setPeers(p.data.peers || []);
            setProfile(p.data.stats || {});
            // profile
            if (m.data) setProfile((cur) => ({ ...cur, profile: m.data }));
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const t = setInterval(load, 10000);
        return () => clearInterval(t);
    }, []);

    const onRefresh = async () => {
        setRefreshing(true);
        try {
            const res = await peerApi.refresh();
            message.success(`Refreshed ${res.data.refreshed} peers from seed list`);
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setRefreshing(false);
    };

    const columns = [
        {
            title: 'Peer Hash',
            dataIndex: 'hash',
            key: 'hash',
            render: (h) => <Text code style={{ fontSize: 12 }}>{h?.substring(0, 12)}</Text>
        },
        {
            title: 'Name',
            dataIndex: 'name',
            key: 'name'
        },
        {
            title: 'Address',
            dataIndex: 'address',
            key: 'address',
            render: (a, r) => a || (r.ip ? `${r.ip}:${r.port}` : '-')
        },
        {
            title: 'Type',
            dataIndex: 'type',
            key: 'type',
            render: (t) => <Tag color={t === 'senior' ? 'gold' : t === 'junior' ? 'blue' : 'default'}>{t || 'unknown'}</Tag>
        },
        {
            title: 'Status',
            dataIndex: 'status',
            key: 'status',
            render: (s) => <Tag color={s === 'active' ? 'green' : s === 'offline' ? 'red' : 'default'}>{s || 'unknown'}</Tag>
        },
        {
            title: 'Last seen',
            dataIndex: 'lastSeen',
            key: 'lastSeen',
            render: (t) => t ? dayjs(t).fromNow?.() || dayjs(t).format('YYYY-MM-DD HH:mm') : 'never'
        },
        {
            title: 'RWI',
            dataIndex: 'rwiCount',
            key: 'rwiCount',
            render: (c) => c != null ? c.toLocaleString() : '-'
        },
        {
            title: 'LRC',
            dataIndex: 'lrcCount',
            key: 'lrcCount',
            render: (c) => c != null ? c.toLocaleString() : '-'
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <ClusterOutlined /> P2P Network
                </Title>
                <div style={{ flex: 1 }} />
                <Button
                    icon={<SyncOutlined spin={refreshing} />}
                    onClick={onRefresh}
                    loading={refreshing}
                >
                    Refresh seed list
                </Button>
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading} style={{ marginLeft: 8 }}>
                    Refresh
                </Button>
            </div>

            <Alert
                message="Decentralized Search"
                description="YaCy Node operates as a peer in a global decentralized search network. The peer list shows active nodes, their index sizes, and connectivity status."
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />

            {profile && (
                <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
                    <Col xs={12} md={6}>
                        <Card>
                            <Statistic
                                title="My peer hash"
                                value={profile.profile?.hash?.substring(0, 16) || 'unknown'}
                                prefix={<IdcardOutlined />}
                            />
                        </Card>
                    </Col>
                    <Col xs={12} md={6}>
                        <Card>
                            <Statistic
                                title="Total peers"
                                value={peers.length}
                                prefix={<ClusterOutlined />}
                            />
                        </Card>
                    </Col>
                    <Col xs={12} md={6}>
                        <Card>
                            <Statistic
                                title="Active peers"
                                value={peers.filter((p) => p.status === 'active').length}
                                valueStyle={{ color: '#3f8600' }}
                            />
                        </Card>
                    </Col>
                    <Col xs={12} md={6}>
                        <Card>
                            <Statistic
                                title="My position"
                                value={profile.profile?.type || 'junior'}
                                valueStyle={{ color: '#faad14' }}
                            />
                        </Card>
                    </Col>
                </Row>
            )}

            {profile?.profile && (
                <Card title="Peer profile" style={{ marginBottom: 16 }}>
                    <Row gutter={[16, 16]}>
                        <Col xs={24} md={8}>
                            <Text type="secondary">Name: </Text>
                            <Text strong>{profile.profile.name || 'Anonymous'}</Text>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">Address: </Text>
                            <Text strong>{profile.profile.address || `${profile.profile.ip}:${profile.profile.port}`}</Text>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">Type: </Text>
                            <Tag color={profile.profile.type === 'senior' ? 'gold' : 'blue'}>
                                {profile.profile.type || 'junior'}
                            </Tag>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">RWI count: </Text>
                            <Text strong>{(profile.profile.rwiCount || 0).toLocaleString()}</Text>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">LRC count: </Text>
                            <Text strong>{(profile.profile.lrcCount || 0).toLocaleString()}</Text>
                        </Col>
                        <Col xs={24} md={8}>
                            <Text type="secondary">Last seen: </Text>
                            <Text strong>
                                {profile.profile.lastSeen
                                    ? dayjs(profile.profile.lastSeen).format('YYYY-MM-DD HH:mm')
                                    : 'now'}
                            </Text>
                        </Col>
                    </Row>
                </Card>
            )}

            <Card title={<><GlobalOutlined /> Known peers</>}>
                <Table
                    dataSource={peers}
                    columns={columns}
                    rowKey="hash"
                    loading={loading}
                    size="small"
                    pagination={{ pageSize: 20 }}
                    locale={{
                        emptyText: 'No peers known. Try refreshing the seed list.'
                    }}
                />
            </Card>
        </div>
    );
}
