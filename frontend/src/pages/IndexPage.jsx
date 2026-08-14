// src/pages/IndexPage.jsx
// Index browser - equivalent to htroot/IndexBrowser.html + Tables_p.html
import React, { useEffect, useState } from 'react';
import {
    Card, Row, Col, Statistic, Input, Button, Table, Tag, Space, Typography,
    Modal, Empty, message, Popconfirm, Tabs
} from 'antd';
import {
    DatabaseOutlined, SearchOutlined, ReloadOutlined, DeleteOutlined,
    FileTextOutlined, LinkOutlined, RiseOutlined, EyeOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { indexApi } from '../services/api.js';

const { Title, Text } = Typography;
const { TabPane } = Tabs;

export default function IndexPage() {
    const [stats, setStats] = useState(null);
    const [urls, setUrls] = useState([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(25);
    const [searchTerm, setSearchTerm] = useState('');
    const [loading, setLoading] = useState(false);
    const [detail, setDetail] = useState(null);

    const load = async () => {
        setLoading(true);
        try {
            const [s, u] = await Promise.all([
                indexApi.stats(),
                indexApi.urls({ limit: pageSize, offset: (page - 1) * pageSize, q: searchTerm || undefined })
            ]);
            setStats(s.data);
            setUrls(u.data.urls || []);
            setTotal(u.data.total || (u.data.urls || []).length);
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        load();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [page, pageSize]);

    const onSearch = () => {
        setPage(1);
        load();
    };

    const onDelete = async (hash) => {
        try {
            await indexApi.deleteUrl(hash);
            message.success('URL deleted from index');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onClear = async () => {
        try {
            await indexApi.clear();
            message.success('Index cleared');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onShowDetail = async (hash) => {
        try {
            const res = await indexApi.url(hash);
            setDetail(res.data);
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const columns = [
        {
            title: 'Hash',
            dataIndex: 'hash',
            key: 'hash',
            width: 100,
            render: (h) => <Text code style={{ fontSize: 12 }}>{h?.substring(0, 8)}</Text>
        },
        {
            title: 'URL',
            dataIndex: 'url',
            key: 'url',
            ellipsis: true,
            render: (u, r) => (
                <a href={u} target="_blank" rel="noreferrer">
                    {r.title || u}
                </a>
            )
        },
        {
            title: 'Status',
            dataIndex: 'status',
            key: 'status',
            width: 100,
            render: (s) => <Tag color={s === 'indexed' ? 'green' : s === 'failed' ? 'red' : 'default'}>{s}</Tag>
        },
        {
            title: 'Size',
            dataIndex: 'size',
            key: 'size',
            width: 80,
            render: (s) => s ? `${Math.round(s / 1024)} KB` : '-'
        },
        {
            title: 'Language',
            dataIndex: 'language',
            key: 'language',
            width: 80,
            render: (l) => l ? <Tag color="cyan">{l}</Tag> : '-'
        },
        {
            title: 'Fetched',
            dataIndex: 'fetchedAt',
            key: 'fetchedAt',
            width: 120,
            render: (t) => t ? dayjs(t).format('YYYY-MM-DD') : '-'
        },
        {
            title: 'Actions',
            key: 'actions',
            width: 120,
            render: (_, r) => (
                <Space>
                    <Button
                        size="small"
                        icon={<EyeOutlined />}
                        onClick={() => onShowDetail(r.hash)}
                    />
                    <Popconfirm
                        title="Delete this URL?"
                        onConfirm={() => onDelete(r.hash)}
                    >
                        <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                </Space>
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <DatabaseOutlined /> Index Browser
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    Refresh
                </Button>
            </div>

            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title="Total URLs"
                            value={stats?.urls?.total || 0}
                            prefix={<LinkOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title="Indexed"
                            value={stats?.urls?.byStatus?.indexed || 0}
                            valueStyle={{ color: '#3f8600' }}
                            prefix={<FileTextOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title="Total words"
                            value={stats?.index?.totalWords || 0}
                            prefix={<RiseOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title="RWI entries"
                            value={stats?.index?.rwi || 0}
                        />
                    </Card>
                </Col>
            </Row>

            <Card>
                <Tabs
                    tabBarExtraContent={
                        <Popconfirm
                            title="Clear the entire index?"
                            description="This will delete all indexed URLs. This action cannot be undone."
                            onConfirm={onClear}
                            okText="Yes, clear"
                            okType="danger"
                            cancelText="Cancel"
                        >
                            <Button danger size="small">
                                Clear index
                            </Button>
                        </Popconfirm>
                    }
                >
                    <TabPane tab="URLs" key="urls">
                        <div style={{ marginBottom: 16, display: 'flex', gap: 8 }}>
                            <Input
                                placeholder="Search URLs..."
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                onPressEnter={onSearch}
                                allowClear
                                style={{ maxWidth: 400 }}
                            />
                            <Button type="primary" icon={<SearchOutlined />} onClick={onSearch}>
                                Search
                            </Button>
                        </div>
                        <Table
                            dataSource={urls}
                            columns={columns}
                            rowKey="hash"
                            loading={loading}
                            size="small"
                            pagination={{
                                current: page,
                                pageSize,
                                total,
                                showSizeChanger: true,
                                showTotal: (t) => `Total ${t} URLs`,
                                onChange: (p, ps) => { setPage(p); setPageSize(ps); }
                            }}
                            locale={{
                                emptyText: <Empty description="No URLs in index" />
                            }}
                        />
                    </TabPane>
                </Tabs>
            </Card>

            <Modal
                title="URL Details"
                open={!!detail}
                onCancel={() => setDetail(null)}
                footer={[<Button key="close" onClick={() => setDetail(null)}>Close</Button>]}
                width={800}
            >
                {detail && (
                    <pre style={{ background: '#1e1e1e', color: '#d4d4d4', padding: 16, borderRadius: 4, overflow: 'auto', maxHeight: 500 }}>
                        {JSON.stringify(detail, null, 2)}
                    </pre>
                )}
            </Modal>
        </div>
    );
}
