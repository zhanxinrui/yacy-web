// src/pages/crawl/SchedulePanel.jsx
// 定时调度分区：内容更新策略、调度列表与调度编辑器弹窗。
import { Alert, Button, Card, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Tooltip, message } from 'antd';
import { DeleteOutlined, EyeOutlined, PlusOutlined, ReloadOutlined, SettingOutlined, SyncOutlined, ThunderboltOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { Paragraph, Text } from './shared.jsx';
import { useCrawlConsoleState } from './consoleContext.js';

export default function SchedulePanel() {
    const {
        columns, crawls, cronCheck, loadSchedules, loading, onRefreshPreview, onRefreshRun,
        onRefreshScopeChange, onScheduleCronChange, onScheduleDelete, onSchedulePreview,
        onScheduleRunNow, onScheduleSave, onScheduleScopeChange, onScheduleToggle, openScheduleModal,
        refreshBusy, refreshCrawl, refreshHost, refreshHosts, refreshHostsLoading, refreshLimit,
        refreshMode, refreshPreview, refreshScope, scheduleBusy, scheduleForm, scheduleModal,
        scheduleModeLabel, schedulePreview, scheduleSaving, scheduleScopeLabel, schedules,
        schedulesLoading, setRefreshCrawl, setRefreshHost, setRefreshLimit, setRefreshMode,
        setRefreshPreview, setScheduleForm, setScheduleModal, t,
    } = useCrawlConsoleState();

    return (
        <div>
        {/* ============================================================
            Content refresh — re-queue URLs that were already indexed
            so the crawler downloads them again and picks up their
            newest content. The batch counterpart to the per-site
            "Crawl now" button: that one starts a single site from
            wherever it is, this one refreshes a whole slice in
            place and leaves the per-site budgets alone.
            ============================================================ */}
        <Card
            size="small"
            style={{ marginTop: 16 }}
            title={
                <Space>
                    <SyncOutlined />
                    <Text strong>{t('crawlPage.recrawlTitle')}</Text>
                </Space>
            }
        >
            <Paragraph type="secondary" style={{ marginBottom: 12, fontSize: 12 }}>
                {t('crawlPage.recrawlHint')}
            </Paragraph>
            <Space wrap size={8} style={{ marginBottom: refreshPreview ? 12 : 0 }}>
                <Space size={4}>
                    <Text type="secondary">{t('crawlPage.recrawlScope')}</Text>
                    <Select
                        size="small"
                        style={{ width: 170 }}
                        value={refreshScope}
                        onChange={onRefreshScopeChange}
                        options={[
                            { value: 'all-stale', label: t('crawlPage.recrawlScopeAll') },
                            { value: 'host', label: t('crawlPage.recrawlScopeHost') },
                            { value: 'crawl', label: t('crawlPage.recrawlScopeCrawl') }
                        ]}
                    />
                </Space>
                {refreshScope === 'host' && (
                    <Select
                        size="small"
                        showSearch
                        style={{ width: 280 }}
                        placeholder={t('crawlPage.recrawlSelectHost')}
                        value={refreshHost}
                        loading={refreshHostsLoading}
                        onChange={(v) => { setRefreshHost(v); setRefreshPreview(null); }}
                        options={refreshHosts.map((h) => ({
                            value: h.host,
                            label: h.host,
                            // How many of this host's URLs could
                            // actually be re-armed. Without it a host
                            // with 9k rows but nothing finished reads
                            // as promising, and the run does nothing.
                            title: `${h.host} — ${h.refreshable || 0}`
                        }))}
                        optionFilterProp="label"
                    />
                )}
                {refreshScope === 'crawl' && (
                    <Select
                        size="small"
                        showSearch
                        style={{ width: 280 }}
                        placeholder={t('crawlPage.recrawlSelectCrawl')}
                        value={refreshCrawl}
                        onChange={(v) => { setRefreshCrawl(v); setRefreshPreview(null); }}
                        options={(crawls || []).map((c) => ({
                            value: c.id,
                            label: c.name || c.baseUrl || `#${c.id}`
                        }))}
                        notFoundContent={t('crawlPage.recrawlNoCrawl')}
                        optionFilterProp="label"
                    />
                )}
                <Tooltip title={t('crawlPage.recrawlModeHelp')}>
                    <Space size={4}>
                        <Text type="secondary">{t('crawlPage.recrawlMode')}</Text>
                        <Select
                            size="small"
                            style={{ width: 150 }}
                            value={refreshMode}
                            onChange={(v) => { setRefreshMode(v); setRefreshPreview(null); }}
                            options={[
                                { value: 'stale', label: t('crawlPage.recrawlModeStale') },
                                { value: 'all', label: t('crawlPage.recrawlModeAll') }
                            ]}
                        />
                    </Space>
                </Tooltip>
                <Tooltip title={t('crawlPage.recrawlLimitHelp')}>
                    <Space size={4}>
                        <Text type="secondary">{t('crawlPage.recrawlLimit')}</Text>
                        <InputNumber
                            size="small"
                            style={{ width: 96 }}
                            min={0}
                            step={500}
                            value={refreshLimit}
                            onChange={(v) => { setRefreshLimit(Number(v) || 0); setRefreshPreview(null); }}
                        />
                    </Space>
                </Tooltip>
                <Button size="small" loading={refreshBusy} onClick={onRefreshPreview}>
                    {t('crawlPage.recrawlPreview')}
                </Button>
                <Button
                    size="small"
                    type="primary"
                    icon={<ThunderboltOutlined />}
                    loading={refreshBusy}
                    onClick={onRefreshRun}
                >
                    {t('crawlPage.recrawlRun')}
                </Button>
            </Space>
            {refreshPreview && (
                <Alert
                    type={refreshPreview.matched ? 'info' : 'warning'}
                    showIcon
                    message={
                        refreshPreview.matched
                            ? t('crawlPage.recrawlPreviewResult', { count: refreshPreview.matched })
                            : t('crawlPage.recrawlPreviewNone')
                    }
                    description={refreshPreview.matched > 0 && (
                        <Space direction="vertical" size={2}>
                            {refreshLimit > 0 && refreshPreview.matched > refreshLimit && (
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {t('crawlPage.recrawlPreviewCapped', { limit: refreshLimit })}
                                </Text>
                            )}
                            <Text type="secondary" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                                {t('crawlPage.recrawlHostsTitle')}:{' '}
                                {(refreshPreview.hosts || [])
                                    .map((h) => `${h.host} (${h.rows})`)
                                    .join('  ')}
                            </Text>
                        </Space>
                    )}
                />
            )}
        </Card>

        {/* ============================================================
            Refresh schedules — the refresh above, on a clock.
            Everything the one-shot does, saved under a cron
            expression and fired by the backend tick instead of by a
            button. The list is the answer to "is the job I set up
            still there, and when did it last do anything", which is
            the question a scheduled job raises on every visit.
            ============================================================ */}
        <Card
            size="small"
            style={{ marginTop: 16 }}
            title={
                <Space>
                    <SyncOutlined />
                    <Text strong>{t('crawlPage.recrawlSchedulesTitle')}</Text>
                    <Tag>{schedules.length}</Tag>
                </Space>
            }
            extra={
                <Space>
                    <Button
                        size="small"
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => openScheduleModal(null)}
                    >
                        {t('crawlPage.recrawlSchedulesNew')}
                    </Button>
                    <Tooltip title={t('common.refresh')}>
                        <Button
                            size="small"
                            type="text"
                            icon={<ReloadOutlined />}
                            onClick={loadSchedules}
                            loading={schedulesLoading}
                        />
                    </Tooltip>
                </Space>
            }
        >
            <Paragraph type="secondary" style={{ marginBottom: 12, fontSize: 12 }}>
                {t('crawlPage.recrawlSchedulesHint')}
            </Paragraph>
            {!schedules.length && !schedulesLoading ? (
                <Text type="secondary">{t('crawlPage.recrawlSchedulesEmpty')}</Text>
            ) : (
                <Table
                    size="small"
                    rowKey="id"
                    loading={schedulesLoading}
                    dataSource={schedules}
                    pagination={false}
                    columns={[
                        {
                            title: t('crawlPage.recrawlSchedulesColJob'),
                            key: 'job',
                            render: (_, s) => (
                                <Space direction="vertical" size={0}>
                                    <Space size={4}>
                                        <Text strong>{s.name}</Text>
                                        {!!s.enabled || <Tag color="default">{t('crawlPage.recrawlSchedulesPaused')}</Tag>}
                                    </Space>
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                        {s.description}
                                    </Text>
                                </Space>
                            )
                        },
                        {
                            title: t('crawlPage.recrawlSchedulesColCron'),
                            dataIndex: 'cron_expr',
                            key: 'cron_expr',
                            width: 150,
                            render: (expr) => <Text code>{expr}</Text>
                        },
                        {
                            title: t('crawlPage.recrawlScope'),
                            key: 'scope',
                            width: 220,
                            render: (_, s) => (
                                <Space direction="vertical" size={0}>
                                    <Text style={{ fontSize: 12 }}>
                                        {scheduleScopeLabel(s)}
                                    </Text>
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                        {scheduleModeLabel(s)} · {s.max_rows > 0
                                            ? t('crawlPage.recrawlSchedulesCap', { n: s.max_rows })
                                            : t('crawlPage.recrawlSchedulesUncapped')}
                                    </Text>
                                </Space>
                            )
                        },
                        {
                            title: t('crawlPage.recrawlSchedulesColNext'),
                            key: 'next',
                            width: 170,
                            render: (_, s) => (s.next_run_at
                                ? dayjs(s.next_run_at).format('YYYY-MM-DD HH:mm')
                                : <Text type="secondary">-</Text>)
                        },
                        {
                            title: t('crawlPage.recrawlSchedulesColLast'),
                            key: 'last',
                            width: 190,
                            render: (_, s) => (
                                s.last_run_at ? (
                                    <Tooltip title={s.last_run_error || t('crawlPage.recrawlSchedulesLastOk', { n: s.last_run_count || 0 })}>
                                        <Space direction="vertical" size={0}>
                                            <Text style={{ fontSize: 12 }}>
                                                {dayjs(s.last_run_at).format('YYYY-MM-DD HH:mm')}
                                            </Text>
                                            {s.last_run_error
                                                ? <Text type="danger" style={{ fontSize: 12 }}>{s.last_run_error}</Text>
                                                : <Text type="secondary" style={{ fontSize: 12 }}>
                                                    {t('crawlPage.recrawlSchedulesLastOk', { n: s.last_run_count || 0 })}
                                                </Text>}
                                        </Space>
                                    </Tooltip>
                                ) : (
                                    <Text type="secondary">{t('crawlPage.recrawlSchedulesNever')}</Text>
                                )
                            )
                        },
                        {
                            title: t('crawlPage.recrawlSchedulesColEnabled'),
                            key: 'enabled',
                            width: 70,
                            render: (_, s) => (
                                <Tooltip title={t('crawlPage.recrawlSchedulesEnabledHint')}>
                                    <Switch
                                        size="small"
                                        checked={!!s.enabled}
                                        loading={!!scheduleBusy[s.id]}
                                        onChange={(v) => onScheduleToggle(s, v)}
                                    />
                                </Tooltip>
                            )
                        },
                        {
                            title: t('crawlPage.autodiscSitesColAction'),
                            key: 'actions',
                            width: 150,
                            render: (_, s) => (
                                <Space size={2}>
                                    <Tooltip title={t('crawlPage.recrawlSchedulesPreviewHint')}>
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<EyeOutlined />}
                                            loading={!!scheduleBusy[s.id]}
                                            onClick={() => onSchedulePreview(s)}
                                        />
                                    </Tooltip>
                                    <Tooltip title={t('crawlPage.recrawlSchedulesRunHint')}>
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<ThunderboltOutlined />}
                                            loading={!!scheduleBusy[s.id]}
                                            onClick={() => onScheduleRunNow(s)}
                                        />
                                    </Tooltip>
                                    <Tooltip title={t('common.edit')}>
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<SettingOutlined />}
                                            onClick={() => openScheduleModal(s)}
                                        />
                                    </Tooltip>
                                    <Popconfirm
                                        title={t('crawlPage.recrawlSchedulesConfirmDelete', { name: s.name })}
                                        onConfirm={() => onScheduleDelete(s)}
                                        okText={t('common.delete')}
                                        cancelText={t('common.cancel')}
                                    >
                                        <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                                    </Popconfirm>
                                </Space>
                            )
                        }
                    ]}
                    expandable={{
                        // Only a job the user asked about can be
                        // expanded, so the table never opens a row
                        // whose dry run has not been made.
                        rowExpandable: (s) => !!schedulePreview[s.id],
                        expandedRowRender: (s) => {
                            const p = schedulePreview[s.id] || {};
                            return (
                                <Space direction="vertical" size={2}>
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                        {p.matched
                                            ? t('crawlPage.recrawlSchedulesPreviewResult', { count: p.matched })
                                            : t('crawlPage.recrawlSchedulesPreviewNone')}
                                    </Text>
                                    {p.matched > 0 && s.max_rows > 0 && (
                                        <Text type="secondary" style={{ fontSize: 12 }}>
                                            {t('crawlPage.recrawlSchedulesPreviewCapped', { limit: s.max_rows })}
                                        </Text>
                                    )}
                                    {(p.hosts || []).length > 0 && (
                                        <Text type="secondary" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                                            {t('crawlPage.recrawlHostsTitle')}:{' '}
                                            {p.hosts.map((h) => `${h.host} (${h.rows})`).join('  ')}
                                        </Text>
                                    )}
                                </Space>
                            );
                        }
                    }}
                />
            )}
        </Card>

        {/* ---- Refresh schedule editor ----
            The cron field is validated against the backend as it is
            typed rather than only on Save: the server can say "step
            must be >= 1" and "next run: 3:00 AM" about an expression
            the user is still writing, and a schedule is exactly the
            kind of setting people get subtly wrong and then wonder
            why it never fires. */}
        <Modal
            title={scheduleModal?.id
                ? t('crawlPage.recrawlSchedulesEdit')
                : t('crawlPage.recrawlSchedulesNew')}
            open={!!scheduleModal}
            onCancel={() => setScheduleModal(null)}
            onOk={onScheduleSave}
            confirmLoading={scheduleSaving}
            okText={t('common.save')}
            cancelText={t('common.cancel')}
            width={560}
            destroyOnClose
        >
            {scheduleForm && (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                    <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        <Text type="secondary">{t('crawlPage.recrawlSchedulesName')}</Text>
                        <Input
                            value={scheduleForm.name}
                            onChange={(e) => setScheduleForm(f => ({ ...f, name: e.target.value }))}
                            placeholder={t('crawlPage.recrawlSchedulesNamePlaceholder')}
                        />
                    </Space>
                    <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        <Text type="secondary">{t('crawlPage.recrawlSchedulesCronHelp')}</Text>
                        <Input
                            value={scheduleForm.cronExpr}
                            onChange={(e) => onScheduleCronChange(e.target.value)}
                            placeholder={t('crawlPage.recrawlSchedulesCronPlaceholder')}
                            status={cronCheck && !cronCheck.valid ? 'error' : undefined}
                        />
                        {cronCheck && !cronCheck.valid && (
                            <Text type="danger" style={{ fontSize: 12 }}>{cronCheck.error}</Text>
                        )}
                        {cronCheck?.valid && (
                            <Space direction="vertical" size={0}>
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {cronCheck.description}
                                </Text>
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {t('crawlPage.recrawlSchedulesNextRun')}:{' '}
                                    {cronCheck.nextRunAt
                                        ? dayjs(cronCheck.nextRunAt).format('YYYY-MM-DD HH:mm')
                                        : t('crawlPage.recrawlSchedulesNoNextRun')}
                                </Text>
                            </Space>
                        )}
                    </Space>
                    <Space wrap size={8}>
                        <Space size={4}>
                            <Text type="secondary">{t('crawlPage.recrawlScope')}</Text>
                            <Select
                                size="small"
                                style={{ width: 150 }}
                                value={scheduleForm.scope}
                                onChange={onScheduleScopeChange}
                                options={[
                                    { value: 'all-stale', label: t('crawlPage.recrawlScopeAll') },
                                    { value: 'host', label: t('crawlPage.recrawlScopeHost') },
                                    { value: 'crawl', label: t('crawlPage.recrawlScopeCrawl') }
                                ]}
                            />
                        </Space>
                        {scheduleForm.scope === 'host' && (
                            <Select
                                size="small"
                                showSearch
                                style={{ width: 240 }}
                                placeholder={t('crawlPage.recrawlSelectHost')}
                                value={scheduleForm.scopeValue}
                                loading={refreshHostsLoading}
                                onChange={(v) => setScheduleForm(f => ({ ...f, scopeValue: v }))}
                                options={refreshHosts.map((h) => ({
                                    value: h.host,
                                    label: h.host,
                                    title: `${h.host} — ${h.refreshable || 0}`
                                }))}
                                optionFilterProp="label"
                            />
                        )}
                        {scheduleForm.scope === 'crawl' && (
                            <Select
                                size="small"
                                showSearch
                                style={{ width: 240 }}
                                placeholder={t('crawlPage.recrawlSelectCrawl')}
                                value={scheduleForm.scopeValue}
                                onChange={(v) => setScheduleForm(f => ({ ...f, scopeValue: v }))}
                                options={(crawls || []).map((c) => ({
                                    value: c.id,
                                    label: c.name || c.baseUrl || `#${c.id}`
                                }))}
                                notFoundContent={t('crawlPage.recrawlNoCrawl')}
                                optionFilterProp="label"
                            />
                        )}
                    </Space>
                    <Space wrap size={8}>
                        <Space size={4}>
                            <Text type="secondary">{t('crawlPage.recrawlMode')}</Text>
                            <Select
                                size="small"
                                style={{ width: 140 }}
                                value={scheduleForm.mode}
                                onChange={(v) => setScheduleForm(f => ({ ...f, mode: v }))}
                                options={[
                                    { value: 'stale', label: t('crawlPage.recrawlModeStale') },
                                    { value: 'all', label: t('crawlPage.recrawlModeAll') }
                                ]}
                            />
                        </Space>
                        <Tooltip title={t('crawlPage.recrawlSchedulesMaxRowsHelp')}>
                            <Space size={4}>
                                <Text type="secondary">{t('crawlPage.recrawlSchedulesMaxRows')}</Text>
                                <InputNumber
                                    size="small"
                                    style={{ width: 100 }}
                                    min={0}
                                    step={500}
                                    value={scheduleForm.maxRows}
                                    onChange={(v) => setScheduleForm(f => ({ ...f, maxRows: Number(v) || 0 }))}
                                />
                            </Space>
                        </Tooltip>
                        <Tooltip title={t('crawlPage.recrawlSchedulesBoostHelp')}>
                            <Space size={4}>
                                <Text type="secondary">{t('crawlPage.recrawlSchedulesBoost')}</Text>
                                <InputNumber
                                    size="small"
                                    style={{ width: 80 }}
                                    min={0}
                                    value={scheduleForm.priorityBoost}
                                    onChange={(v) => setScheduleForm(f => ({ ...f, priorityBoost: Number(v) || 0 }))}
                                />
                            </Space>
                        </Tooltip>
                    </Space>
                    <Space>
                        <Switch
                            checked={scheduleForm.enabled}
                            onChange={(v) => setScheduleForm(f => ({ ...f, enabled: v }))}
                        />
                        <Text>{t('crawlPage.recrawlSchedulesEnabledHint')}</Text>
                    </Space>
                </Space>
            )}
        </Modal>
        </div>
    );
}
