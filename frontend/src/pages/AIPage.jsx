// src/pages/AIPage.jsx
// AI / RAG page - equivalent to htroot/llm.html
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Button, InputNumber, Space, Typography, message,
    Spin, Tag, Empty, Alert, Divider, Select
} from 'antd';
import {
    ApiOutlined, RobotOutlined, SearchOutlined, FileTextOutlined,
    SendOutlined, ThunderboltOutlined
} from '@ant-design/icons';
import { aiApi } from '../services/api.js';

const { Title, Text, Paragraph } = Typography;
const { TextArea } = Input;

function ResultCard({ result, query }) {
    if (!result) return null;
    return (
        <div>
            {result.prompt && (
                <Card title="Generated prompt" style={{ marginBottom: 16 }} size="small">
                    <pre style={{
                        background: '#f5f5f5',
                        padding: 12,
                        borderRadius: 4,
                        whiteSpace: 'pre-wrap',
                        fontSize: 12
                    }}>{result.prompt}</pre>
                </Card>
            )}

            {result.context && (
                <Card
                    title={
                        <Space>
                            <FileTextOutlined />
                            <span>Retrieved context ({result.context.length} chunks)</span>
                        </Space>
                    }
                    style={{ marginBottom: 16 }}
                    size="small"
                >
                    {result.context.length === 0 ? (
                        <Empty description="No context retrieved" />
                    ) : (
                        <div>
                            {result.context.map((c, i) => (
                                <div
                                    key={i}
                                    style={{
                                        padding: 12,
                                        marginBottom: 8,
                                        background: '#fafafa',
                                        borderLeft: '3px solid #5090d0',
                                        borderRadius: 4
                                    }}
                                >
                                    <div style={{ marginBottom: 4, fontSize: 12, color: '#666' }}>
                                        <a href={c.url} target="_blank" rel="noreferrer">{c.title || c.url}</a>
                                        <Tag style={{ marginLeft: 8 }}>score: {c.score?.toFixed(3)}</Tag>
                                    </div>
                                    <div style={{ fontSize: 13 }}>{c.snippet}</div>
                                </div>
                            ))}
                        </div>
                    )}
                </Card>
            )}

            {result.answer && (
                <Card
                    title={
                        <Space>
                            <RobotOutlined style={{ color: '#52c41a' }} />
                            <span>Answer</span>
                        </Space>
                    }
                    size="small"
                >
                    <Paragraph style={{ whiteSpace: 'pre-wrap' }}>{result.answer}</Paragraph>
                </Card>
            )}
        </div>
    );
}

