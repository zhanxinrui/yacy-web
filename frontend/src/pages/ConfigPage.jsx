// src/pages/ConfigPage.jsx
// Configuration page - equivalent to htroot/Config.html + ConfigAccounts.html
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Button, InputNumber, Switch, Select, Table, Tag, Space,
    Typography, message, Modal, Tabs, Empty, Divider, Popconfirm
} from 'antd';
import {
    SettingOutlined, SaveOutlined, ReloadOutlined, UserOutlined,
    PlusOutlined, DeleteOutlined, EditOutlined
} from '@ant-design/icons';
import { configApi, authApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;
const { TabPane } = Tabs;
const { TextArea } = Input;

export default function ConfigPage() {
    const { t } = useTranslation();
    const [config, setConfig] = useState({});
    const [loading, setLoading] = useState(false);
    const [editing, setEditing] = useState(null);
    const [editForm] = Form.useForm();

    const [accounts, setAccounts] = useState([]);
    const [accountForm] = Form.useForm();
    const [accountLoading, setAccountLoading] = useState(false);

    const loadConfig = async () => {
        setLoading(true);
        try {
            const res = await configApi.get();
            setConfig(res.data);
        } catch (e) {
            message.error(t('configPage.failed') + ': ' + e.message);
        }
        setLoading(false);
    };

    const loadAccounts = async () => {
        setAccountLoading(true);
        try {
            const res = await authApi.accounts();
            setAccounts(res.data.accounts || []);
        } catch (e) {
            message.error(t('configPage.failed') + ': ' + e.message);
        }
        setAccountLoading(false);
    };

    useEffect(() => {
        loadConfig();
        loadAccounts();
    }, []);

    const onEdit = (key, value) => {
        setEditing({ key, value });
        editForm.setFieldsValue({ key, value: typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value) });
    };

    const onSaveEdit = async () => {
        const { key, value } = await editForm.validateFields();
        let parsed = value;
        // Try to parse JSON if it looks like JSON
        if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('[') || value === 'true' || value === 'false' || /^\d+(\.\d+)?$/.test(value))) {
            try { parsed = JSON.parse(value); } catch (_) { /* keep as string */ }
        }
        try {
            await configApi.set(key, parsed);
            message.success(t('configPage.configUpdated', { key }));
            setEditing(null);
            loadConfig();
        } catch (e) {
            message.error(t('configPage.failed') + ': ' + e.message);
        }
    };

    const onDelete = async (key) => {
        try {
            await configApi.remove(key);
            message.success(t('configPage.configRemoved', { key }));
            loadConfig();
        } catch (e) {
            message.error(t('configPage.failed') + ': ' + e.message);
        }
    };

    const onCreateAccount = async (values) => {
        try {
            await authApi.createAccount({
                username: values.username,
                password: values.password,
                role: values.role,
                email: values.email
            });
            message.success(t('configPage.accountCreated'));
            accountForm.resetFields();
            loadAccounts();
        } catch (e) {
            message.error(t('configPage.accountCreateFailed') + ': ' + e.message);
        }
    };

    const onDeleteAccount = async (username) => {
        try {
            await authApi.deleteAccount(username);
            message.success(t('configPage.accountDeleted'));
            loadAccounts();
        } catch (e) {
            message.error(t('configPage.accountDeleteFailed') + ': ' + e.message);
        }
    };

    const configEntries = Object.entries(config || {}).map(([key, value]) => ({
        key,
        value,
        type: Array.isArray(value) ? 'array' : typeof value === 'object' && value !== null ? 'object' : typeof value
    }));

    const accountColumns = [
        {
            title: t('configPage.accountUsername'),
            dataIndex: 'username',
            key: 'username',
            render: (u) => <Tag color="blue" icon={<UserOutlined />}>{u}</Tag>
        },
        {
            title: t('configPage.accountRole'),
            dataIndex: 'role',
            key: 'role',
            render: (r) => <Tag color={r === 'admin' ? 'gold' : 'default'}>{r || t('configPage.accountUser')}</Tag>
        },
        {
            title: t('configPage.accountEmail'),
            dataIndex: 'email',
            key: 'email',
            ellipsis: true
        },
        {
            title: t('configPage.created'),
            dataIndex: 'createdAt',
            key: 'createdAt',
            render: (createdAt) => createdAt ? new Date(createdAt).toLocaleDateString() : '-'
        },
        {
            title: t('bookmarksPage.columnActions'),
            key: 'actions',
            width: 80,
            render: (_, r) => (
                r.username !== 'admin' ? (
                    <Popconfirm title={t('configPage.deleteAccountConfirm')} onConfirm={() => onDeleteAccount(r.username)}>
                        <Button danger size="small" icon={<DeleteOutlined />} />
                    </Popconfirm>
                ) : null
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <SettingOutlined /> {t('configPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={() => { loadConfig(); loadAccounts(); }}>
                    {t('common.refresh')}
                </Button>
            </div>

            <Tabs>
                <TabPane tab={t('configPage.tabConfig')} key="config">
                    <Card>
                        <Table
                            dataSource={configEntries}
                            rowKey="key"
                            loading={loading}
                            size="small"
                            pagination={{ pageSize: 20 }}
                            columns={[
                                {
                                    title: t('configPage.keyLabel'),
                                    dataIndex: 'key',
                                    key: 'key',
                                    render: (k) => <Text code style={{ fontSize: 12 }}>{k}</Text>
                                },
                                {
                                    title: t('configPage.typeLabel'),
                                    dataIndex: 'type',
                                    key: 'type',
                                    width: 80,
                                    render: (type) => <Tag>{type}</Tag>
                                },
                                {
                                    title: t('configPage.valueLabelSimple'),
                                    dataIndex: 'value',
                                    key: 'value',
                                    ellipsis: true,
                                    render: (v) => {
                                        const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
                                        return <Text style={{ fontSize: 12 }}>{s}</Text>;
                                    }
                                },
                                {
                                    title: t('bookmarksPage.columnActions'),
                                    key: 'actions',
                                    width: 120,
                                    render: (_, r) => (
                                        <Space>
                                            <Button size="small" icon={<EditOutlined />} onClick={() => onEdit(r.key, r.value)}>
                                                {t('configPage.edit')}
                                            </Button>
                                            <Popconfirm title={t('configPage.editKeyConfirm')} onConfirm={() => onDelete(r.key)}>
                                                <Button size="small" danger icon={<DeleteOutlined />} />
                                            </Popconfirm>
                                        </Space>
                                    )
                                }
                            ]}
                            locale={{ emptyText: <Empty description={t('configPage.noConfig')} /> }}
                        />
                    </Card>
                </TabPane>

                <TabPane tab={t('configPage.tabAccounts')} key="accounts">
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
                        <Card title={<><PlusOutlined /> {t('configPage.newAccount')}</>}>
                            <Form form={accountForm} layout="vertical" onFinish={onCreateAccount} initialValues={{ role: 'user' }}>
                                <Form.Item name="username" label={t('configPage.accountUsername')} rules={[{ required: true, min: 3 }]}>
                                    <Input prefix={<UserOutlined />} />
                                </Form.Item>
                                <Form.Item name="password" label={t('configPage.accountPassword')} rules={[{ required: true, min: 4 }]}>
                                    <Input.Password />
                                </Form.Item>
                                <Form.Item name="email" label={t('configPage.accountEmail')}>
                                    <Input />
                                </Form.Item>
                                <Form.Item name="role" label={t('configPage.accountRole')}>
                                    <Select
                                        options={[
                                            { value: 'user', label: t('configPage.accountUser') },
                                            { value: 'admin', label: t('configPage.accountAdmin') }
                                        ]}
                                    />
                                </Form.Item>
                                <Form.Item>
                                    <Button type="primary" htmlType="submit" icon={<PlusOutlined />} block>
                                        {t('configPage.createAccount')}
                                    </Button>
                                </Form.Item>
                            </Form>
                        </Card>

                        <Card title={t('configPage.tabAccounts')}>
                            <Table
                                dataSource={accounts}
                                columns={accountColumns}
                                rowKey="username"
                                loading={accountLoading}
                                size="small"
                                pagination={false}
                            />
                        </Card>
                    </div>
                </TabPane>
            </Tabs>

            <Modal
                title={editing ? t('configPage.editConfig', { key: editing.key }) : t('configPage.edit')}
                open={!!editing}
                onCancel={() => setEditing(null)}
                onOk={onSaveEdit}
                okText={t('configPage.save')}
                width={600}
            >
                <Form form={editForm} layout="vertical">
                    <Form.Item name="key" label={t('configPage.keyLabel')}>
                        <Input disabled />
                    </Form.Item>
                    <Form.Item name="value" label={t('configPage.valueLabel')}>
                        <TextArea rows={6} />
                    </Form.Item>
                </Form>
            </Modal>
        </div>
    );
}