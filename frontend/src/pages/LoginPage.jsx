// src/pages/LoginPage.jsx
// Login page - equivalent to htroot/ConfigAccounts.html
import React, { useState } from 'react';
import { Form, Input, Button, Card, Typography, Alert, Divider, Space, Tag } from 'antd';
import { UserOutlined, LockOutlined, LoginOutlined } from '@ant-design/icons';
import { useAuth } from '../stores/auth.js';

const { Title, Text } = Typography;

export default function LoginPage() {
    const { login, loading, error } = useAuth();
    const [submitted, setSubmitted] = useState(false);

    const onFinish = async (values) => {
        setSubmitted(true);
        const ok = await login(values.username, values.password);
        if (ok) {
            window.location.href = '/';
        }
    };

    return (
        <div
            style={{
                minHeight: '100vh',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'linear-gradient(135deg, #5090d0 0%, #7ab3e0 100%)'
            }}
        >
            <Card style={{ width: 420, boxShadow: '0 8px 24px rgba(0,0,0,0.15)' }}>
                <div style={{ textAlign: 'center', marginBottom: 24 }}>
                    <Title level={2} style={{ margin: 0 }}>YaCy Node</Title>
                    <Text type="secondary">Decentralized Search Engine</Text>
                </div>

                {error && submitted && (
                    <Alert
                        message={error}
                        type="error"
                        showIcon
                        style={{ marginBottom: 16 }}
                    />
                )}

                <Form layout="vertical" onFinish={onFinish} autoComplete="off">
                    <Form.Item
                        label="Username"
                        name="username"
                        rules={[{ required: true, message: 'Please enter your username' }]}
                    >
                        <Input
                            prefix={<UserOutlined />}
                            placeholder="admin"
                            size="large"
                            autoFocus
                        />
                    </Form.Item>
                    <Form.Item
                        label="Password"
                        name="password"
                        rules={[{ required: true, message: 'Please enter your password' }]}
                    >
                        <Input.Password
                            prefix={<LockOutlined />}
                            placeholder="password"
                            size="large"
                        />
                    </Form.Item>
                    <Form.Item style={{ marginBottom: 8 }}>
                        <Button
                            type="primary"
                            htmlType="submit"
                            loading={loading}
                            block
                            size="large"
                            icon={<LoginOutlined />}
                        >
                            Sign in
                        </Button>
                    </Form.Item>
                </Form>

                <Divider plain style={{ margin: '16px 0' }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>Default account</Text>
                </Divider>

                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                    <Tag color="blue" style={{ width: '100%', padding: '4px 8px', textAlign: 'center' }}>
                        admin / yacy
                    </Tag>
                </Space>

                <div style={{ marginTop: 16, textAlign: 'center' }}>
                    <a href="/" style={{ color: '#5090d0' }}>← Back to home</a>
                </div>
            </Card>
        </div>
    );
}
