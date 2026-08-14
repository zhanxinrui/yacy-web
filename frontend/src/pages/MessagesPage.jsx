// src/pages/MessagesPage.jsx
// Peer messages page - equivalent to htroot/MessageBoard.html
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Button, Table, Tag, Space, Typography, message, Select, Empty
} from 'antd';
import {
    MessageOutlined, SendOutlined, ReloadOutlined, InboxOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { messagesApi } from '../services/api.js';

const { Title, Text } = Typography;
const { TextArea } = Input;

export default function MessagesPage() {
    const [form] = Form.useForm();
    const [messages, setMessages] = useState([]);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(false);
    const [sending, setSending] = useState(false);
    const [filter, setFilter] = useState('all');

    const load = async () => {
        setLoading(true);
        try {
            const res = await messagesApi.list();
            setMessages(res.data.messages || []);
            setStats(res.data.stats || {});
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const t = setInterval(load, 15000);
        return () => clearInterval(t);
    }, []);

    const onSend = async (values) => {
        setSending(true);
        try {
            await messagesApi.send({
                from: values.from || 'admin',
                to: values.to,
                subject: values.subject,
                body: values.body,
                type: values.type || 'public'
            });
            message.success('Message posted');
            form.resetFields();
            load();
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setSending(false);
    };

    const filtered = filter === 'all'
        ? messages
        : messages.filter((m) => m.type === filter);

    const columns = [
        {
            title: 'Type',
            dataIndex: 'type',
            key: 'type',
            width: 90,
            render: (t) => (
                <Tag color={t === 'public' ? 'blue' : t === 'private' ? 'gold' : 'purple'}>
                    {t || 'public'}
                </Tag>
            )
        },
        {
            title: 'From',
            dataIndex: 'from',
            key: 'from',
            width: 150,
            ellipsis: true
        },
        {
            title: 'To',
            dataIndex: 'to',
            key: 'to',
            width: 150,
            ellipsis: true,
            render: (t) => t || <Tag>public</Tag>
        },
        {
            title: 'Subject',
            dataIndex: 'subject',
            key: 'subject',
            ellipsis: true
        },
        {
            title: 'Body',
            dataIndex: 'body',
            key: 'body',
            ellipsis: true,
            render: (b) => <Text type="secondary">{b?.substring(0, 80)}</Text>
        },
        {
            title: 'Posted',
            dataIndex: 'createdAt',
            key: 'createdAt',
            width: 140,
            render: (t) => t ? dayjs(t).format('MM-DD HH:mm') : '-'
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <MessageOutlined /> Message Board
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    Refresh
                </Button>
            </div>

            {stats && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16, marginBottom: 16 }}>
                    <Card>
                        <Text type="secondary">Total messages</Text>
                        <div style={{ fontSize: 24, fontWeight: 600 }}>{stats.total || 0}</div>
                    </Card>
                    <Card>
                        <Text type="secondary">Public</Text>
                        <div style={{ fontSize: 24, fontWeight: 600, color: '#5090d0' }}>
                            {stats.byType?.public || 0}
                        </div>
                    </Card>
                    <Card>
                        <Text type="secondary">Private</Text>
                        <div style={{ fontSize: 24, fontWeight: 600, color: '#faad14' }}>
                            {stats.byType?.private || 0}
                        </div>
                    </Card>
                    <Card>
                        <Text type="secondary">Last 24h</Text>
                        <div style={{ fontSize: 24, fontWeight: 600, color: '#52c41a' }}>
                            {stats.recent24h || 0}
                        </div>
                    </Card>
                </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
                <Card title={<><SendOutlined /> New message</>}>
                    <Form form={form} layout="vertical" onFinish={onSend} initialValues={{ type: 'public' }}>
                        <Form.Item name="from" label="From">
                            <Input placeholder="admin" />
                        </Form.Item>
                        <Form.Item name="to" label="To (leave blank for public)">
                            <Input placeholder="peer hash or username" />
                        </Form.Item>
                        <Form.Item name="type" label="Type">
                            <Select
                                options={[
                                    { value: 'public', label: 'Public' },
                                    { value: 'private', label: 'Private' },
                                    { value: 'broadcast', label: 'Broadcast' }
                                ]}
                            />
                        </Form.Item>
                        <Form.Item name="subject" label="Subject">
                            <Input placeholder="Subject" />
                        </Form.Item>
                        <Form.Item name="body" label="Message" rules={[{ required: true }]}>
                            <TextArea rows={6} placeholder="Your message..." />
                        </Form.Item>
                        <Form.Item>
                            <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={sending} block>
                                Post message
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                <Card
                    title={
                        <Space>
                            <InboxOutlined />
                            <span>Messages</span>
                            <Select
                                size="small"
                                value={filter}
                                onChange={setFilter}
                                style={{ width: 120 }}
                                options={[
                                    { value: 'all', label: 'All' },
                                    { value: 'public', label: 'Public' },
                                    { value: 'private', label: 'Private' },
                                    { value: 'broadcast', label: 'Broadcast' }
                                ]}
                            />
                        </Space>
                    }
                >
                    <Table
                        dataSource={filtered}
                        columns={columns}
                        rowKey="id"
                        loading={loading}
                        size="small"
                        pagination={{ pageSize: 10 }}
                        locale={{ emptyText: <Empty description="No messages" /> }}
                    />
                </Card>
            </div>
        </div>
    );
}
