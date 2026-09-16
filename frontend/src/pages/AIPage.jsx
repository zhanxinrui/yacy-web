// src/pages/AIPage.jsx
// AI / RAG page - equivalent to htroot/llm.html
import React, { useEffect, useState } from 'react';
import {
    Card, Form, Input, Button, InputNumber, Space, Typography, message,
    Spin, Tag, Empty, Alert, Divider, Select, Switch, Tooltip, Collapse
} from 'antd';
import {
    ApiOutlined, RobotOutlined, SearchOutlined, FileTextOutlined,
    SendOutlined, ThunderboltOutlined, SettingOutlined, ReloadOutlined,
    CheckCircleOutlined, CloseCircleOutlined, LinkOutlined
} from '@ant-design/icons';
import { aiApi, llmApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;
const { TextArea } = Input;

function ResultCard({ result, t }) {
    if (!result) return null;
    // Tolerate both array form (documents) and string form (context) coming
    // from the backend so the React tree doesn't crash if the backend
    // returns either shape.
    const docs = Array.isArray(result.documents)
        ? result.documents
        : Array.isArray(result.context)
            ? result.context
            : (typeof result.context === 'string' && result.context
                ? [{ index: 1, title: t('aiPage.contextDocTitle'), snippet: result.context }]
                : []);

    return (
        <div>
            {result.prompt && (
                <Card title={t('aiPage.generatedPrompt')} style={{ marginBottom: 16 }} size="small">
                    <pre style={{
                        background: '#f5f5f5',
                        padding: 12,
                        borderRadius: 4,
                        whiteSpace: 'pre-wrap',
                        fontSize: 12
                    }}>{result.prompt}</pre>
                </Card>
            )}

            {docs.length > 0 && (
                <Card
                    title={
                        <Space>
                            <FileTextOutlined />
                            <span>{t('aiPage.retrievedContext', { count: docs.length })}</span>
                        </Space>
                    }
                    style={{ marginBottom: 16 }}
                    size="small"
                >
                    <div>
                        {docs.map((c, i) => (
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
                                    <Tag style={{ marginLeft: 8 }}>{t('aiPage.scoreLabel')}: {typeof c.score === 'number' ? c.score.toFixed(3) : '-'}</Tag>
                                    {c.source === 'remote' && (
                                        <Tag color="purple" style={{ marginLeft: 4 }}>{t('searchPage.remotePeer')}: {c.peer || t('searchPage.p2pBadge', { ok: 0, total: 0, remote: 0 })}</Tag>
                                    )}
                                </div>
                                <div style={{ fontSize: 13 }}>{c.snippet}</div>
                            </div>
                        ))}
                    </div>
                </Card>
            )}

            {docs.length === 0 && result.totalResults === 0 && (
                <Card style={{ marginBottom: 16 }} size="small">
                    <Empty description={t('aiPage.noContextRetrieved')} />
                </Card>
            )}

            {result.answer && (
                <Card
                    title={
                        <Space>
                            <RobotOutlined style={{ color: '#52c41a' }} />
                            <span>{t('aiPage.answerTitle')}</span>
                            {result.provider && (
                                <Tag color={result.provider === 'local' ? 'green' : result.provider === 'remote' ? 'blue' : 'orange'}>
                                    {result.provider === 'stub' ? t('aiPage.providerStub') : `${result.provider} · ${result.model || ''}`}
                                </Tag>
                            )}
                        </Space>
                    }
                    size="small"
                >
                    <Paragraph style={{ whiteSpace: 'pre-wrap' }}>{result.answer}</Paragraph>
                    {result.error && (
                        <Alert
                            type="warning"
                            showIcon
                            style={{ marginTop: 8 }}
                            message={t('aiPage.llmError', { error: result.error })}
                        />
                    )}
                </Card>
            )}
        </div>
    );
}

function LLMConfigPanel({ t, onConfigSaved }) {
    const [form] = Form.useForm();
    const [status, setStatus] = useState(null);   // null | 'ok' | 'fail'
    const [statusMsg, setStatusMsg] = useState('');
    const [loadingConfig, setLoadingConfig] = useState(false);
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const [loadingModels, setLoadingModels] = useState(false);
    const [models, setModels] = useState([]);
    const [apiKeyMasked, setApiKeyMasked] = useState('');

    const loadConfig = async () => {
        setLoadingConfig(true);
        try {
            const r = await llmApi.getConfig();
            const cfg = r.data || {};
            form.setFieldsValue({
                enabled: cfg.enabled !== false,
                baseUrl: cfg.baseUrl || 'http://127.0.0.1:11434',
                model: cfg.model || 'llama3.2',
                timeoutMs: cfg.timeoutMs || 60000,
                apiKey: '' // never echoed back
            });
            setApiKeyMasked(cfg.apiKeyMasked || '');
            setModels([]);
        } catch (e) {
            message.error(t('aiPage.llmLoadFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setLoadingConfig(false);
    };

    useEffect(() => { loadConfig(); /* eslint-disable-next-line */ }, []);

    const onSave = async (values) => {
        setSaving(true);
        try {
            const payload = { ...values };
            // Don't clobber the stored api key when the field is empty.
            if (!payload.apiKey) delete payload.apiKey;
            await llmApi.setConfig(payload);
            message.success(t('aiPage.llmSaved'));
            form.setFieldsValue({ apiKey: '' });
            setApiKeyMasked(values.apiKey ? values.apiKey.slice(0, 4) + '…' + values.apiKey.slice(-2) : apiKeyMasked);
            onConfigSaved?.();
        } catch (e) {
            message.error(t('aiPage.llmSaveFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setSaving(false);
    };

    const onLoadModels = async () => {
        setLoadingModels(true);
        setStatus(null);
        try {
            const r = await llmApi.listModels();
            setModels(r.data.models || []);
            if ((r.data.models || []).length === 0) {
                message.warning(t('aiPage.llmNoModels'));
            } else {
                message.success(t('aiPage.llmModelsLoaded', { count: r.data.models.length }));
            }
        } catch (e) {
            setStatus('fail');
            setStatusMsg(e.response?.data?.error || e.message);
            message.error(t('aiPage.llmTestFailed') + ': ' + (e.response?.data?.error || e.message));
            setModels([]);
        }
        setLoadingModels(false);
    };

    const onTest = async () => {
        setTesting(true);
        setStatus(null);
        setStatusMsg('');
        try {
            // Test by listing models — that's enough to confirm baseUrl/apiKey work.
            const r = await llmApi.listModels();
            if ((r.data.models || []).length > 0) {
                setStatus('ok');
                setStatusMsg(t('aiPage.llmTestOk', { count: r.data.models.length }));
                message.success(t('aiPage.llmTestOk', { count: r.data.models.length }));
                setModels(r.data.models);
            } else {
                setStatus('fail');
                setStatusMsg(t('aiPage.llmNoModels'));
                message.warning(t('aiPage.llmNoModels'));
            }
        } catch (e) {
            setStatus('fail');
            setStatusMsg(e.response?.data?.error || e.message);
            message.error(t('aiPage.llmTestFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setTesting(false);
    };

    return (
        <Collapse
            ghost
            style={{ marginBottom: 16 }}
            items={[{
                key: 'llm',
                label: (
                    <Space>
                        <SettingOutlined />
                        <Text strong>{t('aiPage.llmConfigTitle')}</Text>
                        <Tag color={form.getFieldValue('enabled') === false ? 'default' : 'green'}>
                            {form.getFieldValue('baseUrl') || 'http://127.0.0.1:11434'}
                        </Tag>
                    </Space>
                ),
                children: (
                    <Spin spinning={loadingConfig}>
                        <Form
                            form={form}
                            layout="vertical"
                            onFinish={onSave}
                            initialValues={{
                                enabled: true,
                                baseUrl: 'http://127.0.0.1:11434',
                                model: 'llama3.2',
                                timeoutMs: 60000
                            }}
                        >
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                                <Form.Item name="enabled" label={t('aiPage.llmEnabled')} valuePropName="checked">
                                    <Switch />
                                </Form.Item>
                                <Form.Item name="baseUrl" label={t('aiPage.llmBaseUrl')} rules={[{ required: true, type: 'url', message: t('aiPage.llmBaseUrlInvalid') }]}>
                                    <Input placeholder="http://127.0.0.1:11434" prefix={<LinkOutlined />} />
                                </Form.Item>
                                <Form.Item name="apiKey" label={t('aiPage.llmApiKey')} extra={apiKeyMasked ? t('aiPage.llmApiKeyCurrent', { masked: apiKeyMasked }) : t('aiPage.llmApiKeyNone')}>
                                    <Input.Password placeholder={apiKeyMasked ? '••••••••' : t('aiPage.llmApiKeyPlaceholder')} autoComplete="off" />
                                </Form.Item>
                                <Form.Item name="model" label={t('aiPage.llmModel')} rules={[{ required: true }]}>
                                    <Input placeholder="llama3.2" />
                                </Form.Item>
                                <Form.Item name="timeoutMs" label={t('aiPage.llmTimeout')}>
                                    <InputNumber min={5000} max={600000} step={5000} style={{ width: '100%' }} />
                                </Form.Item>
                            </div>
                            <Space wrap>
                                <Button type="primary" htmlType="submit" icon={<SettingOutlined />} loading={saving}>
                                    {t('common.save')}
                                </Button>
                                <Button icon={<ReloadOutlined />} onClick={onLoadModels} loading={loadingModels}>
                                    {t('aiPage.llmLoadModels')}
                                </Button>
                                <Button icon={<LinkOutlined />} onClick={onTest} loading={testing}>
                                    {t('aiPage.llmTest')}
                                </Button>
                                {status === 'ok' && (
                                    <Tag icon={<CheckCircleOutlined />} color="success">{statusMsg}</Tag>
                                )}
                                {status === 'fail' && (
                                    <Tag icon={<CloseCircleOutlined />} color="error">{statusMsg}</Tag>
                                )}
                                {models.length > 0 && (
                                    <Tooltip title={t('aiPage.llmModelsList')}>
                                        <Tag color="blue">{models.length} {t('aiPage.llmModelsLoadedShort')}</Tag>
                                    </Tooltip>
                                )}
                            </Space>
                        </Form>
                    </Spin>
                )
            }]}
        />
    );
}

export default function AIPage() {
    const { t } = useTranslation();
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
            message.error(t('aiPage.queryFailed') + ': ' + e.message);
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
            message.error(t('aiPage.queryFailed') + ': ' + e.message);
        }
        setLoading((s) => ({ ...s, prompt: false }));
    };

    const onAnswer = async (values) => {
        setLoading((s) => ({ ...s, answer: true }));
        try {
            // llmCall is no longer honoured server-side — the server reads
            // its own LLM config from llm.baseUrl/llm.model/llm.apiKey.
            // Keep the field as an alias so old callers don't break.
            const res = await aiApi.answer({ query: values.query });
            setAnswerResult(res.data);
        } catch (e) {
            message.error(t('aiPage.queryFailed') + ': ' + e.message);
        }
        setLoading((s) => ({ ...s, answer: false }));
    };

    return (
        <div>
            <div style={{ marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <ApiOutlined /> {t('aiPage.title')}
                </Title>
                <Paragraph type="secondary">
                    {t('aiPage.subtitle')}
                </Paragraph>
            </div>

            <Alert
                message={t('aiPage.aboutTitle')}
                description={t('aiPage.aboutDesc')}
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />

            <LLMConfigPanel t={t} />

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 16 }}>
                {/* RAG Search */}
                <Card
                    title={
                        <Space>
                            <SearchOutlined />
                            <span>{t('aiPage.step1Title')}</span>
                        </Space>
                    }
                >
                    <Form form={searchForm} layout="vertical" onFinish={onSearch}>
                        <Form.Item name="query" label={t('aiPage.queryLabel')} rules={[{ required: true }]}>
                            <Input placeholder={t('aiPage.queryPlaceholderRag')} />
                        </Form.Item>
                        <Form.Item name="limit" label={t('aiPage.maxContextChunks')} initialValue={5}>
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
                                {t('aiPage.retrieveContext')}
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>

                {/* Prompt */}
                <Card
                    title={
                        <Space>
                            <ThunderboltOutlined />
                            <span>{t('aiPage.step2Title')}</span>
                        </Space>
                    }
                >
                    <Form form={promptForm} layout="vertical" onFinish={onPrompt}>
                        <Form.Item name="query" label={t('aiPage.queryLabel')} rules={[{ required: true }]}>
                            <Input placeholder={t('aiPage.queryPlaceholderRag')} />
                        </Form.Item>
                        <Form.Item name="system" label={t('aiPage.systemPromptLabel')} initialValue={t('aiPage.systemPromptDefault')}>
                            <TextArea rows={3} />
                        </Form.Item>
                        <Form.Item name="maxContext" label={t('aiPage.maxContextChunks')} initialValue={5}>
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
                                {t('aiPage.buildPrompt')}
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>
            </div>

            <Card
                title={
                    <Space>
                        <RobotOutlined />
                        <span>{t('aiPage.step3Title')}</span>
                    </Space>
                }
                style={{ marginBottom: 16 }}
            >
                <Form form={answerForm} layout="vertical" onFinish={onAnswer}>
                    <Form.Item name="query" label={t('aiPage.queryLabel')} rules={[{ required: true }]}>
                        <Input placeholder={t('aiPage.queryPlaceholderAsk')} />
                    </Form.Item>
                    <Form.Item>
                        <Button
                            type="primary"
                            htmlType="submit"
                            icon={<SendOutlined />}
                            loading={loading.answer}
                        >
                            {t('aiPage.generateAnswer')}
                        </Button>
                    </Form.Item>
                </Form>
            </Card>

            {(searchResult || promptResult || answerResult) && (
                <Card title={t('aiPage.resultsTitle')}>
                    {loading.search && <Spin tip={t('aiPage.retrieving')} />}
                    {!loading.search && searchResult && (
                        <ResultCard result={searchResult} t={t} />
                    )}

                    <Divider />

                    {loading.prompt && <Spin tip={t('aiPage.buildingPrompt')} />}
                    {!loading.prompt && promptResult && (
                        <ResultCard result={promptResult} t={t} />
                    )}

                    <Divider />

                    {loading.answer && <Spin tip={t('aiPage.generatingAnswer')} />}
                    {!loading.answer && answerResult && (
                        <ResultCard result={answerResult} t={t} />
                    )}
                </Card>
            )}
        </div>
    );
}