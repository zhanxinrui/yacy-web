// src/pages/APIPage.jsx
// API Explorer page - equivalent to htroot/API.html
import React, { useState } from 'react';
import {
    Card, Form, Input, Select, Button, Typography, message, Tabs,
    Tag, Space, Empty, Alert, Divider, Tooltip, Row, Col
} from 'antd';
import {
    ApiOutlined, PlayCircleOutlined, CopyOutlined, CodeOutlined,
    RocketOutlined, DatabaseOutlined, ClusterOutlined, RobotOutlined
} from '@ant-design/icons';
import { mcpApi, solrApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;
const { TextArea } = Input;
const { TabPane } = Tabs;

function SOLR_PARAMS(t) {
    return [
        { name: 'q', type: 'text', required: true, desc: t('apiPage.param_q') },
        { name: 'rows', type: 'number', desc: t('apiPage.param_rows') },
        { name: 'start', type: 'number', desc: t('apiPage.param_start') },
        { name: 'fl', type: 'text', desc: t('apiPage.param_fl') },
        { name: 'fq', type: 'text', desc: t('apiPage.param_fq') },
        { name: 'sort', type: 'text', desc: t('apiPage.param_sort') },
        { name: 'hl', type: 'boolean', desc: t('apiPage.param_hl') },
        { name: 'hl.fl', type: 'text', desc: t('apiPage.param_hlfl') },
        { name: 'defType', type: 'select', options: ['lucene', 'edismax'], desc: t('apiPage.param_defType') }
    ];
}

function MCP_TOOLS(t) {
    return [
        { name: 'search', desc: t('apiPage.mcp_tool_search'), params: { q: 'string', limit: 'number?' } },
        { name: 'crawl', desc: t('apiPage.mcp_tool_crawl'), params: { url: 'string', depth: 'number?' } },
        { name: 'index_stats', desc: t('apiPage.mcp_tool_indexStats'), params: {} },
        { name: 'crawl_status', desc: t('apiPage.mcp_tool_crawlStatus'), params: { id: 'number' } },
        { name: 'peer_list', desc: t('apiPage.mcp_tool_peerList'), params: {} },
        { name: 'system_status', desc: t('apiPage.mcp_tool_systemStatus'), params: {} },
        { name: 'suggest', desc: t('apiPage.mcp_tool_suggest'), params: { prefix: 'string' } }
    ];
}

function ParamInput({ name, info, t }) {
    return (
        <Form.Item
            name={name}
            label={
                <Space>
                    <Text code>{name}</Text>
                    {info.required && <Tag color="red">{t('apiPage.required')}</Tag>}
                </Space>
            }
        >
            {info.type === 'number' ? (
                <Input type="number" placeholder={info.desc} />
            ) : info.type === 'boolean' ? (
                <Select
                    placeholder={info.desc}
                    options={[
                        { value: 'true', label: 'true' },
                        { value: 'false', label: 'false' }
                    ]}
                />
            ) : info.type === 'select' ? (
                <Select placeholder={info.desc} options={info.options.map((o) => ({ value: o, label: o }))} />
            ) : (
                <Input placeholder={info.desc} />
            )}
        </Form.Item>
    );
}

function ResponseBlock({ data, t }) {
    if (!data) return null;
    const text = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
    return (
        <Card
            title={
                <Space>
                    <CodeOutlined />
                    <span>{t('apiPage.response')}</span>
                    <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => {
                            navigator.clipboard.writeText(text);
                            message.success(t('apiPage.copied'));
                        }}
                    >
                        {t('apiPage.copy')}
                    </Button>
                </Space>
            }
            size="small"
        >
            <pre className="code-block" style={{ maxHeight: 500, overflow: 'auto' }}>
                {text}
            </pre>
        </Card>
    );
}

