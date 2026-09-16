// src/pages/BookmarksPage.jsx
// Bookmarks page - equivalent to htroot/Bookmarks.html
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Button, Table, Tag, Space, Typography, message, Popconfirm, Empty
} from 'antd';
import {
    BookOutlined, PlusOutlined, DeleteOutlined, ReloadOutlined,
    LinkOutlined, StarOutlined, SearchOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { bookmarksApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;

export default function BookmarksPage() {
    const { t } = useTranslation();
    const [form] = Form.useForm();
    const [bookmarks, setBookmarks] = useState([]);
    const [loading, setLoading] = useState(false);
    const [search, setSearch] = useState('');

    const load = async () => {
        setLoading(true);
        try {
            const res = await bookmarksApi.list();
            setBookmarks(res.data.bookmarks || []);
        } catch (e) {
            message.error(t('bookmarksPage.failed') + ': ' + e.message);
        }
        setLoading(false);
    };

    useEffect(() => {
        load();
    }, []);

    const onAdd = async (values) => {
        try {
            await bookmarksApi.add({
                url: values.url,
                title: values.title,
                tags: values.tags ? values.tags.split(',').map((tag) => tag.trim()) : [],
                description: values.description
            });
            message.success(t('bookmarksPage.addSuccess'));
            form.resetFields();
            load();
        } catch (e) {
            message.error(t('bookmarksPage.failed') + ': ' + e.message);
        }
    };

    const onRemove = async (url) => {
        try {
            await bookmarksApi.remove(url);
            message.success(t('bookmarksPage.deleteSuccess'));
            load();
        } catch (e) {
            message.error(t('bookmarksPage.deleteFailed') + ': ' + e.message);
        }
    };

    const filtered = search
        ? bookmarks.filter((b) =>
            (b.title || '').toLowerCase().includes(search.toLowerCase()) ||
            (b.url || '').toLowerCase().includes(search.toLowerCase()) ||
            (b.tags || []).some((tag) => tag.toLowerCase().includes(search.toLowerCase()))
          )
        : bookmarks;

    const columns = [
        {
            title: t('bookmarksPage.columnTitle'),
            dataIndex: 'title',
            key: 'title',
            render: (title, r) => (
                <a href={r.url} target="_blank" rel="noreferrer">
                    {title || r.url}
                </a>
            )
        },
        {
            title: t('bookmarksPage.columnUrl'),
            dataIndex: 'url',
            key: 'url',
            ellipsis: true,
            render: (u) => (
                <Text type="secondary" style={{ fontSize: 12 }}>
                    <LinkOutlined /> {u}
                </Text>
            )
        },
        {
            title: t('bookmarksPage.columnTags'),
            dataIndex: 'tags',
            key: 'tags',
            render: (tags) => (
                <>
                    {(tags || []).map((tag) => (
                        <Tag key={tag} color="blue">{tag}</Tag>
                    ))}
                </>
            )
        },
        {
            title: t('bookmarksPage.columnAdded'),
            dataIndex: 'createdAt',
            key: 'createdAt',
            render: (createdAt) => createdAt ? dayjs(createdAt).format('YYYY-MM-DD') : '-'
        },
        {
            title: t('bookmarksPage.columnActions'),
            key: 'actions',
            width: 80,
            render: (_, r) => (
                <Popconfirm title={t('bookmarksPage.deleteConfirm')} onConfirm={() => onRemove(r.url)}>
                    <Button danger size="small" icon={<DeleteOutlined />} />
                </Popconfirm>
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <BookOutlined /> {t('bookmarksPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    {t('common.refresh')}
                </Button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
                <Card title={<><PlusOutlined /> {t('bookmarksPage.addBookmark')}</>}>
                    <Form form={form} layout="vertical" onFinish={onAdd}>
                        <Form.Item name="url" label={t('bookmarksPage.bookmarkUrl')} rules={[{ required: true, type: 'url' }]}>
                            <Input prefix={<LinkOutlined />} placeholder={t('bookmarksPage.urlPlaceholder')} />
                        </Form.Item>
                        <Form.Item name="title" label={t('bookmarksPage.bookmarkTitle')}>
                            <Input prefix={<StarOutlined />} placeholder={t('bookmarksPage.titlePlaceholder')} />
                        </Form.Item>
                        <Form.Item name="tags" label={t('bookmarksPage.tagsHint')}>
                            <Input placeholder={t('bookmarksPage.tagsPlaceholder')} />
                        </Form.Item>
                        <Form.Item name="description" label={t('bookmarksPage.description')}>
                            <Input.TextArea rows={3} />
                        </Form.Item>
                        <Form.Item>
                            <Button type="primary" htmlType="submit" icon={<PlusOutlined />} block>
                                {t('bookmarksPage.addBookmark')}
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                <Card
                    title={
                        <Space>
                            <span>{t('bookmarksPage.myBookmarks')} ({bookmarks.length})</span>
                            <Input
                                size="small"
                                placeholder={t('bookmarksPage.filterPlaceholder')}
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                prefix={<SearchOutlined />}
                                style={{ width: 200 }}
                                allowClear
                            />
                        </Space>
                    }
                >
                    <Table
                        dataSource={filtered}
                        columns={columns}
                        rowKey="url"
                        loading={loading}
                        size="small"
                        pagination={{ pageSize: 10 }}
                        locale={{
                            emptyText: <Empty description={t('bookmarksPage.noBookmarks')} />
                        }}
                    />
                </Card>
            </div>
        </div>
    );
}