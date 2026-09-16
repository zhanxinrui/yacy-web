// src/pages/IndexPage.jsx
// Index browser - equivalent to htroot/IndexBrowser.html + Tables_p.html
import React, { useEffect, useState } from 'react';
import {
    Card, Row, Col, Statistic, Input, Button, Table, Tag, Space, Typography,
    Modal, Empty, message, Popconfirm, Tabs, Alert, List, Tooltip, Spin
} from 'antd';
import {
    DatabaseOutlined, SearchOutlined, ReloadOutlined, DeleteOutlined,
    FileTextOutlined, LinkOutlined, RiseOutlined, EyeOutlined,
    BranchesOutlined, MergeCellsOutlined, ThunderboltOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { indexApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text } = Typography;
const { TabPane } = Tabs;

export default function IndexPage() {
    const { t } = useTranslation();
    const [stats, setStats] = useState(null);
    const [urls, setUrls] = useState([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(25);
    const [searchTerm, setSearchTerm] = useState('');
    const [loading, setLoading] = useState(false);
    const [detail, setDetail] = useState(null);

    // ---- Dedup state ----
    const [dupGroups, setDupGroups] = useState([]);
    const [dupScanning, setDupScanning] = useState(false);
    const [dupMerging, setDupMerging] = useState(false);
    const [dedupResult, setDedupResult] = useState(null);

    const load = async () => {
        setLoading(true);
        try {
            const [s, u] = await Promise.all([
                indexApi.stats(),
                indexApi.urls({ limit: pageSize, offset: (page - 1) * pageSize, q: searchTerm || undefined })
            ]);
            setStats(s.data);
            setUrls(u.data.urls || []);
            // Backend returns the total separately so pagination knows
            // when to stop. The previous implementation used
            // `urls.length` which always equalled pageSize — making it
            // look like there was only ever one page of results.
            setTotal(typeof u.data.total === 'number' ? u.data.total : (u.data.urls || []).length);
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        // Re-run when page OR pageSize changes — but NOT on every
        // keystroke of searchTerm (the search button + Enter key
        // call onSearch which resets page to 1).
        load();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [page, pageSize]);

    const onSearch = () => {
        setPage(1);
        load();
    };

    const onDelete = async (hash) => {
        try {
            await indexApi.deleteUrl(hash);
            message.success(t('indexPage.deleted'));
            load();
        } catch (e) {
            message.error(t('indexPage.deleteFailed') + ': ' + e.message);
        }
    };

    const onClear = async () => {
        try {
            await indexApi.clear();
            message.success(t('indexPage.cleared'));
            load();
        } catch (e) {
            message.error(t('indexPage.deleteFailed') + ': ' + e.message);
        }
    };

    const onShowDetail = async (hash) => {
        try {
            const res = await indexApi.url(hash);
            setDetail(res.data);
        } catch (e) {
            message.error(t('indexPage.deleteFailed') + ': ' + e.message);
        }
    };

    // ---- Dedup handlers ----
    const onScanDuplicates = async () => {
        setDupScanning(true);
        try {
            const res = await indexApi.findDuplicates(200);
            setDupGroups(res.data.groups || []);
        } catch (e) {
            message.error(t('indexPage.dedupMergeFailed') + ': ' + e.message);
        }
        setDupScanning(false);
    };

    const onMergeGroup = async (group) => {
        setDupMerging(true);
        try {
            const hashes = group.items.map((it) => it.hash);
            const res = await indexApi.mergeDuplicates(hashes);
            const removed = res.data.removed?.length || 0;
            message.success(t('indexPage.dedupMerged', { removed }));
            // Refresh both the URL table and the duplicate list.
            await onScanDuplicates();
            load();
        } catch (e) {
            message.error(t('indexPage.dedupMergeFailed') + ': ' + e.message);
        }
        setDupMerging(false);
    };

    const onDedupAll = async () => {
        setDupMerging(true);
        try {
            const res = await indexApi.dedupAll({ dryRun: false });
            setDedupResult(res.data);
            message.success(t('indexPage.dedupAllDone', {
                merged: res.data.merged || 0,
                removed: res.data.removed || 0
            }));
            await onScanDuplicates();
            load();
        } catch (e) {
            message.error(t('indexPage.dedupMergeFailed') + ': ' + e.message);
        }
        setDupMerging(false);
    };

    const onDedupPreview = async () => {
        setDupMerging(true);
        try {
            const res = await indexApi.dedupAll({ dryRun: true });
            setDedupResult({ ...res.data, dryRun: true });
            message.info(t('indexPage.dedupAllPreviewHint'));
        } catch (e) {
            message.error(t('indexPage.dedupMergeFailed') + ': ' + e.message);
        }
        setDupMerging(false);
    };

    const columns = [
        {
            title: t('indexPage.hash'),
            dataIndex: 'hash',
            key: 'hash',
            width: 100,
            render: (h) => <Text code style={{ fontSize: 12 }}>{(h || '').substring(0, 8)}</Text>
        },
        {
            title: t('indexPage.url'),
            dataIndex: 'url',
            key: 'url',
            ellipsis: true,
            render: (u, r) => {
                // Some URLs are stored percent-encoded (e.g. %E4%B8%AD%E6%96%87
                // for CJK chars). Decoding for display only — we never
                // rewrite the underlying data, the link target uses the
                // original `u` so the browser does the right thing.
                let display = u;
                if (u && typeof u === 'string') {
                    try {
                        display = decodeURIComponent(u);
                    } catch (_) { display = u; }
                }
                const label = r.title || display || r.url || r.hash;
                return (
                    <a href={u} target="_blank" rel="noreferrer" title={u}>
                        {label}
                    </a>
                );
            }
        },
        {
            title: t('indexPage.status'),
            dataIndex: 'status',
            key: 'status',
            width: 100,
            render: (s) => {
                const map = {
                    indexed: t('indexPage.statusIndexed'),
                    failed: t('indexPage.statusFailed'),
                    pending: t('indexPage.statusPending')
                };
                return <Tag color={s === 'indexed' ? 'green' : s === 'failed' ? 'red' : 'default'}>{map[s] || s}</Tag>;
            }
        },
        {
            title: t('indexPage.size'),
            dataIndex: 'size',
            key: 'size',
            width: 80,
            render: (s) => s ? `${Math.round(s / 1024)} KB` : '-'
        },
        {
            title: t('indexPage.language'),
            dataIndex: 'language',
            key: 'language',
            width: 80,
            render: (l) => l ? <Tag color="cyan">{l}</Tag> : '-'
        },
        {
            title: t('indexPage.fetchedAt'),
            dataIndex: 'fetchedAt',
            key: 'fetchedAt',
            width: 120,
            render: (tm) => tm ? dayjs(tm).format('YYYY-MM-DD') : '-'
        },
        {
            title: t('indexPage.actions'),
            key: 'actions',
            width: 120,
            render: (_, r) => (
                <Space>
                    <Button
                        size="small"
                        icon={<EyeOutlined />}
                        onClick={() => onShowDetail(r.hash)}
                    />
                    <Popconfirm
                        title={t('indexPage.deleteUrlConfirm')}
                        onConfirm={() => onDelete(r.hash)}
                    >
                        <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                </Space>
            )
        }
    ];

    // Group rendering for the Dedup tab. We use Card+List (not Table) so
    // the layout can show the canonical URL on top, a list of member
    // hashes underneath, and a single "Merge this group" action button
    // — easier to scan than a wide Table.
    const renderDupGroup = (g) => (
        <Card
            size="small"
            key={g.canonicalHash}
            style={{ marginBottom: 12 }}
            title={
                <Space wrap>
                    <BranchesOutlined />
                    <Text strong>{g.host || '?'}</Text>
                    <Tag color="orange">{t('indexPage.dedupDupCount', { count: g.count })}</Tag>
                </Space>
            }
            extra={
                <Popconfirm
                    title={t('indexPage.dedupMergeGroup')}
                    description={g.canonicalUrl}
                    onConfirm={() => onMergeGroup(g)}
                    okText={t('indexPage.dedupMergeGroup')}
                    okType="primary"
                    cancelText={t('indexPage.cancelClear')}
                >
                    <Button
                        size="small"
                        type="primary"
                        icon={<MergeCellsOutlined />}
                        loading={dupMerging}
                    >
                        {t('indexPage.dedupMergeGroup')}
                    </Button>
                </Popconfirm>
            }
        >
            <Space direction="vertical" style={{ width: '100%' }} size="small">
                <div>
                    <Text type="secondary">{t('indexPage.dedupCanonical')}: </Text>
                    <Text code style={{ wordBreak: 'break-all' }}>{g.canonicalUrl}</Text>
                </div>
                <List
                    size="small"
                    header={<Text strong>{t('indexPage.dedupMembers')}</Text>}
                    dataSource={g.items}
                    renderItem={(it) => (
                        <List.Item>
                            <Space wrap style={{ width: '100%' }} >
                                <Text code style={{ fontSize: 12, width: 90 }}>{(it.hash || '').substring(0, 8)}</Text>
                                <Text style={{ flex: 1, wordBreak: 'break-all' }}>{it.url}</Text>
                                {it.hash === g.winnerHash && (
                                    <Tooltip title={t('indexPage.dedupWinner')}>
                                        <Tag color="green">{t('indexPage.dedupWinner')}</Tag>
                                    </Tooltip>
                                )}
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {it.lastCrawled ? dayjs(it.lastCrawled).format('YYYY-MM-DD') : '-'}
                                </Text>
                            </Space>
                        </List.Item>
                    )}
                />
            </Space>
        </Card>
    );

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <DatabaseOutlined /> {t('indexPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    {t('common.refresh')}
                </Button>
            </div>

            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('indexPage.totalUrls')}
                            value={stats?.urls?.total || 0}
                            prefix={<LinkOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('indexPage.indexed')}
                            value={stats?.urls?.byStatus?.indexed || 0}
                            valueStyle={{ color: '#3f8600' }}
                            prefix={<FileTextOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('indexPage.totalWords')}
                            value={stats?.index?.words || stats?.index?.totalWords || 0}
                            prefix={<RiseOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('status.rwiEntries')}
                            value={stats?.index?.rwi || 0}
                        />
                    </Card>
                </Col>
            </Row>

            <Card>
                <Tabs
                    tabBarExtraContent={
                        <Popconfirm
                            title={t('indexPage.clearConfirm')}
                            description={t('indexPage.clearDescription')}
                            onConfirm={onClear}
                            okText={t('indexPage.clearYes')}
                            okType="danger"
                            cancelText={t('indexPage.cancelClear')}
                        >
                            <Button danger size="small">
                                {t('indexPage.clearIndex')}
                            </Button>
                        </Popconfirm>
                    }
                >
                    <TabPane tab={t('indexPage.tabUrls')} key="urls">
                        <div style={{ marginBottom: 16, display: 'flex', gap: 8 }}>
                            <Input
                                placeholder={t('indexPage.urlSearchPlaceholder')}
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                onPressEnter={onSearch}
                                allowClear
                                style={{ maxWidth: 400 }}
                            />
                            <Button type="primary" icon={<SearchOutlined />} onClick={onSearch}>
                                {t('indexPage.searchBtn')}
                            </Button>
                        </div>
                        <Table
                            dataSource={urls}
                            columns={columns}
                            rowKey="hash"
                            loading={loading}
                            size="small"
                            pagination={{
                                current: page,
                                pageSize,
                                total,
                                showSizeChanger: true,
                                showTotal: (tot) => t('indexPage.totalLabel', { total: tot }),
                                onChange: (p, ps) => { setPage(p); setPageSize(ps); }
                            }}
                            locale={{
                                emptyText: <Empty description={t('indexPage.noUrls')} />
                            }}
                        />
                    </TabPane>
                    <TabPane tab={<span><BranchesOutlined />{t('indexPage.tabDedup')}</span>} key="dedup">
                        <Space direction="vertical" style={{ width: '100%' }} size="middle">
                            <Alert
                                type="info"
                                showIcon
                                message={t('indexPage.findDuplicates')}
                                description={t('indexPage.findDuplicatesHint')}
                            />
                            <Space wrap>
                                <Button
                                    type="primary"
                                    icon={<SearchOutlined />}
                                    onClick={onScanDuplicates}
                                    loading={dupScanning}
                                >
                                    {t('indexPage.findDuplicates')}
                                </Button>
                                <Popconfirm
                                    title={t('indexPage.dedupAllConfirm')}
                                    onConfirm={onDedupAll}
                                    okText={t('indexPage.dedupExecute')}
                                    okType="danger"
                                    cancelText={t('indexPage.cancelClear')}
                                >
                                    <Button
                                        danger
                                        icon={<ThunderboltOutlined />}
                                        loading={dupMerging}
                                    >
                                        {t('indexPage.dedupAll')}
                                    </Button>
                                </Popconfirm>
                                <Button
                                    icon={<EyeOutlined />}
                                    onClick={onDedupPreview}
                                    loading={dupMerging}
                                >
                                    {t('indexPage.dedupPreview')}
                                </Button>
                                {dupGroups.length > 0 && (
                                    <Text type="secondary">
                                        {t('indexPage.dedupGroupCount', { groups: dupGroups.length })}
                                    </Text>
                                )}
                            </Space>
                            {dedupResult && (
                                <Alert
                                    type={dedupResult.dryRun ? 'warning' : 'success'}
                                    showIcon
                                    message={
                                        dedupResult.dryRun
                                            ? t('indexPage.dedupAllPreviewHint')
                                            : t('indexPage.dedupAllDone', {
                                                merged: dedupResult.groups || 0,
                                                removed: dedupResult.removed || 0
                                            })
                                    }
                                    description={
                                        dedupResult.preview
                                            ? dedupResult.preview.map((p, i) => (
                                                <div key={i}>
                                                    <Text code>{p.host}</Text> · {p.canonicalUrl} · <Tag>{p.count}</Tag>
                                                </div>
                                            ))
                                            : null
                                    }
                                />
                            )}
                            <Spin spinning={dupScanning}>
                                {dupGroups.length === 0 ? (
                                    <Empty description={t('indexPage.dedupScanEmpty')} />
                                ) : (
                                    dupGroups.map(renderDupGroup)
                                )}
                            </Spin>
                        </Space>
                    </TabPane>
                </Tabs>
            </Card>

            <Modal
                title={t('indexPage.urlDetails')}
                open={!!detail}
                onCancel={() => setDetail(null)}
                footer={[<Button key="close" onClick={() => setDetail(null)}>{t('indexPage.close')}</Button>]}
                width={800}
            >
                {detail && (
                    <pre style={{ background: '#1e1e1e', color: '#d4d4d4', padding: 16, borderRadius: 4, overflow: 'auto', maxHeight: 500 }}>
                        {JSON.stringify(detail, null, 2)}
                    </pre>
                )}
            </Modal>
        </div>
    );
}