function SolrTab() {
    const { t } = useTranslation();
    const [form] = Form.useForm();
    const [response, setResponse] = useState(null);
    const [loading, setLoading] = useState(false);

    const onRun = async (values) => {
        setLoading(true);
        try {
            const params = {};
            Object.entries(values).forEach(([k, v]) => {
                if (v !== '' && v !== undefined && v !== null) {
                    params[k] = v;
                }
            });
            const res = await solrApi.select(params);
            setResponse(res.data);
        } catch (e) {
            setResponse({ error: e.response?.data || e.message });
        }
        setLoading(false);
    };

    return (
        <div>
            <Alert
                message={t('apiPage.solrAlertTitle')}
                description={t('apiPage.solrAlertDesc')}
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />
            <Form form={form} layout="vertical" onFinish={onRun}>
                <Row gutter={16}>
                    {SOLR_PARAMS(t).map((p) => (
                        <Col xs={24} md={12} key={p.name}>
                            <ParamInput name={p.name} info={p} t={t} />
                        </Col>
                    ))}
                </Row>
                <Form.Item>
                    <Button type="primary" htmlType="submit" icon={<PlayCircleOutlined />} loading={loading}>
                        {t('apiPage.runQuery')}
                    </Button>
                </Form.Item>
            </Form>
            <Divider />
            <ResponseBlock data={response} t={t} />
        </div>
    );
}

function MCPTab() {
    const { t } = useTranslation();
    const [form] = Form.useForm();
    const [response, setResponse] = useState(null);
    const [loading, setLoading] = useState(false);
    const [selectedTool, setSelectedTool] = useState('search');

    const tool = MCP_TOOLS(t).find((tool) => tool.name === selectedTool);

    const onRun = async (values) => {
        setLoading(true);
        const args = {};
        Object.entries(values).forEach(([k, v]) => {
            if (v !== '' && v !== undefined && v !== null) args[k] = v;
        });
        try {
            const res = await mcpApi.call({
                jsonrpc: '2.0',
                id: Date.now(),
                method: 'tools/call',
                params: { name: selectedTool, arguments: args }
            });
            setResponse(res.data);
        } catch (e) {
            setResponse({ error: e.response?.data || e.message });
        }
        setLoading(false);
    };

    return (
        <div>
            <Alert
                message={t('apiPage.mcpAlertTitle')}
                description={t('apiPage.mcpAlertDesc')}
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />
            <Form form={form} layout="vertical" onFinish={onRun} key={selectedTool}>
                <Form.Item label={t('apiPage.tool')}>
                    <Select
                        value={selectedTool}
                        onChange={(v) => { setSelectedTool(v); form.resetFields(); }}
                        options={MCP_TOOLS(t).map((tool) => ({ value: tool.name, label: `${tool.name} - ${tool.desc}` }))}
                    />
                </Form.Item>
                {tool && Object.entries(tool.params).map(([name, type]) => (
                    <Form.Item
                        key={name}
                        name={name}
                        label={<Space><Text code>{name}</Text><Tag>{type}</Tag></Space>}
                    >
                        <Input placeholder={t('apiPage.valuePlaceholder', { type })} />
                    </Form.Item>
                ))}
                <Form.Item>
                    <Button type="primary" htmlType="submit" icon={<PlayCircleOutlined />} loading={loading}>
                        {t('apiPage.callTool')}
                    </Button>
                </Form.Item>
            </Form>
            <Divider />
            <ResponseBlock data={response} t={t} />
        </div>
    );
}

