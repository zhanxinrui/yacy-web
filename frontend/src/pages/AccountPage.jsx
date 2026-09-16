// src/pages/AccountPage.jsx
// 账号管理页 - 等同于 htroot/ConfigAccounts_p.html 的 React 等效实现。
//
// 提供：
//   1. 修改自己密码（任何登录用户）
//   2. 列出/启用/禁用/删除任意账户 + admin 重置密码（admin 角色）
//   3. 创建新账户（admin 角色）
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Button, Typography, Space, Table, Tag, Switch,
    Modal, message, Popconfirm, Alert, Tabs, Select
} from 'antd';
import {
    UserOutlined, LockOutlined, EditOutlined, DeleteOutlined,
    PlusOutlined, KeyOutlined, SafetyOutlined, GlobalOutlined
} from '@ant-design/icons';
import { authApi, configApi } from '../services/api.js';
import { useAuth } from '../stores/auth.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;

export default function AccountPage() {
    const { t } = useTranslation();
    const { account, logout } = useAuth();
    const isAdmin = account?.role === 'admin' || account?.localhost === true;

    const [accounts, setAccounts] = useState([]);
    const [loading, setLoading] = useState(false);
    const [pwForm] = Form.useForm();
    const [newForm] = Form.useForm();
    const [resetTarget, setResetTarget] = useState(null);
    // 登录验证开关 — admin 才能修改；保存到 yacy.conf (auth.required)
    const [requireLogin, setRequireLogin] = useState(false);
    const [savingRequireLogin, setSavingRequireLogin] = useState(false);

    const loadAccounts = async () => {
        if (!isAdmin) return;
        setLoading(true);
        try {
            const r = await authApi.accounts();
            setAccounts(r.data.accounts || []);
        } catch (e) {
            message.error(t('accountPage.loadFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setLoading(false);
    };

    useEffect(() => {
        loadAccounts();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdmin]);

    // 加载 auth.required 开关的当前值。localhost 用户固定为管理员，可以
    // 看到这张卡；纯匿名访客会被 RequireAuth 重定向，根本进不来。
    useEffect(() => {
        if (!isAdmin) return;
        let cancelled = false;
        (async () => {
            try {
                const r = await configApi.getKey('auth.required');
                if (!cancelled) setRequireLogin(!!r.data.value);
            } catch (_) { /* ignore — keep default */ }
        })();
        return () => { cancelled = true; };
    }, [isAdmin]);

    // 切换"启用登录验证"开关：写到 yacy.conf (auth.required)。
    // 立刻生效——中间件每次请求都会重新查 sb.getBoolean，所以不用重启。
    const onToggleRequireLogin = async (next) => {
        setSavingRequireLogin(true);
        try {
            await configApi.set('auth.required', next);
            setRequireLogin(next);
            message.success(t('accountPage.requireLoginSaved'));
        } catch (e) {
            message.error(t('accountPage.requireLoginSaveFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setSavingRequireLogin(false);
    };

    // ---- 自己改密码 ----
    const onChangeOwnPassword = async (values) => {
        if (values.newPassword !== values.confirmPassword) {
            message.error(t('accountPage.passwordMismatch'));
            return;
        }
        try {
            await authApi.changePassword(account.username, {
                currentPassword: values.currentPassword,
                newPassword: values.newPassword
            });
            message.success(t('accountPage.passwordChanged'));
            pwForm.resetFields();
        } catch (e) {
            message.error(t('accountPage.changeFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    // ---- admin 重置任意账户密码 ----
    const onAdminResetPassword = async (values) => {
        if (values.newPassword !== values.confirmPassword) {
            message.error(t('accountPage.passwordMismatch'));
            return;
        }
        try {
            await authApi.changePassword(resetTarget.username, {
                newPassword: values.newPassword
            });
            message.success(t('accountPage.adminResetOk', { username: resetTarget.username }));
            setResetTarget(null);
        } catch (e) {
            message.error(t('accountPage.changeFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    // ---- 创建账户 ----
    const onCreateAccount = async (values) => {
        try {
            await authApi.createAccount({
                username: values.username,
                password: values.password,
                role: values.role || 'user',
                enabled: true
            });
            message.success(t('accountPage.createOk', { username: values.username }));
            newForm.resetFields();
            loadAccounts();
        } catch (e) {
            message.error(t('accountPage.createFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const onToggleEnabled = async (row) => {
        try {
            await authApi.updateAccount(row.username, { enabled: !row.enabled });
            loadAccounts();
        } catch (e) {
            message.error(t('accountPage.updateFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const onToggleRole = async (row, role) => {
        try {
            await authApi.updateAccount(row.username, { role });
            loadAccounts();
        } catch (e) {
            message.error(t('accountPage.updateFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const onDelete = async (username) => {
        try {
            await authApi.deleteAccount(username);
            message.success(t('accountPage.deleteOk', { username }));
            loadAccounts();
        } catch (e) {
            message.error(t('accountPage.deleteFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const columns = [
        {
            title: t('accountPage.username'),
            dataIndex: 'username',
            key: 'username',
            render: (v, row) => (
                <Space>
                    <UserOutlined />
                    <Text strong>{v}</Text>
                    {row.username === 'admin' && <Tag color="blue">{t('accountPage.defaultAdmin')}</Tag>}
                </Space>
            )
        },
        {
            title: t('accountPage.role'),
            dataIndex: 'role',
            key: 'role',
            width: 110,
            render: (v, row) => (
                <Select
                    size="small"
                    value={v}
                    style={{ width: 90 }}
                    disabled={row.username === account?.username}
                    onChange={(nv) => onToggleRole(row, nv)}
                    options={[
                        { value: 'admin', label: t('accountPage.roleAdmin') },
                        { value: 'user', label: t('accountPage.roleUser') }
                    ]}
                />
            )
        },
        {
            title: t('accountPage.enabled'),
            dataIndex: 'enabled',
            key: 'enabled',
            width: 90,
            render: (v, row) => (
                <Switch
                    size="small"
                    checked={!!v}
                    disabled={row.username === account?.username}
                    onChange={() => onToggleEnabled(row)}
                />
            )
        },
        {
            title: t('accountPage.createdAt'),
            dataIndex: 'created_at',
            key: 'created_at',
            render: (v) => v ? new Date(v).toLocaleString() : '-'
        },
        {
            title: t('accountPage.lastLogin'),
            dataIndex: 'last_login',
            key: 'last_login',
            render: (v) => v ? new Date(v).toLocaleString() : '-'
        },
        {
            title: t('common.actions'),
            key: 'actions',
            width: 160,
            render: (_, row) => (
                <Space>
                    <Button
                        size="small"
                        icon={<KeyOutlined />}
                        onClick={() => setResetTarget(row)}
                    >
                        {t('accountPage.resetPassword')}
                    </Button>
                    <Popconfirm
                        title={t('accountPage.confirmDelete', { username: row.username })}
                        onConfirm={() => onDelete(row.username)}
                        okText={t('common.ok')}
                        cancelText={t('common.cancel')}
                        disabled={row.username === account?.username}
                    >
                        <Button
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            disabled={row.username === account?.username}
                        >
                            {t('common.delete')}
                        </Button>
                    </Popconfirm>
                </Space>
            )
        }
    ];

    return (
        <div>
            <div style={{ marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <SafetyOutlined /> {t('accountPage.title')}
                </Title>
                <Paragraph type="secondary">{t('accountPage.subtitle')}</Paragraph>
            </div>

            {!account && (
                <Alert
                    type="warning"
                    showIcon
                    message={t('accountPage.needLogin')}
                    style={{ marginBottom: 16 }}
                />
            )}

            <Tabs
                items={[
                    {
                        key: 'self',
                        label: t('accountPage.tabSelf'),
                        children: (
                            <Card>
                                <Title level={4}>
                                    <EditOutlined /> {t('accountPage.changeOwnPassword')}
                                </Title>
                                <Paragraph type="secondary">{t('accountPage.changeOwnHint')}</Paragraph>
                                <Form
                                    form={pwForm}
                                    layout="vertical"
                                    onFinish={onChangeOwnPassword}
                                    style={{ maxWidth: 480 }}
                                >
                                    <Form.Item
                                        name="currentPassword"
                                        label={t('accountPage.currentPassword')}
                                        rules={[{ required: true, message: t('accountPage.required') }]}
                                    >
                                        <Input.Password
                                            prefix={<LockOutlined />}
                                            autoComplete="current-password"
                                        />
                                    </Form.Item>
                                    <Form.Item
                                        name="newPassword"
                                        label={t('accountPage.newPassword')}
                                        rules={[
                                            { required: true, message: t('accountPage.required') },
                                            { min: 4, message: t('accountPage.passwordTooShort') }
                                        ]}
                                        hasFeedback
                                    >
                                        <Input.Password
                                            prefix={<LockOutlined />}
                                            autoComplete="new-password"
                                        />
                                    </Form.Item>
                                    <Form.Item
                                        name="confirmPassword"
                                        label={t('accountPage.confirmPassword')}
                                        dependencies={['newPassword']}
                                        hasFeedback
                                        rules={[
                                            { required: true, message: t('accountPage.required') },
                                            ({ getFieldValue }) => ({
                                                validator(_, value) {
                                                    if (!value || getFieldValue('newPassword') === value) {
                                                        return Promise.resolve();
                                                    }
                                                    return Promise.reject(new Error(t('accountPage.passwordMismatch')));
                                                }
                                            })
                                        ]}
                                    >
                                        <Input.Password
                                            prefix={<LockOutlined />}
                                            autoComplete="new-password"
                                        />
                                    </Form.Item>
                                    <Form.Item>
                                        <Button type="primary" htmlType="submit" icon={<KeyOutlined />}>
                                            {t('accountPage.submitChange')}
                                        </Button>
                                    </Form.Item>
                                </Form>
                            </Card>
                        )
                    },
                    ...(isAdmin ? [{
                        key: 'admin',
                        label: t('accountPage.tabAdmin'),
                        children: (
                            <Space direction="vertical" size={16} style={{ width: '100%' }}>
                                <Card title={
                                    <Space><SafetyOutlined /> {t('accountPage.securityCard')}</Space>
                                }>
                                    <Space direction="vertical" size={8} style={{ width: '100%' }}>
                                        <Space style={{ justifyContent: 'space-between', width: '100%' }}>
                                            <Space>
                                                <GlobalOutlined />
                                                <Text strong>{t('accountPage.requireLoginLabel')}</Text>
                                                <Tag color={requireLogin ? 'red' : 'green'}>
                                                    {requireLogin ? 'ON' : 'OFF'}
                                                </Tag>
                                            </Space>
                                            <Switch
                                                checked={requireLogin}
                                                onChange={onToggleRequireLogin}
                                                loading={savingRequireLogin}
                                            />
                                        </Space>
                                        <Paragraph type="secondary" style={{ marginBottom: 0 }}>
                                            {t('accountPage.requireLoginHint')}
                                        </Paragraph>
                                        <Alert
                                            type={requireLogin ? 'warning' : 'info'}
                                            showIcon
                                            message={requireLogin
                                                ? t('accountPage.requireLoginOn')
                                                : t('accountPage.requireLoginOff')}
                                        />
                                    </Space>
                                </Card>

                                <Card title={
                                    <Space><PlusOutlined /> {t('accountPage.createAccount')}</Space>
                                }>
                                    <Form
                                        form={newForm}
                                        layout="inline"
                                        onFinish={onCreateAccount}
                                    >
                                        <Form.Item
                                            name="username"
                                            rules={[{ required: true, message: t('accountPage.required') }]}
                                        >
                                            <Input placeholder={t('accountPage.username')} prefix={<UserOutlined />} />
                                        </Form.Item>
                                        <Form.Item
                                            name="password"
                                            rules={[
                                                { required: true, message: t('accountPage.required') },
                                                { min: 4, message: t('accountPage.passwordTooShort') }
                                            ]}
                                        >
                                            <Input.Password placeholder={t('accountPage.password')} prefix={<LockOutlined />} />
                                        </Form.Item>
                                        <Form.Item name="role" initialValue="user">
                                            <Select
                                                style={{ width: 110 }}
                                                options={[
                                                    { value: 'user', label: t('accountPage.roleUser') },
                                                    { value: 'admin', label: t('accountPage.roleAdmin') }
                                                ]}
                                            />
                                        </Form.Item>
                                        <Form.Item>
                                            <Button type="primary" htmlType="submit" icon={<PlusOutlined />}>
                                                {t('common.create')}
                                            </Button>
                                        </Form.Item>
                                    </Form>
                                </Card>

                                <Card title={t('accountPage.accountList')}>
                                    <Table
                                        rowKey="id"
                                        loading={loading}
                                        dataSource={accounts}
                                        columns={columns}
                                        size="middle"
                                        pagination={{ pageSize: 20 }}
                                    />
                                </Card>
                            </Space>
                        )
                    }] : [])
                ]}
            />

            <Modal
                title={resetTarget ? t('accountPage.adminResetTitle', { username: resetTarget.username }) : ''}
                open={!!resetTarget}
                onCancel={() => setResetTarget(null)}
                footer={null}
                destroyOnClose
            >
                <Form layout="vertical" onFinish={onAdminResetPassword}>
                    <Form.Item
                        name="newPassword"
                        label={t('accountPage.newPassword')}
                        rules={[
                            { required: true, message: t('accountPage.required') },
                            { min: 4, message: t('accountPage.passwordTooShort') }
                        ]}
                        hasFeedback
                    >
                        <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
                    </Form.Item>
                    <Form.Item
                        name="confirmPassword"
                        label={t('accountPage.confirmPassword')}
                        dependencies={['newPassword']}
                        hasFeedback
                        rules={[
                            { required: true, message: t('accountPage.required') },
                            ({ getFieldValue }) => ({
                                validator(_, value) {
                                    if (!value || getFieldValue('newPassword') === value) {
                                        return Promise.resolve();
                                    }
                                    return Promise.reject(new Error(t('accountPage.passwordMismatch')));
                                }
                            })
                        ]}
                    >
                        <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
                    </Form.Item>
                    <Form.Item>
                        <Space>
                            <Button type="primary" htmlType="submit" icon={<KeyOutlined />}>
                                {t('accountPage.submitChange')}
                            </Button>
                            <Button onClick={() => setResetTarget(null)}>{t('common.cancel')}</Button>
                        </Space>
                    </Form.Item>
                </Form>
            </Modal>
        </div>
    );
}