export default function AIPage() {
    const [searchForm] = Form.useForm();
    const [promptForm] = Form.useForm();
    const [answerForm] = Form.useForm();

    const [searchResult, setSearchResult] = useState(null);
    const [promptResult, setPromptResult] = useState(null);
    const [answerResult, setAnswerResult] = useState(null);
    const [loading, setLoading] = useState({ search: false, prompt: false, answer: false });

    const onSearch = async (values) => {
        setLoading((s) => ({ ...s, search: true }));
        try {
            const res = await aiApi.rag(values.query, values.limit);
            setSearchResult(res.data);
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setLoading((s) => ({ ...s, search: false }));
    };

    const onPrompt = async (values) => {
        setLoading((s) => ({ ...s, prompt: true }));
        try {
            const res = await aiApi.prompt({
                query: values.query,
                system: values.system,
                maxContext: values.maxContext
            });
            setPromptResult(res.data);
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setLoading((s) => ({ ...s, prompt: false }));
    };

    const onAnswer = async (values) => {
        setLoading((s) => ({ ...s, answer: true }));
        try {
            const res = await aiApi.answer({
                query: values.query,
                llmCall: values.llmCall || 'echo'
            });
            setAnswerResult(res.data);
        } catch (e) {
            message.error('Failed: ' + e.message);
        }
        setLoading((s) => ({ ...s, answer: false }));
    };

    return (
        <div>
            <div style={{ marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <ApiOutlined /> AI / RAG
                </Title>
                <Paragraph type="secondary">
                    Retrieval-Augmented Generation: build context, prompts and answers grounded in your local index.
                </Paragraph>
            </div>

            <Alert
                message="About"
                description="YaCy Node provides RAG primitives (context retrieval, prompt construction, answer composition) that can be wired to any LLM provider. The server itself does not call an external LLM — it prepares the prompt/context and returns it; you supply the model call (or use the server echo as a placeholder)."
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 16 }}>
                {/* RAG Search */}
                <Card
                    title={
                        <Space>
                            <SearchOutlined />
                            <span>1. RAG Context Retrieval</span>
                        </Space>
                    }
                >
                    <Form form={searchForm} layout="vertical" onFinish={onSearch}>
                        <Form.Item name="query" label="Query" rules={[{ required: true }]}>
                            <Input placeholder="What is decentralized search?" />
                        </Form.Item>
                        <Form.Item name="limit" label="Max context chunks" initialValue={5}>
                            <InputNumber min={1} max={20} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item>
                            <Button
                                type="primary"
                                htmlType="submit"
                                icon={<SearchOutlined />}
                                loading={loading.search}
                                block
                            >
                                Retrieve context
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                {/* Prompt */}
                <Card
                    title={
                        <Space>
                            <ThunderboltOutlined />
                            <span>2. Prompt Builder</span>
                        </Space>
                    }
                >
                    <Form form={promptForm} layout="vertical" onFinish={onPrompt}>
                        <Form.Item name="query" label="Query" rules={[{ required: true }]}>
                            <Input placeholder="What is decentralized search?" />
                        </Form.Item>
                        <Form.Item name="system" label="System prompt" initialValue="You are a helpful assistant. Answer based on the provided context. If the context does not contain the answer, say so.">
                            <TextArea rows={3} />
                        </Form.Item>
                        <Form.Item name="maxContext" label="Max context chunks" initialValue={5}>
                            <InputNumber min={1} max={20} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item>
                            <Button
                                type="primary"
                                htmlType="submit"
                                icon={<ThunderboltOutlined />}
                                loading={loading.prompt}
                                block
                            >
                                Build prompt
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>
            </div>

            <Card
                title={
                    <Space>
                        <RobotOutlined />
                        <span>3. Full RAG Answer</span>
                    </Space>
                }
                style={{ marginBottom: 16 }}
            >
                <Form form={answerForm} layout="vertical" onFinish={onAnswer}>
                    <Form.Item name="query" label="Query" rules={[{ required: true }]}>
                        <Input placeholder="Ask anything..." />
                    </Form.Item>
                    <Form.Item name="llmCall" label="LLM call strategy" initialValue="echo">
                        <Select
                            options={[
                                { value: 'echo', label: 'Echo (no model — return context only)' },
                                { value: 'stub', label: 'Stub (return template answer)' }
                            ]}
                        />
                    </Form.Item>
                    <Form.Item>
                        <Button
                            type="primary"
                            htmlType="submit"
                            icon={<SendOutlined />}
                            loading={loading.answer}
                        >
                            Generate answer
                        </Button>
                    </Form.Item>
                </Form>
            </Card>

            {(searchResult || promptResult || answerResult) && (
                <Card title="Results">
                    {loading.search && <Spin tip="Retrieving context..." />}
                    {!loading.search && searchResult && (
                        <ResultCard result={searchResult} />
                    )}

                    <Divider />

                    {loading.prompt && <Spin tip="Building prompt..." />}
                    {!loading.prompt && promptResult && (
                        <ResultCard result={promptResult} />
                    )}

                    <Divider />

                    {loading.answer && <Spin tip="Generating answer..." />}
                    {!loading.answer && answerResult && (
                        <ResultCard result={answerResult} />
                    )}
                </Card>
            )}
        </div>
    );
}
