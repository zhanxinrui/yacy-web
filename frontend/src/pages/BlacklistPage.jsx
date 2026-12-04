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
import { useSearchParams } from 'react-router-dom';
import { blacklistApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';
import IpRanges from './blacklist/IpRanges.jsx';

const { Title, Text } = Typography;
const { TabPane } = Tabs;

function CATEGORIES(t) {
    return [
        { value: 'url', label: t('blacklistPage.urlPattern'), color: 'red' },
        { value: 'domain', label: t('blacklistPage.domain'), color: 'orange' },
        { value: 'host', label: t('blacklistPage.host'), color: 'volcano' },
        { value: 'ip', label: t('blacklistPage.ipAddress'), color: 'magenta' },
        { value: 'keyword', label: t('blacklistPage.keyword'), color: 'purple' },
        { value: 'regex', label: t('blacklistPage.regex'), color: 'blue' },
        { value: 'mime', label: t('blacklistPage.mimeType'), color: 'cyan' }
    ];
}

export default function BlacklistPage() {
    const { t } = useTranslation();
    const [form] = Form.useForm();
    const [entries, setEntries] = useState([]);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(false);
    const [filter, setFilter] = useState('all');
    // The tab lives in the URL because the crawl console deep-links here
    // (`/blacklist?tab=ip`) when someone wants to block a range mid-crawl.
    // Anything that is not `ip` is the pattern tab, so a stale or hand-typed
    // query cannot produce an empty page.
    const [searchParams, setSearchParams] = useSearchParams();
    const tab = searchParams.get('tab') === 'ip' ? 'ip' : 'patterns';
    const setTab = (key) => setSearchParams(
        key === 'ip' ? { tab: 'ip' } : {},
        // replace, not push: switching between two views of the same list
        // should not put an entry per click into the back history.
        { replace: true }
    );

    const categories = CATEGORIES(t);

    const load = async () => {
        setLoading(true);
        try {
            const res = await blacklistApi.list();
            setEntries(res.data.entries || []);
            setStats(res.data.stats || {});
        } catch (e) {
            message.error(t('blacklistPage.failed') + ': ' + e.message);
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
            message.success(t('blacklistPage.addSuccess'));
            form.resetFields();
            load();
        } catch (e) {
            message.error(t('blacklistPage.failed') + ': ' + e.message);
        }
    };

    const onRemove = async (entry) => {
        try {
            await blacklistApi.remove({ category: entry.category, urlPattern: entry.urlPattern });
            message.success(t('blacklistPage.deleteSuccess'));
            load();
        } catch (e) {
            message.error(t('blacklistPage.deleteFailed') + ': ' + e.message);
        }
    };

    const filtered = filter === 'all'
        ? entries
        : entries.filter((e) => e.category === filter);

    const columns = [
        {
            title: t('blacklistPage.categoryLabel'),
            dataIndex: 'category',
            key: 'category',
            width: 120,
            render: (c) => {
                const cat = categories.find((x) => x.value === c) || { color: 'default', label: c };
                return <Tag color={cat.color}>{cat.label}</Tag>;
            }
        },
        {
            title: t('blacklistPage.patternLabel'),
            dataIndex: 'urlPattern',
            key: 'urlPattern',
            render: (p) => <Text code>{p}</Text>
        },
        {
            title: t('blacklistPage.reason'),
            dataIndex: 'reason',
            key: 'reason',
            ellipsis: true
        },
        {
            title: t('blacklistPage.addedBy'),
            dataIndex: 'addedBy',
            key: 'addedBy',
            width: 120
        },
        {
            title: t('blacklistPage.created'),
            dataIndex: 'createdAt',
            key: 'createdAt',
            width: 140,
            render: (createdAt) => createdAt ? dayjs(createdAt).format('YYYY-MM-DD HH:mm') : '-'
        },
        {
            title: t('blacklistPage.actionsLabel'),
            key: 'actions',
            width: 80,
            render: (_, r) => (
                <Popconfirm title={t('blacklistPage.removeConfirm')} onConfirm={() => onRemove(r)}>
                    <Button danger size="small" icon={<DeleteOutlined />} />
                </Popconfirm>
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <SafetyOutlined /> {t('blacklistPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                {/* Each tab owns its own loader, so the header button only
                    serves the tab that is showing. A second panel would
                    appear to refresh while its data did not change. */}
                {tab === 'patterns' && (
                    <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                        {t('common.refresh')}
                    </Button>
                )}
            </div>

            <Tabs activeKey={tab} onChange={setTab}>
                <TabPane tab={t('blacklistPage.tabPatterns')} key="patterns">
                {stats && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 12, marginBottom: 16 }}>
                        {categories.map((cat) => (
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
                    <Card title={<><BlockOutlined /> {t('blacklistPage.addEntry')}</>}>
                        <Form form={form} layout="vertical" onFinish={onAdd} initialValues={{ category: 'url' }}>
                            <Form.Item name="category" label={t('blacklistPage.categoryLabel')}>
                                <Select options={categories} />
                            </Form.Item>
                            <Form.Item name="urlPattern" label={t('blacklistPage.patternLabel')} rules={[{ required: true }]}>
                                <Input placeholder={t('blacklistPage.patternPlaceholder')} />
                            </Form.Item>
                            <Form.Item name="reason" label={t('blacklistPage.reason')}>
                                <Input placeholder={t('blacklistPage.reasonPlaceholder')} />
                            </Form.Item>
                            <Form.Item>
                                <Button type="primary" htmlType="submit" icon={<PlusOutlined />} block>
                                    {t('blacklistPage.addToBlacklist')}
                                </Button>
                            </Form.Item>
                        </Form>
                    </Card>

                    <Card
                        title={
                            <Space>
                                <StopOutlined />
                                <span>{t('blacklistPage.blacklisted')} ({entries.length})</span>
                                <Select
                                    size="small"
                                    value={filter}
                                    onChange={setFilter}
                                    style={{ width: 140 }}
                                    options={[
                                        { value: 'all', label: t('blacklistPage.allCategories') },
                                        ...categories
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
                            locale={{ emptyText: <Empty description={t('blacklistPage.noEntries')} /> }}
                        />
                    </Card>
                </div>
                </TabPane>

                <TabPane tab={t('blacklistPage.tabIpRanges')} key="ip">
                    <IpRanges />
                </TabPane>
            </Tabs>
        </div>
    );
}