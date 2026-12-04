// src/pages/crawl/ExplorePanel.jsx
// 自动探索分区：探索开关、站点调度、已发现清单与三个扫描工具弹窗。
import { Alert, Button, Card, Col, Descriptions, Divider, Dropdown, Form, Input, List, Modal, Progress, Row, Space, Switch, Table, Tabs, Tag, Tooltip, message } from 'antd';
import { ApiOutlined, BulbOutlined, CompassOutlined, GlobalOutlined, PauseCircleOutlined, PlayCircleOutlined, ScanOutlined, SyncOutlined, ThunderboltOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { DiscoveredList, Text, scanToolItems } from './shared.jsx';
import { useCrawlConsoleState } from './consoleContext.js';

export default function ExplorePanel() {
    const {
        autodisc, autodiscLoading, autodiscRunning, bulkBusy, columns, crawlingHosts, dirBustBusy,
        dirBustModal, dirBustResult, discoveredByType, discoveredCounts, discoveredList,
        discoveredTab, harvestBusy, harvestModal, harvestResult, loadAutodiscovery, loading,
        onAutodiscPause, onAutodiscResume, onAutodiscRun, onAutodiscSaveSitemapRoots, onAutodiscToggle,
        onCrawlSiteNow, onQueueSelected,
        onResetSite, onScanTool, queueingCrawl, selectedUrls, setDirBustModal, setDiscoveredTab,
        setHarvestModal, setSelectedUrls, setSiteSelection, setSitesOffset, setSitesSort,
        setVhostModal, siteSelection, sites, sitesLoading, sitesOffset, submitDirBust, submitHarvest,
        submitVhostFuzz, t, toggleAllVisible, toggleSelected, vhostBusy, vhostModal, vhostResult,
    } = useCrawlConsoleState();

    return (
        <div>
        {autodisc && (
            <Card
                size="small"
                style={{ marginBottom: 16 }}
                title={
                    <Space>
                        <CompassOutlined />
                        <Text strong>{t('crawlPage.autodiscTitle')}</Text>
                        {/* Three states, not two: "running" (scheduler armed
                            and not paused), "paused" (operator halted it),
                            "stopped" (timer torn down). The old binary view
                            conflated paused with stopped and gave the
                            operator no way to tell whether clicking resume
                            would do anything. */}
                        <Tag color={autodisc.paused ? 'warning' : autodisc.running ? 'processing' : 'default'}>
                            {autodisc.paused
                                ? t('crawlPage.autodiscPaused')
                                : autodisc.running
                                    ? t('crawlPage.autodiscRunning')
                                    : t('crawlPage.autodiscStopped')}
                        </Tag>
                        <Tag>{t('crawlPage.autodiscLastTick')}: {autodisc.lastTick ? dayjs(autodisc.lastTick).format('HH:mm:ss') : '-'}</Tag>
                    </Space>
                }
                extra={
                    <Space>
                        <Tooltip title={t('common.refresh')}>
                            <Button
                                size="small"
                                type="text"
                                icon={<SyncOutlined />}
                                onClick={loadAutodiscovery}
                                loading={autodiscLoading}
                            />
                        </Tooltip>
                        {/* Pause/resume the background scheduler. Sits left
                            of "Run now" because it gates whether the hourly
                            auto-fire happens at all; "Run now" is a one-shot
                            that bypasses the pause. */}
                        {autodisc.paused ? (
                            <Button
                                size="small"
                                icon={<PlayCircleOutlined />}
                                onClick={onAutodiscResume}
                            >
                                {t('crawlPage.autodiscResume')}
                            </Button>
                        ) : (
                            <Button
                                size="small"
                                icon={<PauseCircleOutlined />}
                                onClick={onAutodiscPause}
                                disabled={!autodisc.running}
                            >
                                {t('crawlPage.autodiscPause')}
                            </Button>
                        )}
                        <Button
                            size="small"
                            type="primary"
                            icon={<ApiOutlined />}
                            onClick={onAutodiscRun}
                            loading={autodiscRunning}
                        >
                            {t('crawlPage.autodiscRunNow')}
                        </Button>
                    </Space>
                }
            >
                <Row gutter={[16, 16]}>
                    <Col xs={24} md={10}>
                        <Descriptions size="small" column={1} bordered>
                            <Descriptions.Item label={t('crawlPage.autodiscSitemapUrls')}>
                                <Tag color="blue">{autodisc.sitemapUrls || 0}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscLanHosts')}>
                                <Tag color={(autodisc.config?.enableLan && autodisc.lanHosts) ? 'blue' : 'default'}>
                                    {autodisc.lanHosts || 0}
                                </Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscRecrawled')}>
                                <Tag color="blue">{autodisc.recrawledUrls || 0}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscErrors')}>
                                <Tag color={autodisc.errors ? 'red' : 'default'}>{autodisc.errors || 0}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscMdnsServices')}>
                                <Tooltip title={autodisc.mdns?.tool
                                    ? `dns-sd / avahi-browse — ${autodisc.mdns.supported ? t('crawlPage.autodiscSitesStateOk') : t('crawlPage.autodiscSitesStateThrottled')}`
                                    : t('crawlPage.autodiscMdnsUnsupported')}>
                                    <Tag color={(autodisc.mdns?.servicesFound || autodisc.mdnsServices) ? 'blue' : 'default'}>
                                        {autodisc.mdns?.servicesFound ?? autodisc.mdnsServices ?? 0}
                                    </Tag>
                                </Tooltip>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscSitesTotal')}>
                                <Tag color="blue">{sites.stats?.total ?? 0}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscSitesActive')}>
                                <Tag color="blue">{sites.stats?.active ?? 0}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscSitesNew')}>
                                <Tag>{sites.stats?.isNew ?? 0}</Tag>
                            </Descriptions.Item>
                            <Descriptions.Item label={t('crawlPage.autodiscSitesStarved')}>
                                <Tag color={(sites.stats?.starved ?? 0) > 0 ? 'orange' : 'default'}>
                                    {sites.stats?.starved ?? 0}
                                </Tag>
                            </Descriptions.Item>
                            {/* The one number that used to read as a
                                bug. Spent quota is the scheduler working,
                                so it gets orange ("yielding") rather than
                                red ("broken") and the Alert below spells
                                the difference out. */}
                            <Descriptions.Item label={t('crawlPage.autodiscSitesThrottled')}>
                                <Tooltip title={t('crawlPage.autodiscSitesHint')}>
                                    <Tag color={(sites.stats?.throttled ?? 0) > 0 ? 'orange' : 'default'}>
                                        {sites.stats?.throttled ?? 0}
                                    </Tag>
                                </Tooltip>
                            </Descriptions.Item>
                        </Descriptions>
                    </Col>
                    <Col xs={24} md={14}>
                        <Space direction="vertical" size={8} style={{ width: '100%' }}>
                            <Space>
                                <Tooltip title={t('crawlPage.autodiscLanEnableTip')}>
                                    <Space>
                                        <Switch
                                            checked={!!autodisc.config?.enableLan}
                                            onChange={(v) => onAutodiscToggle('lanProbe', v)}
                                        />
                                        <Text>{t('crawlPage.autodiscLanEnable')}</Text>
                                    </Space>
                                </Tooltip>
                            </Space>
                            <Space>
                                <Switch
                                    checked={autodisc.config?.enableRecrawl !== false}
                                    onChange={(v) => onAutodiscToggle('recrawl', v)}
                                />
                                <Text>{t('crawlPage.autodiscRecrawlEnable')}</Text>
                            </Space>
                            <Form
                                layout="inline"
                                onFinish={onAutodiscSaveSitemapRoots}
                                initialValues={{ sitemapRoots: (autodisc.config?.sitemapRoots || []).join(', ') }}
                                key={autodisc.lastTick}
                            >
                                <Form.Item name="sitemapRoots" style={{ flex: 1 }}>
                                    <Input
                                        placeholder={t('crawlPage.autodiscSitemapRootsPlaceholder')}
                                        style={{ width: '100%' }}
                                    />
                                </Form.Item>
                                <Form.Item>
                                    <Button htmlType="submit">{t('crawlPage.autodiscSaveRoots')}</Button>
                                </Form.Item>
                            </Form>
                            <Alert
                                type="info"
                                showIcon
                                message={t('crawlPage.autodiscHint')}
                            />
                        </Space>
                    </Col>
                </Row>

                {/* ---- Site scheduling table ----
                    The site is the scheduling unit, so this is the
                    table that explains crawl behaviour. Without it, a
                    site that has spent its quota looks identical to a
                    site that has stopped responding — and the user
                    concludes the crawler is stuck. The Alert above it
                    is load-bearing copy, not decoration. */}
                <Divider style={{ margin: '12px 0 8px' }}>
                    <Space>
                        <GlobalOutlined />
                        <Text strong>{t('crawlPage.autodiscSitesTitle')}</Text>
                        {sites.round > 0 && <Tag>round {sites.round}</Tag>}
                    </Space>
                </Divider>
                <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message={t('crawlPage.autodiscSitesHint')}
                />
                {/* ---- Bulk bar ----
                    The row buttons each issue one request per site, and
                    a gesture like "these twenty are all stale, go"
                    spans pages. The bar therefore sends the whole
                    selection as one request and reports the aggregate
                    back, so a partial failure names how many landed
                    instead of failing the batch silently. */}
                {siteSelection.length > 0 && (
                    <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                        marginBottom: 8,
                        padding: '6px 10px',
                        background: '#e6f4ff',
                        border: '1px solid #91caff',
                        borderRadius: 6
                    }}>
                        <Text strong>{t('crawlPage.autodiscSitesSelected', { n: siteSelection.length })}</Text>
                        <Button
                            size="small"
                            type="primary"
                            icon={<PlayCircleOutlined />}
                            loading={bulkBusy === 'crawl'}
                            onClick={() => onCrawlSiteNow(siteSelection)}
                        >
                            {t('crawlPage.autodiscSitesCrawlNow')}
                        </Button>
                        <Button
                            size="small"
                            icon={<SyncOutlined />}
                            loading={bulkBusy === 'reset'}
                            onClick={() => onResetSite(siteSelection)}
                        >
                            {t('crawlPage.autodiscSitesReset')}
                        </Button>
                        <Button
                            size="small"
                            type="link"
                            onClick={() => setSiteSelection([])}
                        >
                            {t('crawlPage.autodiscSitesClearSelection')}
                        </Button>
                    </div>
                )}
                <Table
                    size="small"
                    rowKey="host"
                    loading={sitesLoading}
                    dataSource={sites.sites || []}
                    scroll={{ x: 800 }}
                    // Host strings, not row objects, so ticking twenty
                    // rows, sorting, and paging back leaves the same
                    // twenty ticked.
                    rowSelection={{
                        selectedRowKeys: siteSelection,
                        onChange: setSiteSelection,
                        preserveSelectedRowKeys: true
                    }}
                    onChange={(pagination, _filters, sorter) => {
                        if (sorter?.order) {
                            setSitesSort({
                                ascend: 'host',
                                descend: 'fetched'
                            }[sorter.order] || 'recent');
                        }
                        setSitesOffset(((pagination.current || 1) - 1) * 50);
                    }}
                    pagination={{
                        current: Math.floor(sitesOffset / 50) + 1,
                        pageSize: 50,
                        showSizeChanger: false,
                        showTotal: (total) => `${total} ${t('crawlPage.autodiscSitesTitle')}`
                    }}
                    columns={[
                        {
                            title: t('crawlPage.autodiscSitesColHost'),
                            dataIndex: 'host',
                            key: 'host',
                            sorter: true,
                            render: (host, row) => (
                                <Space direction="vertical" size={0}>
                                    <Text code>{host}</Text>
                                    {row.scheme && (
                                        <Text type="secondary" style={{ fontSize: 12 }}>
                                            {row.scheme}://{host}{row.port && row.port !== 80 && row.port !== 443 ? `:${row.port}` : ''}
                                        </Text>
                                    )}
                                </Space>
                            )
                        },
                        {
                            title: t('crawlPage.autodiscSitesColSource'),
                            dataIndex: 'source',
                            key: 'source',
                            width: 120,
                            render: (s) => (s ? <Tag>{s}</Tag> : <Text type="secondary">-</Text>)
                        },
                        {
                            title: t('crawlPage.autodiscSitesColBudget'),
                            key: 'budget',
                            width: 200,
                            render: (_, row) => {
                                const budget = Number(row.page_budget) || 0;
                                const used = Number(row.pages_fetched) || 0;
                                const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0;
                                return (
                                    <Progress
                                        percent={pct}
                                        size="small"
                                        status={pct >= 100 ? 'exception' : 'normal'}
                                        format={() => `${used}/${budget}`}
                                    />
                                );
                            }
                        },
                        {
                            title: t('crawlPage.autodiscSitesColState'),
                            key: 'state',
                            width: 170,
                            render: (_, row) => {
                                const budget = Number(row.page_budget) || 0;
                                const used = Number(row.pages_fetched) || 0;
                                const throttled = budget > 0 && used >= budget;
                                const starved = (Number(row.starved_count) || 0) > 0;
                                if (throttled) {
                                    return <Tag color="orange">{t('crawlPage.autodiscSitesStateThrottled')}</Tag>;
                                }
                                if (starved) {
                                    return <Tag color="gold">{t('crawlPage.autodiscSitesStateStarved')}</Tag>;
                                }
                                return <Tag color="green">{t('crawlPage.autodiscSitesStateOk')}</Tag>;
                            }
                        },
                        {
                            title: t('crawlPage.autodiscSitesColLastCrawl'),
                            dataIndex: 'last_crawl_at',
                            key: 'last_crawl_at',
                            width: 160,
                            sorter: true,
                            render: (ts) => (ts ? dayjs(ts).format('YYYY-MM-DD HH:mm') : <Text type="secondary">-</Text>)
                        },
                        {
                            title: t('crawlPage.autodiscSitesColAction'),
                            key: 'action',
                            width: 92,
                            render: (_, row) => (
                                /* Two distinct verbs, so two buttons.
                                   "Crawl now" starts the work; "reset
                                   budget" only hands the page budget
                                   back and waits for the next round.
                                   Folding them into one menu would
                                   hide the only control that acts
                                   immediately. */
                                <Space size={2}>
                                    <Tooltip title={t('crawlPage.autodiscSitesCrawlNowHint')}>
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<PlayCircleOutlined />}
                                            loading={!!crawlingHosts[row.host]}
                                            onClick={() => onCrawlSiteNow(row.host)}
                                        />
                                    </Tooltip>
                                    <Tooltip title={t('crawlPage.autodiscSitesResetHint')}>
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<SyncOutlined />}
                                            onClick={() => onResetSite(row.host)}
                                        />
                                    </Tooltip>
                                </Space>
                            )
                        }
                    ]}
                />

            </Card>
        )}

        {/* ---- Discovered URLs panel (advanced LAN crawler) ----
            Hosts / VHosts / Hidden / Links tabs, fed by
            GET /api/autodiscovery/discovered. Every entry has a
            checkbox so the user can multi-select before firing the
            "Queue selected" button. Re-run vhost fuzz / dir bust /
            link harvest buttons open modals that POST to the
            dedicated endpoints and append the results to the same
            list. */}
        <Card
            size="small"
            style={{ marginBottom: 16 }}
            title={
                <Space>
                    <BulbOutlined />
                    <Text strong>{t('crawlPage.autodiscTitleLabel')}</Text>
                    <Tag color="blue">{discoveredList.length}</Tag>
                </Space>
            }
            extra={
                <Space wrap>
                    {/* Three sibling probe passes, now one menu. Invoked
                        with no target, exactly as the three separate
                        buttons used to be: each modal opens blank (or
                        on openVhostFuzz's own localhost placeholder) for
                        the user to aim. */}
                    <Dropdown
                        menu={{
                            items: scanToolItems(t),
                            onClick: ({ key }) => onScanTool(key)
                        }}
                    >
                        <Button size="small" icon={<ScanOutlined />}>
                            {t('crawlPage.autodiscScanTools')}
                        </Button>
                    </Dropdown>
                </Space>
            }
        >
            <Tabs
                activeKey={discoveredTab}
                onChange={setDiscoveredTab}
                size="small"
                tabBarExtraContent={
                    <Space>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('crawlPage.autodiscSelectAll')}: {selectedUrls.size}
                        </Text>
                        <Button
                            type="primary"
                            size="small"
                            icon={<ThunderboltOutlined />}
                            disabled={selectedUrls.size === 0}
                            loading={queueingCrawl}
                            onClick={onQueueSelected}
                        >
                            {t('crawlPage.autodiscQueueSelected')}
                        </Button>
                    </Space>
                }
            >
                {/* ---- Hosts ---- */}
                <Tabs.TabPane
                    tab={`${t('crawlPage.autodiscHostsTab')} (${discoveredCounts.hosts})`}
                    key="hosts"
                >
                    <DiscoveredList
                        entries={discoveredByType('root')}
                        selectedUrls={selectedUrls}
                        onToggle={toggleSelected}
                        onToggleAll={toggleAllVisible}
                        onQueue={onQueueSelected}
                        queueing={queueingCrawl}
                        onScanTool={onScanTool}
                    />
                </Tabs.TabPane>

                {/* ---- Virtual Hosts ---- */}
                <Tabs.TabPane
                    tab={`${t('crawlPage.autodiscVhostsTab')} (${discoveredCounts.vhosts})`}
                    key="vhosts"
                >
                    <DiscoveredList
                        entries={discoveredByType('vhost')}
                        selectedUrls={selectedUrls}
                        onToggle={toggleSelected}
                        onToggleAll={toggleAllVisible}
                        onQueue={onQueueSelected}
                        queueing={queueingCrawl}
                        extraColumns={(entry) => entry.source ? (
                            <Tag color="purple">{entry.source}</Tag>
                        ) : null}
                    />
                </Tabs.TabPane>

                {/* ---- Hidden Paths ---- */}
                <Tabs.TabPane
                    tab={`${t('crawlPage.autodiscHiddenTab')} (${discoveredCounts.hidden})`}
                    key="hidden"
                >
                    <DiscoveredList
                        entries={discoveredList.filter(d => d.type === 'hidden' || d.type === 'hidden-sensitive')}
                        selectedUrls={selectedUrls}
                        onToggle={toggleSelected}
                        onToggleAll={toggleAllVisible}
                        onQueue={onQueueSelected}
                        queueing={queueingCrawl}
                        extraColumns={(entry) => entry.type === 'hidden-sensitive' ? (
                            <Tag color="red">sensitive</Tag>
                        ) : null}
                    />
                </Tabs.TabPane>

                {/* ---- Links ---- */}
                <Tabs.TabPane
                    tab={`${t('crawlPage.autodiscLinksTab')} (${discoveredCounts.links})`}
                    key="links"
                >
                    <DiscoveredList
                        entries={discoveredByType('link')}
                        selectedUrls={selectedUrls}
                        onToggle={toggleSelected}
                        onToggleAll={toggleAllVisible}
                        onQueue={onQueueSelected}
                        queueing={queueingCrawl}
                        extraColumns={(entry) => entry.source ? (
                            <Tag color="cyan">{entry.source}</Tag>
                        ) : null}
                    />
                </Tabs.TabPane>
            </Tabs>
        </Card>

        {/* ---- VHost fuzz modal ---- */}
        <Modal
            title={t('crawlPage.autodiscFuzzVhost')}
            open={vhostModal.open}
            onCancel={() => setVhostModal(m => ({ ...m, open: false }))}
            onOk={submitVhostFuzz}
            confirmLoading={vhostBusy}
            okText={t('crawlPage.autodiscFuzzVhost')}
            cancelText={t('common.cancel')}
        >
            <Space direction="vertical" style={{ width: '100%' }}>
                <Text type="secondary">{t('crawlPage.autodiscFuzzHint')}</Text>
                <Input
                    addonBefore="Host"
                    value={vhostModal.host}
                    onChange={(e) => setVhostModal(m => ({ ...m, host: e.target.value }))}
                    placeholder="192.168.1.1"
                />
                <Input
                    addonBefore="Port"
                    type="number"
                    value={vhostModal.port}
                    onChange={(e) => setVhostModal(m => ({ ...m, port: e.target.value }))}
                />
                <Input
                    addonBefore="Scheme"
                    value={vhostModal.scheme}
                    onChange={(e) => setVhostModal(m => ({ ...m, scheme: e.target.value }))}
                    placeholder="http / https"
                />
                <Input
                    addonBefore="Extra hosts"
                    value={vhostModal.extra}
                    onChange={(e) => setVhostModal(m => ({ ...m, extra: e.target.value }))}
                    placeholder="git.example.com, ci.example.com"
                />
                {vhostResult && (
                    <Alert
                        type="info"
                        showIcon
                        message={`${vhostResult.candidates?.length || 0} candidates`}
                        description={
                            <List
                                size="small"
                                dataSource={vhostResult.candidates || []}
                                renderItem={(c) => (
                                    <List.Item>
                                        <Space wrap>
                                            <Tag color={c.status >= 200 && c.status < 400 ? 'green' : 'orange'}>
                                                {c.status}
                                            </Tag>
                                            <Text code>{c.hostHeader}</Text>
                                            {c.title ? <Text type="secondary">{c.title}</Text> : null}
                                            <Text type="secondary" style={{ fontSize: 12 }}>
                                                {c.length}B
                                            </Text>
                                        </Space>
                                    </List.Item>
                                )}
                            />
                        }
                    />
                )}
            </Space>
        </Modal>

        {/* ---- Directory bust modal ---- */}
        <Modal
            title={t('crawlPage.autodiscBustDir')}
            open={dirBustModal.open}
            onCancel={() => setDirBustModal(m => ({ ...m, open: false }))}
            onOk={submitDirBust}
            confirmLoading={dirBustBusy}
            okText={t('crawlPage.autodiscBustDir')}
            cancelText={t('common.cancel')}
            width={640}
        >
            <Space direction="vertical" style={{ width: '100%' }}>
                <Text type="secondary">{t('crawlPage.autodiscBustHint')}</Text>
                <Input
                    addonBefore="Base URL"
                    value={dirBustModal.baseUrl}
                    onChange={(e) => setDirBustModal(m => ({ ...m, baseUrl: e.target.value }))}
                    placeholder="http://192.168.1.5:8080"
                />
                <Input.TextArea
                    rows={4}
                    value={dirBustModal.wordlist}
                    onChange={(e) => setDirBustModal(m => ({ ...m, wordlist: e.target.value }))}
                    placeholder="/admin&#10;/api&#10;/login (one per line, empty = built-in wordlist)"
                />
                {dirBustResult && (
                    <Alert
                        type="info"
                        showIcon
                        message={`${dirBustResult.found?.length || 0} hits in ${dirBustResult.durationMs}ms (wordlist size: ${dirBustResult.wordlistSize || 0})`}
                        description={
                            <List
                                size="small"
                                style={{ maxHeight: 240, overflow: 'auto' }}
                                dataSource={dirBustResult.found || []}
                                renderItem={(f) => (
                                    <List.Item>
                                        <Space wrap>
                                            <Tag color={f.status >= 200 && f.status < 400 ? 'green' : 'orange'}>
                                                {f.status}
                                            </Tag>
                                            <Text code>{f.path}</Text>
                                            {f.title ? <Text type="secondary">{f.title}</Text> : null}
                                            <Text type="secondary" style={{ fontSize: 12 }}>
                                                {f.latencyMs}ms
                                            </Text>
                                            <Button
                                                size="small"
                                                type="primary"
                                                icon={<ThunderboltOutlined />}
                                                onClick={() => {
                                                    setSelectedUrls(prev => {
                                                        const next = new Set(prev);
                                                        next.add(f.url);
                                                        return next;
                                                    });
                                                    onQueueSelected();
                                                }}
                                            />
                                        </Space>
                                    </List.Item>
                                )}
                            />
                        }
                    />
                )}
            </Space>
        </Modal>

        {/* ---- Link harvest modal ---- */}
        <Modal
            title={t('crawlPage.autodiscHarvestLinks')}
            open={harvestModal.open}
            onCancel={() => setHarvestModal(m => ({ ...m, open: false }))}
            onOk={submitHarvest}
            confirmLoading={harvestBusy}
            okText={t('crawlPage.autodiscHarvestLinks')}
            cancelText={t('common.cancel')}
            width={640}
        >
            <Space direction="vertical" style={{ width: '100%' }}>
                <Text type="secondary">{t('crawlPage.autodiscHarvestHint')}</Text>
                <Input
                    addonBefore="Base URL"
                    value={harvestModal.baseUrl}
                    onChange={(e) => setHarvestModal(m => ({ ...m, baseUrl: e.target.value }))}
                    placeholder="http://192.168.1.5:8080"
                />
                {harvestResult && (
                    <Alert
                        type="info"
                        showIcon
                        message={`${harvestResult.entries?.length || 0} entries (${harvestResult.durationMs}ms)`}
                        description={
                            <List
                                size="small"
                                style={{ maxHeight: 240, overflow: 'auto' }}
                                dataSource={harvestResult.entries || []}
                                renderItem={(e) => (
                                    <List.Item>
                                        <Space wrap>
                                            <Tag color="cyan">{e.source}</Tag>
                                            <a href={e.url} target="_blank" rel="noreferrer">
                                                <Text code style={{ wordBreak: 'break-all' }}>{e.url}</Text>
                                            </a>
                                        </Space>
                                    </List.Item>
                                )}
                            />
                        }
                    />
                )}
            </Space>
        </Modal>
        </div>
    );
}
