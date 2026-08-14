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

const { Title, Text, Paragraph } = Typography;

export default function BookmarksPage() {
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
            message.error('Failed: ' + e.message);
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
                tags: values.tags ? values.tags.split(',').map((t) => t.trim()) : [],
                description: values.description
            });
            message.success('Bookmark added');
            form.resetFields();
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const onRemove = async (url) => {
        try {
            await bookmarksApi.remove(url);
            message.success('Bookmark removed');
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
    };

    const filtered = search
        ? bookmarks.filter((b) =>
            (b.title || '').toLowerCase().includes(search.toLowerCase()) ||
            (b.url || '').toLowerCase().includes(search.toLowerCase()) ||
            (b.tags || []).some((t) => t.toLowerCase().includes(search.toLowerCase()))
          )
        : bookmarks;

    const columns = [
        {
            title: 'Title',
            dataIndex: 'title',
            key: 'title',
            render: (t, r) => (
                <a href={r.url} target="_blank" rel="noreferrer">
                    {t || r.url}
                </a>
            )
        },
        {
            title: 'URL',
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
            title: 'Tags',
            dataIndex: 'tags',
            key: 'tags',
            render: (tags) => (
                <>
                    {(tags || []).map((t) => (
                        <Tag key={t} color="blue">{t}</Tag>
                    ))}
                </>
            )
        },
        {
            title: 'Added',
            dataIndex: 'createdAt',
            key: 'createdAt',
            render: (t) => t ? dayjs(t).format('YYYY-MM-DD') : '-'
        },
        {
            title: 'Actions',
            key: 'actions',
            width: 80,
            render: (_, r) => (
                <Popconfirm title="Delete bookmark?" onConfirm={() => onRemove(r.url)}>
                    <Button danger size="small" icon={<DeleteOutlined />} />
                </Popconfirm>
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <BookOutlined /> Bookmarks
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    Refresh
                </Button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
                <Card title={<><PlusOutlined /> Add bookmark</>}>
                    <Form form={form} layout="vertical" onFinish={onAdd}>
                        <Form.Item name="url" label="URL" rules={[{ required: true, type: 'url' }]}>
                            <Input prefix={<LinkOutlined />} placeholder="https://..." />
                        </Form.Item>
                        <Form.Item name="title" label="Title">
                            <Input prefix={<StarOutlined />} placeholder="Title" />
                        </Form.Item>
                        <Form.Item name="tags" label="Tags (comma-separated)">
                            <Input placeholder="search, docs, ai" />
                        </Form.Item>
                        <Form.Item name="description" label="Description">
                            <Input.TextArea rows={3} />
                        </Form.Item>
                        <Form.Item>
                            <Button type="primary" htmlType="submit" icon={<PlusOutlined />} block>
                                Add bookmark
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                <Card
                    title={
                        <Space>
                            <span>My bookmarks ({bookmarks.length})</span>
                            <Input
                                size="small"
                                placeholder="Filter..."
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
                            emptyText: <Empty description="No bookmarks yet" />
                        }}
                    />
                </Card>
            </div>
        </div>
    );
}
