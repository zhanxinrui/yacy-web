// src/pages/BlacklistPage.jsx
// Blacklist page - equivalent to htroot/Blacklist.html
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Select, Button, Table, Tag, Space, Typography, message, Popconfirm, Tabs, Empty
} from 'antd';
import {
    SafetyOutlined, PlusOutlined, DeleteOutlined, ReloadOutlined,
    StopOutlined, BlockOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { blacklistApi } from '../services/api.js';

const { Title, Text } = Typography;
const { TabPane } = Tabs;

const CATEGORIES = [
    { value: 'url', label: 'URL pattern', color: 'red' },
    { value: 'domain', label: 'Domain', color: 'orange' },
    { value: 'host', label: 'Host', color: 'volcano' },
    { value: 'ip', label: 'IP address', color: 'magenta' },
    { value: 'keyword', label: 'Keyword', color: 'purple' },
    { value: 'regex', label: 'Regex', color: 'blue' },
    { value: 'mime', label: 'MIME type', color: 'cyan' }
];

export default function BlacklistPage() {
    const [form] = Form.useForm();
    const [entries, setEntries] = useState([]);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(false);
    const [filter, setFilter] = useState('all');

    const load = async () => {
        setLoading(true);
        try {
            const res = await blacklistApi.list();
            setEntries(res.data.entries || []);
            setStats(res.data.stats || {});
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setLoading(false);
    };

    useEffect(() => {
        load();
    }, []);

    const onAdd = async (values) => {
        try {
            await blacklistApi.add({
                category: values.category,
                urlPattern: values.urlPattern,
                reason: values.reason
            });
            message.success('Entry added');
            form.resetFields();
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onRemove = async (entry) => {
        try {
            await blacklistApi.remove({ category: entry.category, urlPattern: entry.urlPattern });
            message.success('Entry removed');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const filtered = filter === 'all'
        ? entries
        : entries.filter((e) => e.category === filter);

    const columns = [
        {
            title: 'Category',
            dataIndex: 'category',
            key: 'category',
            width: 120,
            render: (c) => {
                const cat = CATEGORIES.find((x) => x.value === c) || { color: 'default', label: c };
                return <Tag color={cat.color}>{cat.label}</Tag>;
            }
        },
        {
            title: 'Pattern',
            dataIndex: 'urlPattern',
            key: 'urlPattern',
            render: (p) => <Text code>{p}</Text>
        },
        {
            title: 'Reason',
            dataIndex: 'reason',
            key: 'reason',
            ellipsis: true
        },
        {
            title: 'Added by',
            dataIndex: 'addedBy',
            key: 'addedBy',
            width: 120
        },
        {
            title: 'Created',
            dataIndex: 'createdAt',
            key: 'createdAt',
            width: 140,
            render: (t) => t ? dayjs(t).format('YYYY-MM-DD HH:mm') : '-'
        },
        {
            title: 'Actions',
            key: 'actions',
            width: 80,
            render: (_, r) => (
                <Popconfirm title="Remove this entry?" onConfirm={() => onRemove(r)}>
                    <Button danger size="small" icon={<DeleteOutlined />} />
                </Popconfirm>
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <SafetyOutlined /> Blacklist
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    Refresh
                </Button>
            </div>

            {stats && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 12, marginBottom: 16 }}>
                    {CATEGORIES.map((cat) => (
                        <Card key={cat.value} size="small">
                            <Text type="secondary" style={{ fontSize: 12 }}>{cat.label}</Text>
                            <div style={{ fontSize: 22, fontWeight: 600, color: cat.color === 'default' ? '#333' : undefined }}>
                                {stats.byCategory?.[cat.value] || 0}
                            </div>
                        </Card>
                    ))}
                </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
                <Card title={<><BlockOutlined /> Add entry</>}>
                    <Form form={form} layout="vertical" onFinish={onAdd} initialValues={{ category: 'url' }}>
                        <Form.Item name="category" label="Category">
                            <Select options={CATEGORIES} />
                        </Form.Item>
                        <Form.Item name="urlPattern" label="Pattern" rules={[{ required: true }]}>
                            <Input placeholder="e.g. *.example.com or /ads/" />
                        </Form.Item>
                        <Form.Item name="reason" label="Reason">
                            <Input placeholder="Why is this blocked?" />
                        </Form.Item>
                        <Form.Item>
                            <Button type="primary" htmlType="submit" icon={<PlusOutlined />} block>
                                Add to blacklist
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                <Card
                    title={
                        <Space>
                            <StopOutlined />
                            <span>Blacklisted ({entries.length})</span>
                            <Select
                                size="small"
                                value={filter}
                                onChange={setFilter}
                                style={{ width: 140 }}
                                options={[
                                    { value: 'all', label: 'All categories' },
                                    ...CATEGORIES
                                ]}
                            />
                        </Space>
                    }
                >
                    <Table
                        dataSource={filtered}
                        columns={columns}
                        rowKey={(r) => `${r.category}-${r.urlPattern}`}
                        loading={loading}
                        size="small"
                        pagination={{ pageSize: 10 }}
                        locale={{ emptyText: <Empty description="No blacklist entries" /> }}
                    />
                </Card>
            </div>
        </div>
    );
}
