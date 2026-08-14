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

const { Title, Text, Paragraph } = Typography;
const { TextArea } = Input;
const { TabPane } = Tabs;

const SOLR_PARAMS = [
    { name: 'q', type: 'text', required: true, desc: 'Query string' },
    { name: 'rows', type: 'number', desc: 'Number of results to return (default 10)' },
    { name: 'start', type: 'number', desc: 'Offset (default 0)' },
    { name: 'fl', type: 'text', desc: 'Field list to return (comma-separated)' },
    { name: 'fq', type: 'text', desc: 'Filter query' },
    { name: 'sort', type: 'text', desc: 'Sort field (e.g. score desc)' },
    { name: 'hl', type: 'boolean', desc: 'Highlight matches' },
    { name: 'hl.fl', type: 'text', desc: 'Highlight fields' },
    { name: 'defType', type: 'select', options: ['lucene', 'edismax'], desc: 'Query parser' }
];

const MCP_TOOLS = [
    { name: 'search', desc: 'Search the index', params: { q: 'string', limit: 'number?' } },
    { name: 'crawl', desc: 'Start a crawl', params: { url: 'string', depth: 'number?' } },
    { name: 'index_stats', desc: 'Get index statistics', params: {} },
    { name: 'crawl_status', desc: 'Get crawl status', params: { id: 'number' } },
    { name: 'peer_list', desc: 'List known peers', params: {} },
    { name: 'system_status', desc: 'Get system status', params: {} },
    { name: 'suggest', desc: 'Get query suggestions', params: { prefix: 'string' } }
];

function ParamInput({ name, info }) {
    return (
        <Form.Item
            name={name}
            label={
                <Space>
                    <Text code>{name}</Text>
                    {info.required && <Tag color="red">required</Tag>}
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

function ResponseBlock({ data }) {
    if (!data) return null;
    const text = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
    return (
        <Card
            title={
                <Space>
                    <CodeOutlined />
                    <span>Response</span>
                    <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => {
                            navigator.clipboard.writeText(text);
                            message.success('Copied');
                        }}
                    >
                        Copy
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
                message="Solr-compatible API"
                description="YaCy Node implements a Solr-compatible /solr/select endpoint. The query parser supports Lucene-style queries. Highlight, faceting and basic Solr params are translated to the local FTS5 backend."
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />
            <Form form={form} layout="vertical" onFinish={onRun}>
                <Row gutter={16}>
                    {SOLR_PARAMS.map((p) => (
                        <Col xs={24} md={12} key={p.name}>
                            <ParamInput name={p.name} info={p} />
                        </Col>
                    ))}
                </Row>
                <Form.Item>
                    <Button type="primary" htmlType="submit" icon={<PlayCircleOutlined />} loading={loading}>
                        Run query
                    </Button>
                </Form.Item>
            </Form>
            <Divider />
            <ResponseBlock data={response} />
        </div>
    );
}

function MCPTab() {
    const [form] = Form.useForm();
    const [response, setResponse] = useState(null);
    const [loading, setLoading] = useState(false);
    const [selectedTool, setSelectedTool] = useState('search');

    const tool = MCP_TOOLS.find((t) => t.name === selectedTool);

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
                message="MCP (Model Context Protocol)"
                description="MCP tools let AI agents interact with the search engine. The endpoint accepts JSON-RPC 2.0 requests at POST /mcp."
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
            />
            <Form form={form} layout="vertical" onFinish={onRun} key={selectedTool}>
                <Form.Item label="Tool">
                    <Select
                        value={selectedTool}
                        onChange={(v) => { setSelectedTool(v); form.resetFields(); }}
                        options={MCP_TOOLS.map((t) => ({ value: t.name, label: `${t.name} - ${t.desc}` }))}
                    />
                </Form.Item>
                {tool && Object.entries(tool.params).map(([name, type]) => (
                    <Form.Item
                        key={name}
                        name={name}
                        label={<Space><Text code>{name}</Text><Tag>{type}</Tag></Space>}
                    >
                        <Input placeholder={`${type} value`} />
                    </Form.Item>
                ))}
                <Form.Item>
                    <Button type="primary" htmlType="submit" icon={<PlayCircleOutlined />} loading={loading}>
                        Call tool
                    </Button>
                </Form.Item>
            </Form>
            <Divider />
            <ResponseBlock data={response} />
        </div>
    );
}

function RESTTab() {
    const ENDPOINTS = [
        {
            method: 'GET',
            path: '/api/status',
            desc: 'System status and stats',
            example: 'curl http://localhost:8091/api/status'
        },
        {
            method: 'GET',
            path: '/api/search?q=test&limit=10',
            desc: 'Search the index',
            example: 'curl "http://localhost:8091/api/search?q=test&limit=10"'
        },
        {
            method: 'GET',
            path: '/api/suggest?q=test',
            desc: 'Get query suggestions',
            example: 'curl "http://localhost:8091/api/suggest?q=test"'
        },
        {
            method: 'POST',
            path: '/api/crawl/create',
            desc: 'Create a crawl job',
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"url":"https://example.com","depth":2}\' http://localhost:8091/api/crawl/create'
        },
        {
            method: 'GET',
            path: '/api/crawl/list',
            desc: 'List all crawl jobs',
            example: 'curl http://localhost:8091/api/crawl/list'
        },
        {
            method: 'GET',
            path: '/api/index/stats',
            desc: 'Index statistics',
            example: 'curl http://localhost:8091/api/index/stats'
        },
        {
            method: 'POST',
            path: '/api/auth/login',
            desc: 'Authenticate and get a JWT',
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"username":"admin","password":"yacy"}\' http://localhost:8091/api/auth/login'
        },
        {
            method: 'GET',
            path: '/api/peers',
            desc: 'List P2P peers',
            example: 'curl http://localhost:8091/api/peers'
        },
        {
            method: 'GET',
            path: '/solr/select?q=*:*',
            desc: 'Solr-compatible select',
            example: 'curl "http://localhost:8091/solr/select?q=test&rows=5"'
        },
        {
            method: 'POST',
            path: '/mcp',
            desc: 'MCP JSON-RPC endpoint',
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"q":"test"}}}\' http://localhost:8091/mcp'
        },
        {
            method: 'POST',
            path: '/api/ai/rag',
            desc: 'RAG context retrieval',
            example: 'curl -X POST -H "Content-Type: application/json" -d \'{"query":"decentralized search","limit":5}\' http://localhost:8091/api/ai/rag'
        },
        {
            method: 'GET',
            path: '/proxy?url=...',
            desc: 'URL proxy',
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
                message="REST API"
                description="The complete REST API for YaCy Node. Most endpoints are public; admin endpoints (auth/*, crawl create/delete) require a Bearer token from /api/auth/login."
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
                                    <CopyOutlined /> Show curl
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
    return (
        <div>
            <Title level={2}>
                <ApiOutlined /> API Explorer
            </Title>
            <Paragraph type="secondary">
                Try out the Solr-compatible, MCP, and REST APIs in your browser.
            </Paragraph>

            <Tabs>
                <TabPane tab={<><RocketOutlined /> Solr</>} key="solr">
                    <SolrTab />
                </TabPane>
                <TabPane tab={<><RobotOutlined /> MCP</>} key="mcp">
                    <MCPTab />
                </TabPane>
                <TabPane tab={<><DatabaseOutlined /> REST</>} key="rest">
                    <RESTTab />
                </TabPane>
            </Tabs>
        </div>
    );
}
