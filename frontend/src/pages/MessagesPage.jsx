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
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text } = Typography;
const { TextArea } = Input;

export default function MessagesPage() {
    const { t } = useTranslation();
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
            message.error(t('messagesPage.failed') + ': ' + e.message);
        }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const timer = setInterval(load, 15000);
        return () => clearInterval(timer);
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
            message.success(t('messagesPage.postSuccess'));
            form.resetFields();
            load();
        } catch (e) {
            message.error(t('messagesPage.postFailed') + ': ' + e.message);
        }
        setSending(false);
    };

    const filtered = filter === 'all'
        ? messages
        : messages.filter((m) => m.type === filter);

    const columns = [
        {
            title: t('messagesPage.columnType'),
            dataIndex: 'type',
            key: 'type',
            width: 90,
            render: (type) => (
                <Tag color={type === 'public' ? 'blue' : type === 'private' ? 'gold' : 'purple'}>
                    {type || t('messagesPage.public')}
                </Tag>
            )
        },
        {
            title: t('messagesPage.columnFrom'),
            dataIndex: 'from',
            key: 'from',
            width: 150,
            ellipsis: true
        },
        {
            title: t('messagesPage.columnTo'),
            dataIndex: 'to',
            key: 'to',
            width: 150,
            ellipsis: true,
            render: (to) => to || <Tag>{t('messagesPage.public')}</Tag>
        },
        {
            title: t('messagesPage.columnSubject'),
            dataIndex: 'subject',
            key: 'subject',
            ellipsis: true
        },
        {
            title: t('messagesPage.columnBody'),
            dataIndex: 'body',
            key: 'body',
            ellipsis: true,
            render: (b) => <Text type="secondary">{b?.substring(0, 80)}</Text>
        },
        {
            title: t('messagesPage.columnPosted'),
            dataIndex: 'createdAt',
            key: 'createdAt',
            width: 140,
            render: (createdAt) => createdAt ? dayjs(createdAt).format(t('messagesPage.dateFormat')) : '-'
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <MessageOutlined /> {t('messagesPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    {t('common.refresh')}
                </Button>
            </div>

            {stats && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16, marginBottom: 16 }}>
                    <Card>
                        <Text type="secondary">{t('messagesPage.totalMessages')}</Text>
                        <div style={{ fontSize: 24, fontWeight: 600 }}>{stats.total || 0}</div>
                    </Card>
                    <Card>
                        <Text type="secondary">{t('messagesPage.public')}</Text>
                        <div style={{ fontSize: 24, fontWeight: 600, color: '#5090d0' }}>
                            {stats.byType?.public || 0}
                        </div>
                    </Card>
                    <Card>
                        <Text type="secondary">{t('messagesPage.private')}</Text>
                        <div style={{ fontSize: 24, fontWeight: 600, color: '#faad14' }}>
                            {stats.byType?.private || 0}
                        </div>
                    </Card>
                    <Card>
                        <Text type="secondary">{t('messagesPage.last24h')}</Text>
                        <div style={{ fontSize: 24, fontWeight: 600, color: '#52c41a' }}>
                            {stats.recent24h || 0}
                        </div>
                    </Card>
                </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
                <Card title={<><SendOutlined /> {t('messagesPage.newMessage')}</>}>
                    <Form form={form} layout="vertical" onFinish={onSend} initialValues={{ type: 'public' }}>
                        <Form.Item name="from" label={t('messagesPage.from')}>
                            <Input placeholder={t('messagesPage.senderPlaceholder')} />
                        </Form.Item>
                        <Form.Item name="to" label={t('messagesPage.recipientHint')}>
                            <Input placeholder={t('messagesPage.recipientPlaceholder')} />
                        </Form.Item>
                        <Form.Item name="type" label={t('messagesPage.type')}>
                            <Select
                                options={[
                                    { value: 'public', label: t('messagesPage.public') },
                                    { value: 'private', label: t('messagesPage.private') },
                                    { value: 'broadcast', label: t('messagesPage.broadcast') }
                                ]}
                            />
                        </Form.Item>
                        <Form.Item name="subject" label={t('messagesPage.subject')}>
                            <Input placeholder={t('messagesPage.subjectPlaceholder')} />
                        </Form.Item>
                        <Form.Item name="body" label={t('messagesPage.body')} rules={[{ required: true }]}>
                            <TextArea rows={6} placeholder={t('messagesPage.messagePlaceholder')} />
                        </Form.Item>
                        <Form.Item>
                            <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={sending} block>
                                {t('messagesPage.postMessage')}
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                <Card
                    title={
                        <Space>
                            <InboxOutlined />
                            <span>{t('messagesPage.messagesTitle')}</span>
                            <Select
                                size="small"
                                value={filter}
                                onChange={setFilter}
                                style={{ width: 120 }}
                                options={[
                                    { value: 'all', label: t('messagesPage.all') },
                                    { value: 'public', label: t('messagesPage.public') },
                                    { value: 'private', label: t('messagesPage.private') },
                                    { value: 'broadcast', label: t('messagesPage.broadcast') }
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
                        locale={{ emptyText: <Empty description={t('messagesPage.noMessages')} /> }}
                    />
                </Card>
            </div>
        </div>
    );
}