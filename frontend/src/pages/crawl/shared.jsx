// src/pages/crawl/shared.jsx
// 爬取控制台共用的展示层辅助：状态色、状态文案、空闲时长、扫描工具菜单、
// 已发现清单行渲染。全部从 pages/CrawlPage.jsx 原样搬出，无行为变化。
import React from 'react';
import { Button, Checkbox, Dropdown, List, Space, Tabs, Tag, Tooltip, Typography } from 'antd';
import { ApiOutlined, LinkOutlined, MoreOutlined, ScanOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { useTranslation } from '../../hooks/useTranslation.js';

export const { Title, Text, Paragraph } = Typography;
export const { TabPane } = Tabs;
export const STATUS_COLORS = {
    queued: 'default',
    running: 'processing',
    finished: 'success',
    failed: 'error',
    paused: 'warning',
    cancelled: 'default',
    // Operator-set terminal state, distinct from `cancelled`: a stopped
    // task still owns its queue rows, it is just blocked from fetching them,
    // so it can be re-run in place. Magenta because it is neither a failure
    // nor a success and the user chose it.
    stopped: 'magenta',
    // Watchdog-set state — surface it in red so the user can
    // distinguish "stuck since 5 minutes" (stalled) from a normal
    // hard failure (failed).
    stalled: 'error'
};

export function statusLabel(t, status) {
    const map = {
        queued: t('crawlPage.statusQueued'),
        running: t('crawlPage.statusRunning'),
        finished: t('crawlPage.statusFinished'),
        failed: t('crawlPage.statusFailed'),
        paused: t('crawlPage.statusPaused'),
        cancelled: t('crawlPage.statusCancelled'),
        stopped: t('crawlPage.statusStopped'),
        stalled: t('crawlPage.statusStalled')
    };
    return map[status] || status;
}

// Render an idle duration ("3s" / "4m" / "2h") so the table column
// can show "last activity 12s ago" without every render formatting
// `Date.now() - ts`.
export function formatIdleSeconds(t, seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return '-';
    if (seconds < 60) return t('crawlPage.idleSeconds', { n: Math.floor(seconds) });
    if (seconds < 3600) return t('crawlPage.idleMinutes', { n: Math.floor(seconds / 60) });
    return t('crawlPage.idleHours', { n: Math.floor(seconds / 3600) });
}

/**
 * The three probe passes, as one menu. They all take a target URL and
 * open the same kind of modal, so they are a single family of action and
 * are now presented as a single menu in both places they appear -- the
 * panel header and each host row. Laid out as three sibling buttons in
 * each spot, they were the main reason this panel read as button soup.
 *
 * Keys are dispatched by the caller; keeping the list here means the
 * header menu and the row menu cannot drift apart.
 */
export function scanToolItems(t) {
    return [
        { key: 'fuzz', icon: <ScanOutlined />, label: t('crawlPage.autodiscFuzzVhost') },
        { key: 'bust', icon: <LinkOutlined />, label: t('crawlPage.autodiscBustDir') },
        { key: 'harvest', icon: <ApiOutlined />, label: t('crawlPage.autodiscHarvestLinks') }
    ];
}

/**
 * Row renderer shared by Hosts / VHosts / Hidden / Links tabs.
 * `onScanTool(toolKey, entry)` appends a "more" menu to each row that
 * runs a probe pass against that host; omit it and the row carries only
 * the queue button. `extraColumns` renders one extra Tag beside the title
 * (e.g. "sensitive" badge on .git hits).
 */
export function DiscoveredList({
    entries, selectedUrls, onToggle, onToggleAll, onQueue, queueing,
    onScanTool, extraColumns
}) {
    const { t } = useTranslation();
    if (!entries.length) {
        return (
            <div style={{ padding: '24px 0', textAlign: 'center' }}>
                <Text type="secondary">{t('crawlPage.autodiscEmptyList')}</Text>
            </div>
        );
    }
    const allSelected = entries.length > 0 && entries.every(e => selectedUrls.has(e.url));
    return (
        <List
            size="small"
            style={{ maxHeight: 360, overflow: 'auto' }}
            bordered
            header={
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                    <Checkbox
                        checked={allSelected}
                        indeterminate={!allSelected && entries.some(e => selectedUrls.has(e.url))}
                        onChange={() => onToggleAll(entries)}
                    >
                        {t('crawlPage.autodiscSelectAll')}
                    </Checkbox>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                        {entries.length} entries
                    </Text>
                </Space>
            }
            dataSource={entries}
            renderItem={(entry) => (
                <List.Item>
                    <Space wrap style={{ width: '100%' }} align="center">
                        <Checkbox
                            checked={selectedUrls.has(entry.url)}
                            onChange={() => onToggle(entry.url)}
                        />
                        {entry.status ? (
                            <Tag color={entry.status >= 200 && entry.status < 400 ? 'green' : 'orange'}>
                                {entry.status}
                            </Tag>
                        ) : null}
                        {entry.type === 'root' ? (
                            <Tag color="blue">{t('crawlPage.autodiscServer')}</Tag>
                        ) : null}
                        {extraColumns ? extraColumns(entry) : null}
                        <a href={entry.url} target="_blank" rel="noreferrer">
                            <Text code style={{ wordBreak: 'break-all' }}>{entry.url}</Text>
                        </a>
                        {entry.title ? (
                            <Tooltip title={entry.title}>
                                <Text type="secondary" ellipsis style={{ maxWidth: 220, fontSize: 12 }}>
                                    {entry.title}
                                </Text>
                            </Tooltip>
                        ) : null}
                        {Number.isFinite(entry.latencyMs) ? (
                            <Text type="secondary" style={{ fontSize: 12 }}>
                                {t('crawlPage.autodiscLatencyMs')}: {entry.latencyMs}
                            </Text>
                        ) : null}
                        <div style={{ flex: 1 }} />
                        <Space size={4}>
                            <Button
                                size="small"
                                type="primary"
                                icon={<ThunderboltOutlined />}
                                onClick={() => {
                                    onToggle(entry.url);
                                    onQueue();
                                }}
                                loading={queueing}
                            />
                            {onScanTool && (
                                <Dropdown
                                    menu={{
                                        items: scanToolItems(t),
                                        onClick: ({ key }) => onScanTool(key, entry)
                                    }}
                                >
                                    <Button size="small" icon={<MoreOutlined />} />
                                </Dropdown>
                            )}
                        </Space>
                    </Space>
                </List.Item>
            )}
        />
    );
}
