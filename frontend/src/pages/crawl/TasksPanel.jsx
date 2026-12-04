// src/pages/crawl/TasksPanel.jsx
// 爬取任务分区：任务表、筛选、新建任务、Frontier 队列与详情弹窗。
import { Alert, Affix, Button, Card, Col, Divider, Form, Input, InputNumber, Modal, Popconfirm, Row, Space, Spin, Table, Tabs, Tag, Tooltip, message } from 'antd';
import { DeleteOutlined, GlobalOutlined, PauseOutlined, PlayCircleOutlined, PlusOutlined, ReloadOutlined, StopOutlined, ThunderboltOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { Paragraph, STATUS_COLORS, TabPane, Text, formatIdleSeconds, statusLabel } from './shared.jsx';
import { useCrawlConsoleState } from './consoleContext.js';

export default function TasksPanel() {
    const {
        columns, crawls, creating, detail, detailLoading, enqueueBusy, enqueueUrl, filter, form,
        frontierLoading, frontierQueue, frontierQueueOffset, frontierQueueState, frontierStats,
        loadFrontierQueue, loadFrontierStats, loading, onCreate, onEnqueue, onFrontierRecrawl,
        onFrontierRemove, onResumeStuck, onRetryFailed, setDetail, setEnqueueUrl, setFilter,
        setFrontierQueueOffset, setFrontierQueueState, stats, statsLoading, t,
        engine, engineBusy, onPauseAll, onRestartFailed, onStartAll, onStopAll, onStopEngine,
    } = useCrawlConsoleState();

    // Disabled rather than hidden when there is nothing to act on: a control
    // bar that changes shape between ticks is unreadable, and "no task is
    // running" is itself the information the button is conveying.
    const activeCount = crawls.filter(
        (c) => ['running', 'stalled', 'queued'].includes(c.status)
    ).length;
    const retryableCount = crawls.filter(
        (c) => ['failed', 'stopped'].includes(c.status)
    ).length;

    return (
        <div>
        {/* ---- Control bar ----
            批量操作放在任务表上方：它们作用于当前列表里的所有任务，不是某一行。
            引擎那颗单独分在右侧——它停的是工作池本身，与"停止全部任务"不是同一件事：
            前者让所有任务进入 stopped 并且可以被重新执行，后者只是不再领新任务，
            已停的任务依旧停着。把两者合成一颗按钮，代价是用户以为自己关掉了爬虫。

            Affixed because the table is the tall part of this section: once the
            operator scrolled down to a stalled task, the bulk controls had
            scrolled out of view and the task could not be stopped without
            scrolling back up -- read as "the buttons don't exist". */}
        <Affix offsetTop={0} style={{ marginBottom: 16 }}>
        <Card size="small" style={{ boxShadow: '0 1px 4px rgba(0,0,0,0.10)' }}>
            <Space wrap align="center" size={8} style={{ width: '100%', justifyContent: 'space-between' }}>
                <Space wrap align="center" size={8}>
                    <Button
                        type="primary"
                        icon={<PlayCircleOutlined />}
                        loading={engineBusy}
                        onClick={onStartAll}
                    >
                        {t('crawlPage.controlStartAll')}
                    </Button>
                    <Button icon={<PauseOutlined />} disabled={!activeCount} onClick={onPauseAll}>
                        {t('crawlPage.controlPauseAll')}
                    </Button>
                    <Button danger icon={<StopOutlined />} disabled={!activeCount} onClick={onStopAll}>
                        {t('crawlPage.controlStopAll')}
                    </Button>
                    <Button icon={<ReloadOutlined />} disabled={!retryableCount} onClick={onRestartFailed}>
                        {t('crawlPage.controlRestartFailed')}
                    </Button>
                </Space>
                <Space wrap align="center" size={8}>
                    <Tag color={engine?.running ? 'processing' : 'default'} icon={<ThunderboltOutlined />}>
                        {engine?.running ? t('crawlPage.engineRunning') : t('crawlPage.engineStopped')}
                    </Tag>
                    {engine && (
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('crawlPage.engineFetched')}: {(engine.workers || []).reduce((n, w) => n + (w.fetched || 0), 0)}
                            {engine.parked?.length
                                ? ` · ${t('crawlPage.engineParked', { count: engine.parked.length })}`
                                : ''}
                        </Text>
                    )}
                    <Divider type="vertical" style={{ height: 24 }} />
                    <Tooltip title={t('crawlPage.controlStopEngineHint')}>
                        <Button
                            size="small"
                            type="link"
                            danger
                            disabled={!engine?.running}
                            onClick={onStopEngine}
                        >
                            {t('crawlPage.controlStopEngine')}
                        </Button>
                    </Tooltip>
                </Space>
            </Space>
        </Card>
        </Affix>

        <Tabs activeKey={filter} onChange={setFilter}>
            <TabPane tab={t('crawlPage.tabAll')} key="all" />
            <TabPane tab={t('crawlPage.tabRunning')} key="running" />
            <TabPane tab={t('crawlPage.tabQueued')} key="queued" />
            <TabPane tab={t('crawlPage.tabFinished')} key="finished" />
            <TabPane tab={t('crawlPage.tabFailed')} key="failed" />
            <TabPane tab={t('crawlPage.tabPaused')} key="paused" />
        </Tabs>

        <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
            {!stats && statsLoading && (
                <Col span={24} style={{ textAlign: 'center', padding: '8px 0' }}>
                    <Spin size="small" />
                </Col>
            )}
            {stats && (
                <>
                    <Col xs={12} md={4}>
                        <Card>
                            <Text type="secondary">{t('crawlPage.statTotal')}</Text>
                            <div style={{ fontSize: 24, fontWeight: 600 }}>{stats.total || 0}</div>
                        </Card>
                    </Col>
                    <Col xs={12} md={4}>
                        <Card>
                            <Text type="secondary">{t('crawlPage.statRunning')}</Text>
                            <div style={{ fontSize: 24, fontWeight: 600, color: '#5090d0' }}>
                                {stats.byStatus?.running || 0}
                            </div>
                        </Card>
                    </Col>
                    <Col xs={12} md={4}>
                        <Card>
                            <Text type="secondary">{t('crawlPage.statQueued')}</Text>
                            <div style={{ fontSize: 24, fontWeight: 600, color: '#faad14' }}>
                                {stats.byStatus?.queued || 0}
                            </div>
                        </Card>
                    </Col>
                    <Col xs={12} md={4}>
                        <Card>
                            <Text type="secondary">{t('crawlPage.statFinished')}</Text>
                            <div style={{ fontSize: 24, fontWeight: 600, color: '#52c41a' }}>
                                {stats.byStatus?.finished || 0}
                            </div>
                        </Card>
                    </Col>
                    <Col xs={12} md={4}>
                        <Card>
                            <Text type="secondary">{t('crawlPage.statFailed')}</Text>
                            <div style={{ fontSize: 24, fontWeight: 600, color: '#f5222d' }}>
                                {stats.byStatus?.failed || 0}
                            </div>
                        </Card>
                    </Col>
                </>
            )}
        </Row>

        <Row gutter={[16, 16]}>
            <Col xs={24} md={8}>
                <Card title={<><PlusOutlined /> {t('crawlPage.newCrawl')}</>}>
                    <Alert
                        message={t('crawlPage.indexingTitle')}
                        description={t('crawlPage.indexingDesc')}
                        type="info"
                        showIcon
                        style={{ marginBottom: 16 }}
                    />
                    <Form
                        form={form}
                        layout="vertical"
                        onFinish={onCreate}
                        initialValues={{
                            depth: 1,
                            maxPages: 100,
                            maxPagesPerHost: 50,
                            maxFileSizeMb: 32
                        }}
                    >
                        <Form.Item
                            name="name"
                            label={t('crawlPage.crawlName')}
                        >
                            <Input placeholder={t('crawlPage.crawlNamePlaceholder')} />
                        </Form.Item>
                        <Form.Item
                            name="url"
                            label={t('crawlPage.startUrl')}
                            rules={[{ required: true, type: 'url', message: t('crawlPage.startUrlRequired') }]}
                        >
                            <Input
                                prefix={<GlobalOutlined />}
                                placeholder={t('crawlPage.startUrlPlaceholder')}
                            />
                        </Form.Item>
                        <Form.Item
                            name="depth"
                            label={t('crawlPage.crawlDepth')}
                        >
                            <InputNumber min={0} max={10} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item
                            name="maxPages"
                            label={t('crawlPage.maxPages')}
                        >
                            <InputNumber min={1} max={100000} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item
                            name="maxPagesPerHost"
                            label={t('crawlPage.maxPagesPerHost')}
                        >
                            <InputNumber min={1} max={10000} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item
                            name="maxFileSizeMb"
                            label={t('crawlPage.maxFileSize')}
                        >
                            <InputNumber min={1} max={512} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item>
                            <Button
                                type="primary"
                                htmlType="submit"
                                icon={<ThunderboltOutlined />}
                                loading={creating}
                                block
                            >
                                {t('crawlPage.startCrawl')}
                            </Button>
                        </Form.Item>
                    </Form>
                </Card>
            </Col>
            <Col xs={24} md={16}>
                <Card title={t('crawlPage.crawlJobs')}>
                    <Table
                        dataSource={crawls}
                        columns={columns}
                        rowKey="id"
                        loading={loading}
                        size="small"
                        scroll={{ x: 1500 }}
                        pagination={{ pageSize: 10 }}
                    />
                </Card>
            </Col>
        </Row>

        <Modal
            title={detail ? `${t('crawlPage.detailsTitle')} #${detail.id} - ${detail.name}` : t('crawlPage.detailsTitle')}
            open={!!detail}
            onCancel={() => setDetail(null)}
            footer={[
                // Show the recovery buttons in the footer so the
                // user can act on the page without scrolling.
                (detail && detail.recentFailures && detail.recentFailures.length > 0) ? (
                    <Button
                        key="retry"
                        type="primary"
                        icon={<ReloadOutlined />}
                        loading={detailLoading}
                        onClick={() => onRetryFailed(detail.id)}
                    >
                        {t('crawlPage.retryFailed')}
                    </Button>
                ) : null,
                (detail && detail.stalled) ? (
                    <Button
                        key="resume"
                        type="default"
                        icon={<PlayCircleOutlined />}
                        loading={detailLoading}
                        onClick={() => onResumeStuck(detail.id)}
                    >
                        {t('crawlPage.resumeStuck')}
                    </Button>
                ) : null,
                <Button key="close" onClick={() => setDetail(null)}>
                    {t('crawlPage.close')}
                </Button>
            ]}
            width={800}
        >
            {detail && (
                <div>
                    {/* Stalled banner. Render only when the API
                        flagged the crawl as stalled — either the
                        watchdog wrote status='stalled' OR the
                        heartbeat is older than 90s while still
                        claimed running. */}
                    {detail.stalled ? (
                        <Alert
                            type="error"
                            showIcon
                            style={{ marginBottom: 16 }}
                            message={t('crawlPage.crawlStalledWarn', {
                                seconds: formatIdleSeconds(t, detail.stalledSeconds || 0)
                            })}
                        />
                    ) : null}
                    <Row gutter={[16, 16]}>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailUrl')}</Text>
                            <a href={detail.baseUrl} target="_blank" rel="noreferrer">
                                {detail.baseUrl}
                            </a>
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailStatus')}</Text>
                            <Tag color={STATUS_COLORS[detail.status] || 'default'}>
                                {statusLabel(t, detail.status)}
                            </Tag>
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailDepth')}</Text> {detail.depth}
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailInitiator')}</Text> {detail.initiator || '-'}
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailStarted')}</Text> {detail.startedAt ? dayjs(detail.startedAt).format('YYYY-MM-DD HH:mm:ss') : '-'}
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailFinished')}</Text> {detail.finishedAt ? dayjs(detail.finishedAt).format('YYYY-MM-DD HH:mm:ss') : '-'}
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailPagesProcessed')}</Text> {detail.pagesCrawled || 0} / {detail.maxPages || 0}
                        </Col>
                        <Col span={12}>
                            <Text type="secondary">{t('crawlPage.detailErrors')}</Text> {detail.pagesFailed || 0}
                        </Col>
                        {/* Watchdog / retry fields. Hide each line
                            if the field is absent so old API
                            responses don't render `null`. */}
                        {detail.maxAttempts ? (
                            <Col span={12}>
                                <Text type="secondary">{t('crawlPage.detailMaxAttempts')}</Text> {detail.maxAttempts}
                            </Col>
                        ) : null}
                        {detail.lastActivityAt ? (
                            <Col span={12}>
                                <Text type="secondary">{t('crawlPage.detailLastActivity')}</Text>
                                <Tooltip
                                    title={
                                        Number.isFinite(detail.stalledSeconds)
                                            ? t('crawlPage.activityAgo', {
                                                value: formatIdleSeconds(t, detail.stalledSeconds)
                                            })
                                            : null
                                    }
                                >
                                    {dayjs(detail.lastActivityAt).format('YYYY-MM-DD HH:mm:ss')}
                                </Tooltip>
                            </Col>
                        ) : null}
                        {detail.currentUrl ? (
                            <Col span={24}>
                                <Text type="secondary">{t('crawlPage.detailCurrentUrl')}</Text>
                                <Text code style={{ wordBreak: 'break-all' }}>{detail.currentUrl}</Text>
                            </Col>
                        ) : null}
                    </Row>
                    {/* Queue summary chips (pending / fetching /
                        done / failed / skipped). Read straight
                        from the API's queueCounts array. */}
                    {detail.queueCounts && detail.queueCounts.length ? (
                        <div style={{ marginTop: 16 }}>
                            <Text type="secondary">{t('crawlPage.detailQueueSummary')}</Text>
                            <div style={{ marginTop: 4 }}>
                                <Space wrap>
                                    {detail.queueCounts.map((q) => (
                                        <Tag key={q.status} color={
                                            q.status === 'failed' ? 'red'
                                                : q.status === 'done' ? 'green'
                                                    : q.status === 'fetching' ? 'blue'
                                                        : q.status === 'pending' ? 'gold'
                                                            : 'default'
                                        }>
                                            {q.status}: {q.c}
                                        </Tag>
                                    ))}
                                </Space>
                            </div>
                        </div>
                    ) : null}
                    {/* Recent failures table. Reuses the same
                        retry action so users can act on a
                        specific row in addition to the global
                        "Retry all failed" footer button. */}
                    {detail.recentFailures && detail.recentFailures.length > 0 && (
                        <div style={{ marginTop: 16 }}>
                            <Text type="secondary">{t('crawlPage.recentFailures')}</Text>
                            <Table
                                size="small"
                                style={{ marginTop: 4 }}
                                dataSource={detail.recentFailures}
                                rowKey="id"
                                pagination={false}
                                columns={[
                                    {
                                        title: 'URL',
                                        dataIndex: 'url',
                                        key: 'url',
                                        ellipsis: true,
                                        render: (u) => (
                                            <Tooltip title={u}>
                                                <Text code style={{ fontSize: 12 }}>{u}</Text>
                                            </Tooltip>
                                        )
                                    },
                                    {
                                        title: t('crawlPage.lastErrorLabel'),
                                        dataIndex: 'lastError',
                                        key: 'lastError',
                                        ellipsis: true,
                                        render: (e) => (
                                            <Tooltip title={e}>
                                                <Text type="danger" style={{ fontSize: 12 }}>{e || '-'}</Text>
                                            </Tooltip>
                                        )
                                    },
                                    {
                                        title: '×',
                                        dataIndex: 'attempts',
                                        key: 'attempts',
                                        width: 50,
                                        render: (a) => <Tag>{a}</Tag>
                                    },
                                    {
                                        title: t('crawlPage.created'),
                                        dataIndex: 'updatedAt',
                                        key: 'updatedAt',
                                        width: 140,
                                        render: (ts) => ts ? dayjs(ts).format('MM-DD HH:mm:ss') : '-'
                                    }
                                ]}
                            />
                        </div>
                    )}
                    {detail.filter && (
                        <div style={{ marginTop: 16 }}>
                            <Text type="secondary">{t('crawlPage.filter')}</Text>
                            <Paragraph>
                                <pre style={{ background: '#f5f5f5', padding: 8, borderRadius: 4 }}>
                                    {JSON.stringify(detail.filter, null, 2)}
                                </pre>
                            </Paragraph>
                        </div>
                    )}
                </div>
            )}
        </Modal>

        {/* ============================================================
            Frontier — global URL scheduling queue
            ============================================================ */}
        <Card
            size="small"
            style={{ marginTop: 24 }}
            title={
                <Space>
                    <GlobalOutlined />
                    <Text strong>{t('crawlPage.frontierTitle')}</Text>
                    {frontierStats && (
                        <>
                            <Tag color="blue">{t('crawlPage.frontierPending')}: {frontierStats.pending || 0}</Tag>
                            <Tag color="processing">{t('crawlPage.frontierFetching')}: {frontierStats.fetching || 0}</Tag>
                            <Tag color="green">{t('crawlPage.frontierDone')}: {frontierStats.done || 0}</Tag>
                            <Tag color="red">{t('crawlPage.frontierFailed')}: {frontierStats.failed || 0}</Tag>
                        </>
                    )}
                </Space>
            }
            extra={
                <Space>
                    <Input
                        size="small"
                        style={{ width: 320 }}
                        placeholder={t('crawlPage.frontierEnqueuePlaceholder')}
                        value={enqueueUrl}
                        onChange={(e) => setEnqueueUrl(e.target.value)}
                        onPressEnter={onEnqueue}
                    />
                    <Button
                        size="small"
                        type="primary"
                        icon={<PlusOutlined />}
                        loading={enqueueBusy}
                        onClick={onEnqueue}
                    >
                        {t('crawlPage.frontierEnqueue')}
                    </Button>
                    <Tooltip title={t('common.refresh')}>
                        <Button
                            size="small"
                            type="text"
                            icon={<ReloadOutlined />}
                            onClick={() => { loadFrontierStats(); loadFrontierQueue(); }}
                        />
                    </Tooltip>
                </Space>
            }
        >
            <Tabs
                size="small"
                activeKey={frontierQueueState}
                onChange={(k) => { setFrontierQueueState(k); setFrontierQueueOffset(0); }}
            >
                <Tabs.TabPane tab={t('crawlPage.frontierStatePending')} key="pending" />
                <Tabs.TabPane tab={t('crawlPage.frontierStateFetching')} key="fetching" />
                <Tabs.TabPane tab={t('crawlPage.frontierStateDone')} key="done" />
                <Tabs.TabPane tab={t('crawlPage.frontierStateFailed')} key="failed" />
            </Tabs>
            <Table
                size="small"
                loading={frontierLoading}
                dataSource={frontierQueue.rows || []}
                rowKey="url_hash"
                pagination={{
                    current: Math.floor(frontierQueueOffset / 50) + 1,
                    pageSize: 50,
                    total: frontierQueue.total || 0,
                    onChange: (page) => setFrontierQueueOffset((page - 1) * 50),
                    showSizeChanger: false,
                    showTotal: (total) => `${total} ${t('crawlPage.frontierUrls')}`
                }}
                columns={[
                    {
                        title: t('crawlPage.frontierColUrl'),
                        dataIndex: 'url',
                        key: 'url',
                        render: (url) => (
                            <a href={url} target="_blank" rel="noreferrer">
                                <Text code style={{ wordBreak: 'break-all', fontSize: 12 }}>{url}</Text>
                            </a>
                        )
                    },
                    {
                        title: t('crawlPage.frontierColHost'),
                        dataIndex: 'host',
                        key: 'host',
                        width: 160,
                        render: (host) => <Tag>{host}</Tag>
                    },
                    {
                        title: t('crawlPage.frontierColPriority'),
                        dataIndex: 'priority',
                        key: 'priority',
                        width: 80,
                        sorter: (a, b) => a.priority - b.priority
                    },
                    {
                        title: t('crawlPage.frontierColVia'),
                        dataIndex: 'discovered_via',
                        key: 'discovered_via',
                        width: 100,
                        render: (via) => via ? <Tag color="cyan">{via}</Tag> : '-'
                    },
                    {
                        title: t('crawlPage.frontierColDepth'),
                        dataIndex: 'depth',
                        key: 'depth',
                        width: 70
                    },
                    {
                        title: t('crawlPage.frontierColFetched'),
                        dataIndex: 'last_fetched_at',
                        key: 'last_fetched_at',
                        width: 110,
                        render: (ts) => ts ? dayjs(ts).format('MM-DD HH:mm') : '-'
                    },
                    {
                        title: t('crawlPage.frontierColActions'),
                        key: 'actions',
                        width: 120,
                        render: (_, row) => (
                            <Space>
                                <Tooltip title={t('crawlPage.frontierRecrawl')}>
                                    <Button
                                        size="small"
                                        icon={<ReloadOutlined />}
                                        onClick={() => onFrontierRecrawl(row.url_hash)}
                                    />
                                </Tooltip>
                                <Popconfirm
                                    title={t('crawlPage.frontierRemoveConfirm')}
                                    onConfirm={() => onFrontierRemove(row.url_hash)}
                                >
                                    <Button size="small" danger icon={<DeleteOutlined />} />
                                </Popconfirm>
                            </Space>
                        )
                    }
                ]}
            />
        </Card>
        </div>
    );
}