function RESTTab() {
    const { t } = useTranslation();
    const ENDPOINTS = [
        {
            method: 'GET',
            path: '/api/status',
            desc: t('apiPage.desc_status'),
            example: 'curl http://localhost:8091/api/status'
        },
        {
            method: 'GET',
            path: '/api/search?q=test&limit=10',
            desc: t('apiPage.desc_search'),
            example: 'curl "http://localhost:8091/api/search?q=test&limit=10"'
        },
        {
            method: 'GET',
            path: '/api/suggest?q=test',
            desc: t('apiPage.desc_suggest'),
            example: 'curl "http://localhost:8091/api/suggest?q=test"'
        },
        {
            method: 'POST',
            path: '/api/crawl/create',
            desc: t('apiPage.desc_crawlCreate'),
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"url":"https://example.com","depth":2}\' http://localhost:8091/api/crawl/create'
        },
        {
            method: 'GET',
            path: '/api/crawl/list',
            desc: t('apiPage.desc_crawlList'),
            example: 'curl http://localhost:8091/api/crawl/list'
        },
        {
            method: 'GET',
            path: '/api/index/stats',
            desc: t('apiPage.desc_indexStats'),
            example: 'curl http://localhost:8091/api/index/stats'
        },
        {
            method: 'POST',
            path: '/api/auth/login',
            desc: t('apiPage.desc_authLogin'),
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"username":"admin","password":"yacy"}\' http://localhost:8091/api/auth/login'
        },
        {
            method: 'GET',
            path: '/api/peers',
            desc: t('apiPage.desc_peers'),
            example: 'curl http://localhost:8091/api/peers'
        },
        {
            method: 'GET',
            path: '/solr/select?q=*:*',
            desc: t('apiPage.desc_solr'),
            example: 'curl "http://localhost:8091/solr/select?q=test&rows=5"'
        },
        {
            method: 'POST',
            path: '/mcp',
            desc: t('apiPage.desc_mcp'),
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"q":"test"}}}\' http://localhost:8091/mcp'
        },
        {
            method: 'POST',
            path: '/api/ai/rag',
            desc: t('apiPage.desc_aiRag'),
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"query":"decentralized search","limit":5}\' http://localhost:8091/api/ai/rag'
        },
        {
            method: 'GET',
            path: '/proxy?url=...',
            desc: t('apiPage.desc_proxy'),
            example: 'curl "http://localhost:8091/proxy?url=https://example.com"'
        }
    ];

    const METHOD_COLORS = {
        GET: 'green',
        POST: 'blue',
        PUT: 'orange',
        DELETE: 'red'
    };

    return (
        <div>
            <Alert
                message={t('apiPage.restAlertTitle')}
                description={t('apiPage.restAlertDesc')}
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />
            <Row gutter={[16, 16]}>
                {ENDPOINTS.map((ep) => (
                    <Col xs={24} key={ep.path}>
                        <Card size="small">
                            <Space wrap>
                                <Tag color={METHOD_COLORS[ep.method]} style={{ fontWeight: 600 }}>
                                    {ep.method}
                                </Tag>
                                <Text code>{ep.path}</Text>
                            </Space>
                            <div style={{ marginTop: 8, color: '#666' }}>{ep.desc}</div>
                            <details style={{ marginTop: 8 }}>
                                <summary style={{ cursor: 'pointer', color: '#5090d0' }}>
                                    <CopyOutlined /> {t('apiPage.showCurl')}
                                </summary>
                                <pre className="code-block" style={{ marginTop: 8, fontSize: 12 }}>
                                    {ep.example}
                                </pre>
                            </details>
                        </Card>
                    </Col>
                ))}
            </Row>
        </div>
    );
}

export default function APIPage() {
    const { t } = useTranslation();
    return (
        <div>
            <Title level={2}>
                <ApiOutlined /> {t('apiPage.title')}
            </Title>
            <Paragraph type="secondary">
                {t('apiPage.tryItOut')}
            </Paragraph>

            <Tabs>
                <TabPane tab={<><RocketOutlined /> {t('apiPage.tabSolr')}</>} key="solr">
                    <SolrTab />
                </TabPane>
                <TabPane tab={<><RobotOutlined /> {t('apiPage.tabMcp')}</>} key="mcp">
                    <MCPTab />
                </TabPane>
                <TabPane tab={<><DatabaseOutlined /> {t('apiPage.tabRest')}</>} key="rest">
                    <RESTTab />
                </TabPane>
            </Tabs>
        </div>
    );
}
