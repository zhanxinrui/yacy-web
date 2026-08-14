// src/pages/CrawlPage.jsx
// Crawl management page - equivalent to htroot/Crawler.html
import React, { useEffect, useState } from 'react';
import {
    Form, Input, InputNumber, Button, Card, Row, Col, Table, Tag, Space,
    Typography, Modal, message, Popconfirm, Progress, Tabs, Alert
} from 'antd';
import {
    PlusOutlined, GlobalOutlined, PauseOutlined, PlayCircleOutlined,
    DeleteOutlined, ReloadOutlined, ThunderboltOutlined, EyeOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { crawlApi } from '../services/api.js';

const { Title, Text, Paragraph } = Typography;
const { TabPane } = Tabs;

const STATUS_COLORS = {
    queued: 'default',
    running: 'processing',
    finished: 'success',
    failed: 'error',
    paused: 'warning',
    cancelled: 'default'
};

export default function CrawlPage() {
    const [form] = Form.useForm();
    const [crawls, setCrawls] = useState([]);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(false);
    const [creating, setCreating] = useState(false);
    const [filter, setFilter] = useState('all');
    const [detail, setDetail] = useState(null);
    const [detailLoading, setDetailLoading] = useState(false);

    const load = async () => {
        setLoading(true);
        try {
            const [c, s] = await Promise.all([
                crawlApi.list(filter === 'all' ? undefined : filter),
                crawlApi.stats()
            ]);
            setCrawls(c.data.crawls || []);
            setStats(s.data);
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const t = setInterval(load, 5000);
        return () => clearInterval(t);
    }, [filter]);

    const onCreate = async (values) => {
        setCreating(true);
        try {
            const res = await crawlApi.create({
                url: values.url,
                name: values.name,
                depth: values.depth,
                maxPages: values.maxPages,
                maxPagesPerHost: values.maxPagesPerHost,
                maxFileSizeMb: values.maxFileSizeMb
            });
            message.success(`Crawl #${res.data.crawlId} created`);
            form.resetFields();
            load();
        } catch (e) {
            message.error('Failed to create crawl: ' + (e.response?.data?.error || e.message));
        }
        setCreating(false);
    };

    const onPause = async (id) => {
        try {
            await crawlApi.pause(id);
            message.success('Crawl paused');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onResume = async (id) => {
        try {
            await crawlApi.resume(id);
            message.success('Crawl resumed');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onDelete = async (id) => {
        try {
            await crawlApi.delete(id);
            message.success('Crawl deleted');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onShowDetail = async (id) => {
        setDetailLoading(true);
        try {
            const res = await crawlApi.get(id);
            setDetail(res.data);
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setDetailLoading(false);
    };

    const columns = [
        {
            title: 'ID',
            dataIndex: 'id',
            key: 'id',
            width: 60
        },
        {
            title: 'Name',
            dataIndex: 'name',
            key: 'name',
            ellipsis: true
        },
        {
            title: 'URL',
            dataIndex: 'baseUrl',
            key: 'baseUrl',
            ellipsis: true,
            render: (url) => <a href={url} target="_blank" rel="noreferrer">{url}</a>
        },
        {
            title: 'Status',
            dataIndex: 'status',
            key: 'status',
            render: (s) => <Tag color={STATUS_COLORS[s] || 'default'}>{s}</Tag>
        },
        {
            title: 'Progress',
            key: 'progress',
            render: (_, r) => {
                const total = r.maxPages || 1;
                const done = r.processedCount || 0;
                const pct = Math.min(100, Math.round((done / total) * 100));
                return (
                    <Progress
                        percent={pct}
                        size="small"
                        status={r.status === 'failed' ? 'exception' : r.status === 'finished' ? 'success' : 'active'}
                    />
                );
            }
        },
        {
            title: 'Pages',
            key: 'pages',
            render: (_, r) => `${r.processedCount || 0}/${r.maxPages || 0}`
        },
        {
            title: 'Created',
            dataIndex: 'createdAt',
            key: 'createdAt',
            render: (t) => t ? dayjs(t).format('MM-DD HH:mm') : '-'
        },
        {
            title: 'Actions',
            key: 'actions',
            render: (_, r) => (
                <Space size="small">
                    <Button
                        size="small"
                        icon={<EyeOutlined />}
                        onClick={() => onShowDetail(r.id)}
                    />
                    {r.status === 'running' && (
                        <Button
                            size="small"
                            icon={<PauseOutlined />}
                            onClick={() => onPause(r.id)}
                        />
                    )}
                    {(r.status === 'paused' || r.status === 'queued') && (
                        <Button
                            size="small"
                            icon={<PlayCircleOutlined />}
                            onClick={() => onResume(r.id)}
                        />
                    )}
                    <Popconfirm
                        title="Delete this crawl?"
                        onConfirm={() => onDelete(r.id)}
                        okText="Yes"
                        cancelText="No"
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
                    <ThunderboltOutlined /> Crawl Manager
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    Refresh
                </Button>
            </div>

            <Tabs activeKey={filter} onChange={setFilter}>
                <TabPane tab="All" key="all" />
                <TabPane tab="Running" key="running" />
                <TabPane tab="Queued" key="queued" />
                <TabPane tab="Finished" key="finished" />
                <TabPane tab="Failed" key="failed" />
                <TabPane tab="Paused" key="paused" />
            </Tabs>

            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
                {stats && (
                    <>
                        <Col xs={12} md={4}>
                            <Card>
                                <Text type="secondary">Total</Text>
                                <div style={{ fontSize: 24, fontWeight: 600 }}>{stats.total || 0}</div>
                            </Card>
                        </Col>
                        <Col xs={12} md={4}>
                            <Card>
                                <Text type="secondary">Running</Text>
                                <div style={{ fontSize: 24, fontWeight: 600, color: '#5090d0' }}>
                                    {stats.byStatus?.running || 0}
                                </div>
                            </Card>
                        </Col>
                        <Col xs={12} md={4}>
                            <Card>
                                <Text type="secondary">Queued</Text>
                                <div style={{ fontSize: 24, fontWeight: 600, color: '#faad14' }}>
                                    {stats.byStatus?.queued || 0}
                                </div>
                            </Card>
                        </Col>
                        <Col xs={12} md={4}>
                            <Card>
                                <Text type="secondary">Finished</Text>
                                <div style={{ fontSize: 24, fontWeight: 600, color: '#52c41a' }}>
                                    {stats.byStatus?.finished || 0}
                                </div>
                            </Card>
                        </Col>
                        <Col xs={12} md={4}>
                            <Card>
                                <Text type="secondary">Failed</Text>
                                <div style={{ fontSize: 24, fontWeight: 600, color: '#f5222d' }}>
                                    {stats.byStatus?.failed || 0}
                                </div>
                            </Card>
                        </Col>
                    </>
                )}
            </Row>

            <Row gutter={[16, 16]}>
                <Col xs={24} md={8}>
                    <Card title={<><PlusOutlined /> New crawl</>}>
                        <Alert
                            message="Indexing"
                            description="Crawled pages are automatically parsed and added to the search index."
                            type="info"
                            showIcon
                            style={{ marginBottom: 16 }}
                        />
                        <Form
                            form={form}
                            layout="vertical"
                            onFinish={onCreate}
                            initialValues={{
                                depth: 1,
                                maxPages: 100,
                                maxPagesPerHost: 50,
                                maxFileSizeMb: 32
                            }}
                        >
                            <Form.Item
                                name="name"
                                label="Crawl name (optional)"
                            >
                                <Input placeholder="e.g. News sites" />
                            </Form.Item>
                            <Form.Item
                                name="url"
                                label="Start URL"
                                rules={[{ required: true, type: 'url', message: 'Please enter a valid URL' }]}
                            >
                                <Input
                                    prefix={<GlobalOutlined />}
                                    placeholder="https://example.com/"
                                />
                            </Form.Item>
                            <Form.Item
                                name="depth"
                                label="Crawl depth"
                            >
                                <InputNumber min={0} max={10} style={{ width: '100%' }} />
                            </Form.Item>
                            <Form.Item
                                name="maxPages"
                                label="Max pages"
                            >
                                <InputNumber min={1} max={100000} style={{ width: '100%' }} />
                            </Form.Item>
                            <Form.Item
                                name="maxPagesPerHost"
                                label="Max pages per host"
                            >
                                <InputNumber min={1} max={10000} style={{ width: '100%' }} />
                            </Form.Item>
                            <Form.Item
                                name="maxFileSizeMb"
                                label="Max file size (MB)"
                            >
                                <InputNumber min={1} max={512} style={{ width: '100%' }} />
                            </Form.Item>
                            <Form.Item>
                                <Button
                                    type="primary"
                                    htmlType="submit"
                                    icon={<ThunderboltOutlined />}
                                    loading={creating}
                                    block
                                >
                                    Start crawl
                                </Button>
                            </Form.Item>
                        </Form>
                    </Card>
                </Col>
                <Col xs={24} md={16}>
                    <Card title="Crawl jobs">
                        <Table
                            dataSource={crawls}
                            columns={columns}
                            rowKey="id"
                            loading={loading}
                            size="small"
                            pagination={{ pageSize: 10 }}
                        />
                    </Card>
                </Col>
            </Row>

            <Modal
                title={detail ? `Crawl #${detail.id} - ${detail.name}` : 'Crawl details'}
                open={!!detail}
                onCancel={() => setDetail(null)}
                footer={[
                    <Button key="close" onClick={() => setDetail(null)}>
                        Close
                    </Button>
                ]}
                width={800}
            >
                {detail && (
                    <div>
                        <Row gutter={[16, 16]}>
                            <Col span={12}>
                                <Text type="secondary">URL: </Text>
                                <a href={detail.baseUrl} target="_blank" rel="noreferrer">
                                    {detail.baseUrl}
                                </a>
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Status: </Text>
                                <Tag color={STATUS_COLORS[detail.status] || 'default'}>{detail.status}</Tag>
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Depth: </Text> {detail.depth}
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Initiator: </Text> {detail.initiator || '-'}
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Started: </Text> {detail.startedAt ? dayjs(detail.startedAt).format('YYYY-MM-DD HH:mm:ss') : '-'}
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Finished: </Text> {detail.finishedAt ? dayjs(detail.finishedAt).format('YYYY-MM-DD HH:mm:ss') : '-'}
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Pages processed: </Text> {detail.processedCount || 0} / {detail.maxPages || 0}
                            </Col>
                            <Col span={12}>
                                <Text type="secondary">Errors: </Text> {detail.errorCount || 0}
                            </Col>
                        </Row>
                        {detail.filter && (
                            <div style={{ marginTop: 16 }}>
                                <Text type="secondary">Filter:</Text>
                                <Paragraph>
                                    <pre style={{ background: '#f5f5f5', padding: 8, borderRadius: 4 }}>
                                        {JSON.stringify(detail.filter, null, 2)}
                                    </pre>
                                </Paragraph>
                            </div>
                        )}
                    </div>
                )}
            </Modal>
        </div>
    );
}
