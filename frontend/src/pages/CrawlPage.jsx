// src/pages/CrawlPage.jsx
// Crawl management page - equivalent to htroot/Crawler.html
import React, { useEffect, useState } from 'react';
import {
    Form, Input, InputNumber, Button, Card, Row, Col, Table, Tag, Space,
    Typography, Modal, message, Popconfirm, Progress, Tabs, Alert, Tooltip,
    Switch, Descriptions, Spin, List, Divider, Drawer, Checkbox
} from 'antd';
import {
    PlusOutlined, GlobalOutlined, PauseOutlined, PlayCircleOutlined,
    DeleteOutlined, ReloadOutlined, ThunderboltOutlined, EyeOutlined,
    FolderOpenOutlined, SafetyCertificateOutlined, DatabaseOutlined,
    CompassOutlined, ApiOutlined, ReloadOutlined as SyncOutlined,
    ScanOutlined, WifiOutlined, LinkOutlined, BulbOutlined, SettingOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { crawlApi, systemApi, autodiscoveryApi, frontierApi, lanApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;
const { TabPane } = Tabs;

const STATUS_COLORS = {
    queued: 'default',
    running: 'processing',
    finished: 'success',
    failed: 'error',
    paused: 'warning',
    cancelled: 'default',
    // Watchdog-set state — surface it in red so the user can
    // distinguish "stuck since 5 minutes" (stalled) from a normal
    // hard failure (failed).
    stalled: 'error'
};

function statusLabel(t, status) {
    const map = {
        queued: t('crawlPage.statusQueued'),
        running: t('crawlPage.statusRunning'),
        finished: t('crawlPage.statusFinished'),
        failed: t('crawlPage.statusFailed'),
        paused: t('crawlPage.statusPaused'),
        cancelled: t('crawlPage.statusCancelled'),
        stalled: t('crawlPage.statusStalled')
    };
    return map[status] || status;
}

// Render an idle duration ("3s" / "4m" / "2h") so the table column
// can show "last activity 12s ago" without every render formatting
// `Date.now() - ts`.
function formatIdleSeconds(t, seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return '-';
    if (seconds < 60) return t('crawlPage.idleSeconds', { n: Math.floor(seconds) });
    if (seconds < 3600) return t('crawlPage.idleMinutes', { n: Math.floor(seconds / 60) });
    return t('crawlPage.idleHours', { n: Math.floor(seconds / 3600) });
}

/**
 * Row renderer shared by Hosts / VHosts / Hidden / Links tabs.
 * `perRowActions` renders an extra column of small icon buttons (e.g.
 * re-run fuzz / bust on a host). `extraColumns` renders one extra Tag
 * beside the title (e.g. "sensitive" badge on .git hits).
 */
function DiscoveredList({
    entries, selectedUrls, onToggle, onToggleAll, onQueue, queueing,
    perRowActions, extraColumns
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
                            {perRowActions ? perRowActions(entry) : null}
                        </Space>
                    </Space>
                </List.Item>
            )}
        />
    );
}

export default function CrawlPage() {
    const { t } = useTranslation();
    const [form] = Form.useForm();
    const [crawls, setCrawls] = useState([]);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(false);
    const [creating, setCreating] = useState(false);
    const [filter, setFilter] = useState('all');
    const [detail, setDetail] = useState(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [dataInfo, setDataInfo] = useState(null);
    const [backingUp, setBackingUp] = useState(false);
    const [autodisc, setAutodisc] = useState(null);
    const [autodiscLoading, setAutodiscLoading] = useState(false);
    const [autodiscRunning, setAutodiscRunning] = useState(false);
    // Manual LAN scan state. Independent from the periodic auto-discovery
    // tick so the button always fires immediately.
    const [lanScanRunning, setLanScanRunning] = useState(false);
    const [lanScanResult, setLanScanResult] = useState(null); // last POST response
    const [lanScanCidr, setLanScanCidr] = useState(24);
    const [lanScanPrefixes, setLanScanPrefixes] = useState(''); // CSV; empty = all ifaces
    const [lanScanError, setLanScanError] = useState('');
    // Advanced "discovered URLs" panel — Hosts / VHosts / Hidden / Links
    // tabs. Each entry's `selected` flag is local-only state, lifted up
    // so the "Queue selected" button at the top can iterate in one pass.
    const [discoveredList, setDiscoveredList] = useState([]);
    const [discoveredTick, setDiscoveredTick] = useState(0);
    const [discoveredLoading, setDiscoveredLoading] = useState(false);
    const [discoveredTab, setDiscoveredTab] = useState('hosts');
    const [selectedUrls, setSelectedUrls] = useState(new Set());
    const [queueingCrawl, setQueueingCrawl] = useState(false);
    // Modal state for the on-demand "Re-run" buttons.
    const [vhostModal, setVhostModal] = useState({ open: false, host: '', port: 80, scheme: 'http', extra: '' });
    const [vhostResult, setVhostResult] = useState(null);
    const [vhostBusy, setVhostBusy] = useState(false);
    const [dirBustModal, setDirBustModal] = useState({ open: false, baseUrl: '', wordlist: '' });
    const [dirBustResult, setDirBustResult] = useState(null);
    const [dirBustBusy, setDirBustBusy] = useState(false);
    const [harvestModal, setHarvestModal] = useState({ open: false, baseUrl: '' });
    const [harvestResult, setHarvestResult] = useState(null);
    const [harvestBusy, setHarvestBusy] = useState(false);
    // Drawer for the lanProbe.* toggles.
    const [settingsDrawer, setSettingsDrawer] = useState(false);
    const [probeSettings, setProbeSettings] = useState({
        https: true, vhostFuzzing: true, directoryBusting: true,
        linkHarvesting: true, autoQueue: false,
        crawlDepth: 3, maxPagesPerHost: 200, ports: ''
    });

    // ---- Frontier tab state ----
    const [frontierStats, setFrontierStats] = useState(null);
    const [frontierQueue, setFrontierQueue] = useState({ rows: [], total: 0 });
    const [frontierQueueState, setFrontierQueueState] = useState('pending');
    const [frontierQueueOffset, setFrontierQueueOffset] = useState(0);
    const [frontierLoading, setFrontierLoading] = useState(false);
    const [enqueueUrl, setEnqueueUrl] = useState('');
    const [enqueueBusy, setEnqueueBusy] = useState(false);

    // ---- LAN segments tab state ----
    const [lanSegments, setLanSegments] = useState([]);
    const [lanSegmentsLoading, setLanSegmentsLoading] = useState(false);
    const [newSegment, setNewSegment] = useState({ prefix: '', cidr: 24, notes: '' });
    const [addSegmentBusy, setAddSegmentBusy] = useState(false);
    const [discoverBusy, setDiscoverBusy] = useState(false);
    const [scanSegmentBusy, setScanSegmentBusy] = useState({}); // id -> bool

    // ---- LAN hosts tab state ----
    const [lanHosts, setLanHosts] = useState({ rows: [], total: 0 });
    const [lanHostsOffset, setLanHostsOffset] = useState(0);
    const [lanHostsLoading, setLanHostsLoading] = useState(false);

    const loadDataInfo = async () => {
        try {
            const r = await systemApi.dataInfo();
            setDataInfo(r.data);
        } catch (_) { /* ignore — the banner still prints the path */ }
    };

    const loadAutodiscovery = async () => {
        setAutodiscLoading(true);
        try {
            const r = await autodiscoveryApi.status();
            setAutodisc(r.data);
        } catch (_) { /* ignore */ }
        setAutodiscLoading(false);
    };

    // ---- Frontier loaders ----
    const loadFrontierStats = async () => {
        try {
            const r = await frontierApi.stats();
            setFrontierStats(r.data);
        } catch (_) { /* ignore */ }
    };
    const loadFrontierQueue = async () => {
        setFrontierLoading(true);
        try {
            const r = await frontierApi.queue({
                state: frontierQueueState,
                limit: 50,
                offset: frontierQueueOffset
            });
            setFrontierQueue(r.data);
        } catch (_) { /* ignore */ }
        setFrontierLoading(false);
    };
    const onEnqueue = async () => {
        const url = enqueueUrl.trim();
        if (!url) return;
        setEnqueueBusy(true);
        try {
            await frontierApi.enqueue({ url });
            setEnqueueUrl('');
            message.success(t('crawlPage.frontierEnqueueOk'));
            loadFrontierStats();
            loadFrontierQueue();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setEnqueueBusy(false);
    };
    const onFrontierRecrawl = async (urlHash) => {
        try {
            await frontierApi.recrawl(urlHash);
            message.success(t('crawlPage.frontierRecrawlOk'));
            loadFrontierQueue();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
    };
    const onFrontierRemove = async (urlHash) => {
        try {
            await frontierApi.remove(urlHash);
            message.success(t('crawlPage.frontierRemoveOk'));
            loadFrontierStats();
            loadFrontierQueue();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
    };

    // ---- LAN segments loaders ----
    const loadLanSegments = async () => {
        setLanSegmentsLoading(true);
        try {
            const r = await lanApi.listSegments();
            setLanSegments(r.data.segments || []);
        } catch (_) { /* ignore */ }
        setLanSegmentsLoading(false);
    };
    const onAddSegment = async () => {
        const prefix = newSegment.prefix.trim();
        if (!prefix) return;
        setAddSegmentBusy(true);
        try {
            await lanApi.addSegment({ prefix, cidr: newSegment.cidr, notes: newSegment.notes });
            setNewSegment({ prefix: '', cidr: 24, notes: '' });
            message.success(t('crawlPage.lanSegmentAddOk'));
            loadLanSegments();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setAddSegmentBusy(false);
    };
    const onDiscoverSegments = async () => {
        setDiscoverBusy(true);
        try {
            const r = await lanApi.discoverSegments();
            message.success(t('crawlPage.lanSegmentDiscoverOk', { n: r.data.discovered || 0 }));
            loadLanSegments();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setDiscoverBusy(false);
    };
    const onScanSegment = async (id) => {
        setScanSegmentBusy(s => ({ ...s, [id]: true }));
        try {
            const r = await lanApi.scanSegment(id);
            message.success(t('crawlPage.lanSegmentScanOk', { n: r.data.found?.length || 0 }));
            loadLanSegments();
            loadLanHosts();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setScanSegmentBusy(s => ({ ...s, [id]: false }));
    };
    const onToggleSegment = async (id, enabled) => {
        try {
            await lanApi.updateSegment(id, { enabled });
            loadLanSegments();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
    };
    const onDeleteSegment = async (id) => {
        try {
            await lanApi.deleteSegment(id);
            message.success(t('crawlPage.lanSegmentDeleteOk'));
            loadLanSegments();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
    };

    // ---- LAN hosts loaders ----
    const loadLanHosts = async () => {
        setLanHostsLoading(true);
        try {
            const r = await lanApi.listHosts({ limit: 100, offset: lanHostsOffset });
            setLanHosts(r.data);
        } catch (_) { /* ignore */ }
        setLanHostsLoading(false);
    };
    const onDeleteHost = async (ip, port) => {
        try {
            await lanApi.deleteHost(ip, port);
            message.success(t('crawlPage.lanHostDeleteOk'));
            loadLanHosts();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
    };

    useEffect(() => {
        loadDataInfo();
        loadAutodiscovery();
        loadFrontierStats();
        loadLanSegments();
        loadLanHosts();
    }, []);

    // Poll frontier stats every 5s so the pending/fetching counters
    // stay live without the user hitting refresh.
    useEffect(() => {
        const t = setInterval(loadFrontierStats, 5000);
        return () => clearInterval(t);
    }, []);

    // Reload the frontier queue whenever the state filter or offset changes.
    useEffect(() => {
        loadFrontierQueue();
    }, [frontierQueueState, frontierQueueOffset]);

    // Auto-refresh the auto-discovery status so the user can watch the
    // in-flight tick. While a manual LAN scan is running we poll faster
    // (2s) so the progress bar / found-host list stay responsive.
    useEffect(() => {
        const ms = lanScanRunning ? 2000 : 30000;
        const t = setInterval(loadAutodiscovery, ms);
        return () => clearInterval(t);
    }, [lanScanRunning]);

    const onBackup = async () => {
        setBackingUp(true);
        try {
            const r = await systemApi.backup();
            message.success(t('crawlPage.backupOk') + ': ' + r.data.path);
        } catch (e) {
            message.error(t('crawlPage.backupFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setBackingUp(false);
    };

    const onAutodiscRun = async () => {
        setAutodiscRunning(true);
        try {
            await autodiscoveryApi.run();
            message.success(t('crawlPage.autodiscTriggered'));
            await loadAutodiscovery();
        } catch (e) {
            message.error(t('crawlPage.autodiscTriggerFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setAutodiscRunning(false);
    };

    const onAutodiscToggle = async (key, value) => {
        // Optimistic update.
        setAutodisc(prev => prev ? {
            ...prev,
            config: prev.config ? { ...prev.config, [key]: value } : prev.config
        } : prev);
        try {
            await autodiscoveryApi.saveConfig({ [key]: value });
        } catch (e) {
            message.error(t('crawlPage.autodiscSaveFailed') + ': ' + (e.response?.data?.error || e.message));
            await loadAutodiscovery();
        }
    };

    const onAutodiscSaveSitemapRoots = async (values) => {
        const sitemapRoots = (values.sitemapRoots || '').trim();
        try {
            await autodiscoveryApi.saveConfig({ sitemapRoots });
            message.success(t('crawlPage.autodiscSaved'));
            await loadAutodiscovery();
        } catch (e) {
            message.error(t('crawlPage.autodiscSaveFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const onLanScan = async () => {
        setLanScanError('');
        setLanScanRunning(true);
        setLanScanResult(null);
        try {
            const prefixes = (lanScanPrefixes || '')
                .split(',').map(s => s.trim()).filter(Boolean);
            const r = await autodiscoveryApi.scanLan({
                cidr: Number.isInteger(lanScanCidr) ? lanScanCidr : 24,
                prefixes: prefixes.length ? prefixes : undefined,
                queue: true
            });
            const data = r.data || {};
            setLanScanResult(data);
            const found = (data.found || []).length;
            const crawlId = data.crawlId;
            if (data.skipped) {
                message.warning(t('crawlPage.autodiscLanScanning'));
            } else if (crawlId) {
                message.success(`${t('crawlPage.autodiscLanResultQueued')} #${crawlId} · ${found} ${t('crawlPage.autodiscLanHosts')}`);
            } else if (found) {
                message.success(`${found} ${t('crawlPage.autodiscLanHosts')}`);
            } else {
                message.info(t('crawlPage.autodiscLanNoResult'));
            }
            // Tell the user when the server truncated the queue so they
            // understand why some hosts weren't probed (e.g. /16 has
            // 65k hosts but LAN_MAX_QUEUE caps the scan at 1024).
            if (data.truncated && data.totalRequested && data.total) {
                message.warning(t('crawlPage.autodiscLanTruncated', {
                    scanned: data.total,
                    requested: data.totalRequested
                }));
            }
            // Refresh auto-discovery counters (lanHosts etc).
            loadAutodiscovery();
        } catch (e) {
            const msg = e.response?.data?.error || e.message;
            setLanScanError(msg);
            message.error(msg);
        }
        setLanScanRunning(false);
    };

    // ---- Advanced discovered-URL panel ----

    const loadDiscovered = async () => {
        setDiscoveredLoading(true);
        try {
            const r = await autodiscoveryApi.discovered();
            const urls = (r.data?.urls || []);
            setDiscoveredList(urls);
            // Auto-prune selections that have aged out of the latest list.
            setSelectedUrls(prev => {
                if (!prev.size) return prev;
                const fresh = new Set();
                const live = new Set(urls.map(u => u.url));
                for (const u of prev) if (live.has(u)) fresh.add(u);
                return fresh.size === prev.size ? prev : fresh;
            });
            // Hydrate probeSettings from the live config (the server is the
            // source of truth; the drawer only edits an optimistic copy).
            const cfg = r.data?.config?.lanProbe;
            if (cfg) {
                setProbeSettings({
                    https: cfg.https !== false,
                    vhostFuzzing: cfg.vhostFuzzing !== false,
                    directoryBusting: cfg.directoryBusting !== false,
                    linkHarvesting: cfg.linkHarvesting !== false,
                    autoQueue: !!cfg.autoQueue,
                    crawlDepth: Number.isInteger(cfg.crawlDepth) ? cfg.crawlDepth : 3,
                    maxPagesPerHost: Number.isInteger(cfg.maxPagesPerHost) ? cfg.maxPagesPerHost : 200,
                    ports: Array.isArray(cfg.ports) ? cfg.ports.join(',') : ''
                });
            }
        } catch (_) { /* ignore — keep the stale list on transient errors */ }
        setDiscoveredLoading(false);
    };

    // Poll discovered URLs while a scan is in flight so the tabs fill up
    // incrementally. Stop polling when the user runs no scan and the list
    // has stabilised (3 stable ticks in a row).
    useEffect(() => {
        let stable = 0;
        let lastSig = '';
        const tick = async () => {
            await loadDiscovered();
            setDiscoveredTick(x => x + 1);
        };
        const id = setInterval(async () => {
            if (lanScanRunning || autodisc?.lan?.scanning) {
                await tick();
                stable = 0;
                return;
            }
            // Cheap heuristic: only poll if we already have entries OR a
            // scan just finished in the last 30s (otherwise save battery).
            if (discoveredList.length === 0) return;
            await tick();
            const sig = discoveredList.map(d => d.url).join('|');
            if (sig === lastSig) stable++; else { stable = 0; lastSig = sig; }
            if (stable >= 3) {
                // We could clear the interval, but a manual "Refresh" or
                // any new scan will re-trigger it. Keep it light (5s).
            }
        }, 5000);
        return () => clearInterval(id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lanScanRunning, autodisc?.lan?.scanning]);

    const discoveredByType = (type) => discoveredList.filter(d => d.type === type);
    const discoveredCounts = {
        hosts: discoveredList.filter(d => d.type === 'root').length,
        vhosts: discoveredList.filter(d => d.type === 'vhost').length,
        hidden: discoveredList.filter(d => d.type === 'hidden' || d.type === 'hidden-sensitive').length,
        links: discoveredList.filter(d => d.type === 'link').length
    };

    const toggleSelected = (url) => {
        setSelectedUrls(prev => {
            const next = new Set(prev);
            if (next.has(url)) next.delete(url); else next.add(url);
            return next;
        });
    };

    const toggleAllVisible = (entries) => {
        setSelectedUrls(prev => {
            const next = new Set(prev);
            const allSelected = entries.every(e => next.has(e.url));
            for (const e of entries) {
                if (allSelected) next.delete(e.url);
                else next.add(e.url);
            }
            return next;
        });
    };

    const onQueueSelected = async () => {
        if (selectedUrls.size === 0) {
            message.warning(t('crawlPage.autodiscEmptyList'));
            return;
        }
        setQueueingCrawl(true);
        try {
            const r = await autodiscoveryApi.queueCrawl({
                urls: Array.from(selectedUrls),
                depth: probeSettings.crawlDepth,
                maxPagesPerHost: probeSettings.maxPagesPerHost
            });
            const data = r.data || {};
            message.success(t('crawlPage.autodiscQueued', { count: data.added || selectedUrls.size })
                + (data.crawlId ? ` #${data.crawlId}` : ''));
            setSelectedUrls(new Set());
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setQueueingCrawl(false);
    };

    const openVhostFuzz = (entry) => {
        const u = new URL(entry?.url || 'http://localhost');
        setVhostModal({
            open: true,
            host: u.hostname() || '192.168.1.1',
            port: parseInt(u.port, 10) || (u.protocol === 'https:' ? 443 : 80),
            scheme: (u.protocol || 'http:').replace(':', ''),
            extra: ''
        });
        setVhostResult(null);
    };
    const submitVhostFuzz = async () => {
        if (!vhostModal.host || !vhostModal.port) return;
        setVhostBusy(true);
        try {
            const extraHosts = (vhostModal.extra || '')
                .split(',').map(s => s.trim()).filter(Boolean);
            const r = await autodiscoveryApi.vhostFuzz({
                host: vhostModal.host, port: Number(vhostModal.port),
                scheme: vhostModal.scheme, extraHosts
            });
            setVhostResult(r.data || null);
            await loadDiscovered();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setVhostBusy(false);
    };

    const openDirBust = (entry) => {
        setDirBustModal({ open: true, baseUrl: entry?.url || '', wordlist: '' });
        setDirBustResult(null);
    };
    const submitDirBust = async () => {
        if (!dirBustModal.baseUrl) return;
        setDirBustBusy(true);
        try {
            const wordlist = (dirBustModal.wordlist || '')
                .split('\n').map(s => s.trim()).filter(Boolean);
            const r = await autodiscoveryApi.dirBust({
                baseUrl: dirBustModal.baseUrl,
                wordlist: wordlist.length ? wordlist : undefined
            });
            setDirBustResult(r.data || null);
            await loadDiscovered();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setDirBustBusy(false);
    };

    const openHarvest = (entry) => {
        setHarvestModal({ open: true, baseUrl: entry?.url || '' });
        setHarvestResult(null);
    };
    const submitHarvest = async () => {
        if (!harvestModal.baseUrl) return;
        setHarvestBusy(true);
        try {
            const r = await autodiscoveryApi.linkHarvest({ baseUrl: harvestModal.baseUrl });
            setHarvestResult(r.data || null);
            await loadDiscovered();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setHarvestBusy(false);
    };

    const saveProbeSettings = async () => {
        try {
            // The backend's lanProbeAdvanced handler accepts `ports` as a
            // comma-separated string per yacy.conf convention. We parse
            // it back to an array on the UI side for editing.
            const portsStr = (probeSettings.ports || '')
                .split(',').map(s => s.trim()).filter(Boolean).join(',');
            await autodiscoveryApi.saveConfig({
                lanProbeAdvanced: {
                    https: !!probeSettings.https,
                    vhostFuzzing: !!probeSettings.vhostFuzzing,
                    directoryBusting: !!probeSettings.directoryBusting,
                    linkHarvesting: !!probeSettings.linkHarvesting,
                    autoQueue: !!probeSettings.autoQueue,
                    crawlDepth: probeSettings.crawlDepth,
                    maxPagesPerHost: probeSettings.maxPagesPerHost,
                    ports: portsStr
                }
            });
            message.success(t('crawlPage.autodiscSaved'));
            setSettingsDrawer(false);
        } catch (e) {
            message.error(t('crawlPage.autodiscSaveFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const fmtBytes = (b) => {
        if (!b || b < 0) return '-';
        if (b < 1024) return `${b} B`;
        if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
        if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
        return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
    };

    const load = async () => {
        setLoading(true);
        try {
            const [c, s] = await Promise.all([
                crawlApi.list(filter === 'all' ? undefined : filter),
                crawlApi.stats()
            ]);
            setCrawls(c.data.crawls || []);
            setStats(s.data);
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const t = setInterval(load, 5000);
        return () => clearInterval(t);
    }, [filter]);

    const onCreate = async (values) => {
        setCreating(true);
        try {
            const res = await crawlApi.create({
                url: values.url,
                name: values.name,
                depth: values.depth,
                maxPages: values.maxPages,
                maxPagesPerHost: values.maxPagesPerHost,
                maxFileSizeMb: values.maxFileSizeMb
            });
            message.success(`${t('crawlPage.newCrawl')} #${res.data.crawlId}`);
            form.resetFields();
            load();
        } catch (e) {
            message.error(t('crawlPage.createFailed') + (e.response?.data?.error || e.message));
        }
        setCreating(false);
    };

    const onPause = async (id) => {
        try {
            await crawlApi.pause(id);
            message.success(t('crawlPage.paused'));
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + e.message);
        }
    };

    const onResume = async (id) => {
        try {
            await crawlApi.resume(id);
            message.success(t('crawlPage.resumed'));
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + e.message);
        }
    };

    const onDelete = async (id) => {
        try {
            await crawlApi.delete(id);
            message.success(t('crawlPage.deleted'));
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + e.message);
        }
    };

    const onShowDetail = async (id) => {
        setDetailLoading(true);
        try {
            const res = await crawlApi.get(id);
            setDetail(res.data);
        } catch (e) {
            message.error(t('common.error') + ': ' + e.message);
        }
        setDetailLoading(false);
    };

    // Re-queue every failed URL in the current crawl. Refetches the
    // detail row so the modal immediately reflects the new state
    // (queueCounts flips, recentFailures becomes empty, footer
    // button hides itself).
    const onRetryFailed = async (id) => {
        setDetailLoading(true);
        try {
            const res = await crawlApi.retryFailed(id);
            const n = (res.data && res.data.reset) || 0;
            if (n > 0) {
                message.success(t('crawlPage.retryFailedOk', { count: n }));
            } else {
                message.info(t('crawlPage.retryFailedNone'));
            }
            const refreshed = await crawlApi.get(id);
            setDetail(refreshed.data);
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setDetailLoading(false);
    };

    // Lift the crawl out of the 'stalled' status so the worker can
    // pick it up again. Does NOT touch the queue — only the parent
    // status bit. The existing queue rows will keep their state.
    const onResumeStuck = async (id) => {
        setDetailLoading(true);
        try {
            await crawlApi.resumeStuck(id);
            message.success(t('crawlPage.resumeStuckOk'));
            const refreshed = await crawlApi.get(id);
            setDetail(refreshed.data);
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setDetailLoading(false);
    };

    const columns = [
        {
            title: 'ID',
            dataIndex: 'id',
            key: 'id',
            width: 60
        },
        {
            title: t('crawlPage.crawlName').replace('（可选）', '').replace('(optional)', ''),
            dataIndex: 'name',
            key: 'name',
            ellipsis: true
        },
        {
            title: 'URL',
            dataIndex: 'baseUrl',
            key: 'baseUrl',
            ellipsis: true,
            render: (url) => <a href={url} target="_blank" rel="noreferrer">{url}</a>
        },
        {
            title: t('crawlPage.status'),
            dataIndex: 'status',
            key: 'status',
            render: (s) => <Tag color={STATUS_COLORS[s] || 'default'}>{statusLabel(t, s)}</Tag>
        },
        {
            title: t('crawlPage.progress'),
            key: 'progress',
            render: (_, r) => {
                const total = (r.maxPages && r.maxPages > 0) ? r.maxPages : Math.max(1, (r.pagesCrawled || 0) + (r.pagesQueued || 0));
                const done = r.pagesCrawled || 0;
                const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
                // Surface the worker heartbeat in a tooltip so the
                // user can distinguish "crawling slowly" from
                // "actually stuck". The tooltip content is computed
                // per-row; we render null lines when the relevant
                // field is missing rather than printing `undefined`.
                const isStalled = r.status === 'stalled';
                const tipLines = [];
                if (r.currentUrl) {
                    tipLines.push(r.currentUrl);
                }
                if (Number.isFinite(r.stalledSeconds)) {
                    const ago = formatIdleSeconds(t, r.stalledSeconds);
                    tipLines.push(t('crawlPage.activityAgo', { value: ago }));
                }
                if (isStalled) {
                    tipLines.push(t('crawlPage.statusStalled'));
                }
                const tip = tipLines.length ? tipLines.join('\n') : null;
                const bar = (
                    <Progress
                        percent={pct}
                        size="small"
                        status={
                            r.status === 'failed' || r.status === 'stalled'
                                ? 'exception'
                                : r.status === 'finished'
                                    ? 'success'
                                    : 'active'
                        }
                        format={() => `${done}/${total}`}
                    />
                );
                return tip ? <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tip}</span>}>{bar}</Tooltip> : bar;
            }
        },
        {
            title: t('crawlPage.urlsCrawled'),
            key: 'pages',
            render: (_, r) => {
                const total = (r.maxPages && r.maxPages > 0) ? r.maxPages : 0;
                const done = r.pagesCrawled || 0;
                const queued = r.pagesQueued || 0;
                const failed = r.pagesFailed || 0;
                return (
                    <Space direction="vertical" size={0} style={{ fontSize: 12 }}>
                        <span><Text strong>{done}</Text>{total ? `/${total}` : ''}</span>
                        <span style={{ color: '#999' }}>
                            {t('crawlPage.queuedLabel')}: {queued} · {t('crawlPage.failedLabel')}: {failed}
                        </span>
                    </Space>
                );
            }
        },
        {
            title: t('crawlPage.created'),
            dataIndex: 'createdAt',
            key: 'createdAt',
            render: (tm) => tm ? dayjs(tm).format('MM-DD HH:mm') : '-'
        },
        {
            title: t('crawlPage.actions'),
            key: 'actions',
            render: (_, r) => (
                <Space size="small">
                    <Button
                        size="small"
                        icon={<EyeOutlined />}
                        onClick={() => onShowDetail(r.id)}
                    />
                    {r.status === 'running' && (
                        <Button
                            size="small"
                            icon={<PauseOutlined />}
                            onClick={() => onPause(r.id)}
                        />
                    )}
                    {(r.status === 'paused' || r.status === 'queued') && (
                        <Button
                            size="small"
                            icon={<PlayCircleOutlined />}
                            onClick={() => onResume(r.id)}
                        />
                    )}
                    <Popconfirm
                        title={t('crawlPage.deleteConfirm')}
                        onConfirm={() => onDelete(r.id)}
                        okText={t('common.yes')}
                        cancelText={t('common.no')}
                    >
                        <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                </Space>
            )
        }
    ];

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <ThunderboltOutlined /> {t('crawlPage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    {t('common.refresh')}
                </Button>
            </div>

            {dataInfo && (
                <Card
                    size="small"
                    style={{ marginBottom: 16 }}
                    title={
                        <Space>
                            <SafetyCertificateOutlined />
                            <Text strong>{t('crawlPage.dataLocation')}</Text>
                            <Tag color={dataInfo.insideUserData ? 'green' : 'orange'}>
                                {dataInfo.insideUserData ? t('crawlPage.dataSafe') : t('crawlPage.dataCustom')}
                            </Tag>
                        </Space>
                    }
                    extra={
                        <Space>
                            <Tooltip title={t('crawlPage.openDataFolderHint')}>
                                <Button size="small" icon={<FolderOpenOutlined />} onClick={() => window.electronAPI?.openDataFolder?.()}>
                                    {t('crawlPage.openDataFolder')}
                                </Button>
                            </Tooltip>
                            <Button
                                size="small"
                                type="primary"
                                icon={<DatabaseOutlined />}
                                loading={backingUp}
                                onClick={onBackup}
                            >
                                {t('crawlPage.backup')}
                            </Button>
                        </Space>
                    }
                >
                    <Space direction="vertical" size={4} style={{ width: '100%' }}>
                        <div>
                            <Text type="secondary">{t('crawlPage.dataPath')}: </Text>
                            <Text code style={{ wordBreak: 'break-all' }}>{dataInfo.dataDir}</Text>
                        </div>
                        <Space wrap>
                            <Tag>{t('crawlPage.dbSize')}: {fmtBytes(dataInfo.dbBytes)}</Tag>
                            <Tag color={dataInfo.dbExists ? 'green' : 'red'}>
                                {dataInfo.dbExists ? t('crawlPage.dbExists') : t('crawlPage.dbMissing')}
                            </Tag>
                            <Tag>{t('crawlPage.indexSize')}: {fmtBytes(dataInfo.indexSize?.bytes)} ({dataInfo.indexSize?.files || 0} {t('crawlPage.files')})</Tag>
                            <Tag>{t('crawlPage.htCacheSize')}: {fmtBytes(dataInfo.htCacheSize?.bytes)}</Tag>
                            <Tag>{t('crawlPage.settingsSize')}: {fmtBytes(dataInfo.settingsSize?.bytes)}</Tag>
                        </Space>
                        <Alert
                            type="info"
                            showIcon
                            message={t('crawlPage.dataSafetyNote')}
                            style={{ marginTop: 8 }}
                        />
                    </Space>
                </Card>
            )}

            {autodisc && (
                <Card
                    size="small"
                    style={{ marginBottom: 16 }}
                    title={
                        <Space>
                            <CompassOutlined />
                            <Text strong>{t('crawlPage.autodiscTitle')}</Text>
                            <Tag color={autodisc.running ? 'processing' : 'default'}>
                                {autodisc.running ? t('crawlPage.autodiscRunning') : t('crawlPage.autodiscStopped')}
                            </Tag>
                            <Tag>{t('crawlPage.autodiscLastTick')}: {autodisc.lastTick ? dayjs(autodisc.lastTick).format('HH:mm:ss') : '-'}</Tag>
                        </Space>
                    }
                    extra={
                        <Space>
                            <Button
                                size="small"
                                icon={<SyncOutlined />}
                                onClick={loadAutodiscovery}
                                loading={autodiscLoading}
                            >
                                {t('common.refresh')}
                            </Button>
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
                            </Descriptions>
                        </Col>
                        <Col xs={24} md={14}>
                            <Space direction="vertical" size={8} style={{ width: '100%' }}>
                                <Space>
                                    <Switch
                                        checked={!!autodisc.config?.enableLan}
                                        onChange={(v) => onAutodiscToggle('lanProbe', v)}
                                    />
                                    <Text>{t('crawlPage.autodiscLanEnable')}</Text>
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

                    {/* ---- Manual LAN scan block ----
                        Independent from the 1h periodic auto-discovery tick.
                        Fires POST /api/autodiscovery/lan/scan immediately,
                        so the button is always responsive. */}
                    <Divider style={{ margin: '12px 0 8px' }} />
                    <Space direction="vertical" size={8} style={{ width: '100%' }}>
                        <Space wrap>
                            <WifiOutlined />
                            <Text strong>{t('crawlPage.autodiscLanScan')}</Text>
                            {autodisc?.lan?.interfaces?.length ? (
                                autodisc.lan.interfaces.map((i) => (
                                    <Tooltip
                                        key={i.name + i.address}
                                        title={`${i.name} · ${i.address} /${i.cidr} (${i.subnetSize} hosts)`}
                                    >
                                        <Tag color="geekblue">{i.address}/{i.cidr}</Tag>
                                    </Tooltip>
                                ))
                            ) : (
                                <Tag>{t('crawlPage.autodiscLanNoResult')}</Tag>
                            )}
                        </Space>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('crawlPage.autodiscLanScanHint')}
                        </Text>
                        <Row gutter={[8, 8]}>
                            <Col xs={24} md={12}>
                                <Input
                                    placeholder={t('crawlPage.autodiscLanPrefixesPlaceholder')}
                                    value={lanScanPrefixes}
                                    onChange={(e) => setLanScanPrefixes(e.target.value)}
                                    disabled={lanScanRunning}
                                    addonBefore={t('crawlPage.autodiscLanPrefixesLabel')}
                                />
                            </Col>
                            <Col xs={12} md={4}>
                                <Tooltip
                                    title={t('crawlPage.autodiscLanCidrTooltip', {
                                        count: Math.pow(2, 32 - (Number.isInteger(lanScanCidr) ? lanScanCidr : 24)) - 2
                                    })}
                                >
                                    <InputNumber
                                        min={8}
                                        max={32}
                                        value={lanScanCidr}
                                        onChange={(v) => setLanScanCidr(v)}
                                        disabled={lanScanRunning}
                                        style={{ width: '100%' }}
                                        addonBefore={t('crawlPage.autodiscLanCidrLabel')}
                                    />
                                </Tooltip>
                            </Col>
                            <Col xs={12} md={4}>
                                <Button
                                    type="primary"
                                    icon={<ScanOutlined />}
                                    loading={lanScanRunning || autodisc?.lan?.scanning}
                                    onClick={onLanScan}
                                    disabled={lanScanRunning || autodisc?.lan?.scanning}
                                    block
                                >
                                    {lanScanRunning || autodisc?.lan?.scanning
                                        ? t('crawlPage.autodiscLanScanning')
                                        : t('crawlPage.autodiscLanTrigger')}
                                </Button>
                            </Col>
                        </Row>
                        {(lanScanRunning || autodisc?.lan?.scanning || lanScanResult) && (
                            <Space direction="vertical" size={4} style={{ width: '100%' }}>
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                    {t('crawlPage.autodiscLanProgress')}: {autodisc?.lan?.done || 0} / {autodisc?.lan?.total || 0}
                                    {' · '}
                                    {t('crawlPage.autodiscLanFound')}: <strong>{autodisc?.lan?.found || 0}</strong>
                                    {' · '}
                                    {t('crawlPage.autodiscLanIface')}: {autodisc?.lan?.currentIface || '-'}
                                </Text>
                                <Progress
                                    percent={
                                        autodisc?.lan?.total
                                            ? Math.min(100, Math.round((autodisc?.lan?.done || 0) * 100 / autodisc.lan.total))
                                            : 0
                                    }
                                    status={autodisc?.lan?.scanning ? 'active' : 'success'}
                                    size="small"
                                />
                            </Space>
                        )}
                        {lanScanError && (
                            <Alert type="error" showIcon message={lanScanError} />
                        )}
                        {lanScanResult && !lanScanResult.skipped && (
                            <div>
                                <Text strong>
                                    {t('crawlPage.autodiscLanResult', { count: (lanScanResult.found || []).length })}
                                    {lanScanResult.crawlId
                                        ? ` · ${t('crawlPage.autodiscLanResultQueued')} #${lanScanResult.crawlId}`
                                        : ''}
                                </Text>
                                <List
                                    size="small"
                                    style={{ marginTop: 8, maxHeight: 240, overflow: 'auto' }}
                                    bordered
                                    dataSource={lanScanResult.found || []}
                                    renderItem={(h) => (
                                        <List.Item>
                                            <Space wrap>
                                                <Tag color={h.status === 200 ? 'green' : 'orange'}>
                                                    {h.status}
                                                </Tag>
                                                <Text code>{h.url}</Text>
                                                <Tag>{t('crawlPage.autodiscLanResultIpOnly')}</Tag>
                                                <Text type="secondary">
                                                    {t('crawlPage.autodiscLanLatency')} {h.latencyMs}ms
                                                </Text>
                                            </Space>
                                        </List.Item>
                                    )}
                                />
                            </div>
                        )}
                    </Space>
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
                        <Tooltip title={t('crawlPage.autodiscFuzzHint')}>
                            <Button
                                size="small"
                                icon={<ScanOutlined />}
                                onClick={() => openVhostFuzz({ url: 'http://192.168.1.1' })}
                            >
                                {t('crawlPage.autodiscFuzzVhost')}
                            </Button>
                        </Tooltip>
                        <Tooltip title={t('crawlPage.autodiscBustHint')}>
                            <Button
                                size="small"
                                icon={<LinkOutlined />}
                                onClick={() => openDirBust({ url: '' })}
                            >
                                {t('crawlPage.autodiscBustDir')}
                            </Button>
                        </Tooltip>
                        <Tooltip title={t('crawlPage.autodiscHarvestHint')}>
                            <Button
                                size="small"
                                icon={<ApiOutlined />}
                                onClick={() => openHarvest({ url: '' })}
                            >
                                {t('crawlPage.autodiscHarvestLinks')}
                            </Button>
                        </Tooltip>
                        <Button
                            size="small"
                            icon={<SettingOutlined />}
                            onClick={() => setSettingsDrawer(true)}
                        >
                            {t('crawlPage.autodiscSettings')}
                        </Button>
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
                            perRowActions={(entry) => (
                                <Space>
                                    <Button
                                        size="small"
                                        icon={<ScanOutlined />}
                                        onClick={() => openVhostFuzz(entry)}
                                    />
                                    <Button
                                        size="small"
                                        icon={<LinkOutlined />}
                                        onClick={() => openDirBust(entry)}
                                    />
                                    <Button
                                        size="small"
                                        icon={<ApiOutlined />}
                                        onClick={() => openHarvest(entry)}
                                    />
                                </Space>
                            )}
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
                            perRowActions={() => null}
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
                            perRowActions={() => null}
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
                            perRowActions={() => null}
                            extraColumns={(entry) => entry.source ? (
                                <Tag color="cyan">{entry.source}</Tag>
                            ) : null}
                        />
                    </Tabs.TabPane>
                </Tabs>
            </Card>

            <Tabs activeKey={filter} onChange={setFilter}>
                <TabPane tab={t('crawlPage.tabAll')} key="all" />
                <TabPane tab={t('crawlPage.tabRunning')} key="running" />
                <TabPane tab={t('crawlPage.tabQueued')} key="queued" />
                <TabPane tab={t('crawlPage.tabFinished')} key="finished" />
                <TabPane tab={t('crawlPage.tabFailed')} key="failed" />
                <TabPane tab={t('crawlPage.tabPaused')} key="paused" />
            </Tabs>

            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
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

            {/* ---- Scan settings drawer ---- */}
            <Drawer
                title={t('crawlPage.autodiscSettings')}
                open={settingsDrawer}
                onClose={() => setSettingsDrawer(false)}
                width={420}
                extra={
                    <Space>
                        <Button onClick={() => setSettingsDrawer(false)}>{t('common.cancel')}</Button>
                        <Button type="primary" onClick={saveProbeSettings}>
                            {t('common.save')}
                        </Button>
                    </Space>
                }
            >
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                    <Space>
                        <Switch
                            checked={probeSettings.https}
                            onChange={(v) => setProbeSettings(s => ({ ...s, https: v }))}
                        />
                        <Text>autodiscovery.lanProbe.https</Text>
                    </Space>
                    <Space>
                        <Switch
                            checked={probeSettings.vhostFuzzing}
                            onChange={(v) => setProbeSettings(s => ({ ...s, vhostFuzzing: v }))}
                        />
                        <Text>autodiscovery.lanProbe.vhostFuzzing</Text>
                    </Space>
                    <Space>
                        <Switch
                            checked={probeSettings.directoryBusting}
                            onChange={(v) => setProbeSettings(s => ({ ...s, directoryBusting: v }))}
                        />
                        <Text>autodiscovery.lanProbe.directoryBusting</Text>
                    </Space>
                    <Space>
                        <Switch
                            checked={probeSettings.linkHarvesting}
                            onChange={(v) => setProbeSettings(s => ({ ...s, linkHarvesting: v }))}
                        />
                        <Text>autodiscovery.lanProbe.linkHarvesting</Text>
                    </Space>
                    <Space>
                        <Switch
                            checked={probeSettings.autoQueue}
                            onChange={(v) => setProbeSettings(s => ({ ...s, autoQueue: v }))}
                        />
                        <Text>{t('crawlPage.autodiscAutoQueue')}</Text>
                    </Space>
                    <InputNumber
                        style={{ width: '100%' }}
                        addonBefore={t('crawlPage.autodiscScanDepth')}
                        min={0}
                        max={10}
                        value={probeSettings.crawlDepth}
                        onChange={(v) => setProbeSettings(s => ({ ...s, crawlDepth: v || 0 }))}
                    />
                    <InputNumber
                        style={{ width: '100%' }}
                        addonBefore={t('crawlPage.autodiscMaxPerHost')}
                        min={1}
                        max={10000}
                        value={probeSettings.maxPagesPerHost}
                        onChange={(v) => setProbeSettings(s => ({ ...s, maxPagesPerHost: v || 200 }))}
                    />
                    <Input
                        addonBefore="Ports"
                        value={probeSettings.ports}
                        onChange={(e) => setProbeSettings(s => ({ ...s, ports: e.target.value }))}
                        placeholder="80,443,8080,8000,..."
                    />
                </Space>
            </Drawer>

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
                        <Button
                            size="small"
                            icon={<ReloadOutlined />}
                            onClick={() => { loadFrontierStats(); loadFrontierQueue(); }}
                        >
                            {t('common.refresh')}
                        </Button>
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

            {/* ============================================================
                LAN Segments — auto-discovered network ranges
                ============================================================ */}
            <Card
                size="small"
                style={{ marginTop: 16 }}
                title={
                    <Space>
                        <WifiOutlined />
                        <Text strong>{t('crawlPage.lanSegmentsTitle')}</Text>
                        <Tag>{lanSegments.length} {t('crawlPage.lanSegmentsCount')}</Tag>
                    </Space>
                }
                extra={
                    <Space>
                        <Button
                            size="small"
                            icon={<CompassOutlined />}
                            loading={discoverBusy}
                            onClick={onDiscoverSegments}
                        >
                            {t('crawlPage.lanSegmentsDiscover')}
                        </Button>
                        <Button
                            size="small"
                            icon={<ReloadOutlined />}
                            onClick={loadLanSegments}
                            loading={lanSegmentsLoading}
                        >
                            {t('common.refresh')}
                        </Button>
                    </Space>
                }
            >
                {/* Add segment form */}
                <Space style={{ marginBottom: 12 }} wrap>
                    <Input
                        size="small"
                        style={{ width: 160 }}
                        placeholder={t('crawlPage.lanSegmentPrefixPlaceholder')}
                        value={newSegment.prefix}
                        onChange={(e) => setNewSegment(s => ({ ...s, prefix: e.target.value }))}
                    />
                    <InputNumber
                        size="small"
                        min={8}
                        max={32}
                        value={newSegment.cidr}
                        onChange={(v) => setNewSegment(s => ({ ...s, cidr: v || 24 }))}
                        addonBefore="/"
                    />
                    <Input
                        size="small"
                        style={{ width: 200 }}
                        placeholder={t('crawlPage.lanSegmentNotesPlaceholder')}
                        value={newSegment.notes}
                        onChange={(e) => setNewSegment(s => ({ ...s, notes: e.target.value }))}
                    />
                    <Button
                        size="small"
                        type="primary"
                        icon={<PlusOutlined />}
                        loading={addSegmentBusy}
                        onClick={onAddSegment}
                    >
                        {t('crawlPage.lanSegmentAdd')}
                    </Button>
                </Space>
                <Table
                    size="small"
                    loading={lanSegmentsLoading}
                    dataSource={lanSegments}
                    rowKey="id"
                    pagination={false}
                    columns={[
                        {
                            title: t('crawlPage.lanSegmentColPrefix'),
                            key: 'prefix',
                            render: (_, row) => (
                                <Text code>{row.prefix}.0/{row.cidr}</Text>
                            )
                        },
                        {
                            title: t('crawlPage.lanSegmentColSource'),
                            dataIndex: 'source',
                            key: 'source',
                            width: 110,
                            render: (src) => src ? <Tag color="blue">{src}</Tag> : '-'
                        },
                        {
                            title: t('crawlPage.lanSegmentColEnabled'),
                            dataIndex: 'enabled',
                            key: 'enabled',
                            width: 80,
                            render: (enabled, row) => (
                                <Switch
                                    size="small"
                                    checked={!!enabled}
                                    onChange={(v) => onToggleSegment(row.id, v)}
                                />
                            )
                        },
                        {
                            title: t('crawlPage.lanSegmentColHosts'),
                            dataIndex: 'host_count',
                            key: 'host_count',
                            width: 80
                        },
                        {
                            title: t('crawlPage.lanSegmentColLastScan'),
                            dataIndex: 'last_scanned_at',
                            key: 'last_scanned_at',
                            width: 130,
                            render: (ts) => ts ? dayjs(ts).format('MM-DD HH:mm:ss') : t('crawlPage.lanSegmentNever')
                        },
                        {
                            title: t('crawlPage.lanSegmentColNotes'),
                            dataIndex: 'notes',
                            key: 'notes',
                            ellipsis: true,
                            render: (notes) => notes || '-'
                        },
                        {
                            title: t('crawlPage.lanSegmentColActions'),
                            key: 'actions',
                            width: 140,
                            render: (_, row) => (
                                <Space>
                                    <Tooltip title={t('crawlPage.lanSegmentScanNow')}>
                                        <Button
                                            size="small"
                                            icon={<ScanOutlined />}
                                            loading={!!scanSegmentBusy[row.id]}
                                            onClick={() => onScanSegment(row.id)}
                                        />
                                    </Tooltip>
                                    <Popconfirm
                                        title={t('crawlPage.lanSegmentDeleteConfirm')}
                                        onConfirm={() => onDeleteSegment(row.id)}
                                    >
                                        <Button size="small" danger icon={<DeleteOutlined />} />
                                    </Popconfirm>
                                </Space>
                            )
                        }
                    ]}
                />
            </Card>

            {/* ============================================================
                LAN Hosts — known live hosts (persistent)
                ============================================================ */}
            <Card
                size="small"
                style={{ marginTop: 16 }}
                title={
                    <Space>
                        <DatabaseOutlined />
                        <Text strong>{t('crawlPage.lanHostsTitle')}</Text>
                        <Tag>{lanHosts.total || 0} {t('crawlPage.lanHostsCount')}</Tag>
                    </Space>
                }
                extra={
                    <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        onClick={loadLanHosts}
                        loading={lanHostsLoading}
                    >
                        {t('common.refresh')}
                    </Button>
                }
            >
                <Table
                    size="small"
                    loading={lanHostsLoading}
                    dataSource={lanHosts.rows || []}
                    rowKey={(r) => `${r.ip}:${r.port}`}
                    pagination={{
                        current: Math.floor(lanHostsOffset / 100) + 1,
                        pageSize: 100,
                        total: lanHosts.total || 0,
                        onChange: (page) => setLanHostsOffset((page - 1) * 100),
                        showSizeChanger: false,
                        showTotal: (total) => `${total} ${t('crawlPage.lanHostsCount')}`
                    }}
                    columns={[
                        {
                            title: t('crawlPage.lanHostColIp'),
                            dataIndex: 'ip',
                            key: 'ip',
                            width: 140,
                            render: (ip) => <Text code>{ip}</Text>
                        },
                        {
                            title: t('crawlPage.lanHostColPort'),
                            dataIndex: 'port',
                            key: 'port',
                            width: 70
                        },
                        {
                            title: t('crawlPage.lanHostColScheme'),
                            dataIndex: 'scheme',
                            key: 'scheme',
                            width: 80,
                            render: (scheme) => scheme ? <Tag>{scheme}</Tag> : '-'
                        },
                        {
                            title: t('crawlPage.lanHostColTitle'),
                            dataIndex: 'title',
                            key: 'title',
                            ellipsis: true,
                            render: (title, row) => title ? (
                                <a href={`${row.scheme || 'http'}://${row.ip}:${row.port}`} target="_blank" rel="noreferrer">
                                    {title}
                                </a>
                            ) : '-'
                        },
                        {
                            title: t('crawlPage.lanHostColServer'),
                            dataIndex: 'server',
                            key: 'server',
                            width: 120,
                            ellipsis: true,
                            render: (server) => server || '-'
                        },
                        {
                            title: t('crawlPage.lanHostColLastSeen'),
                            dataIndex: 'last_seen',
                            key: 'last_seen',
                            width: 130,
                            render: (ts) => ts ? dayjs(ts).format('MM-DD HH:mm:ss') : '-'
                        },
                        {
                            title: t('crawlPage.lanHostColLatency'),
                            dataIndex: 'latency_ms',
                            key: 'latency_ms',
                            width: 90,
                            render: (ms) => ms != null ? `${ms}ms` : '-'
                        },
                        {
                            title: t('crawlPage.lanHostColActions'),
                            key: 'actions',
                            width: 100,
                            render: (_, row) => (
                                <Popconfirm
                                    title={t('crawlPage.lanHostDeleteConfirm')}
                                    onConfirm={() => onDeleteHost(row.ip, row.port)}
                                >
                                    <Button size="small" danger icon={<DeleteOutlined />} />
                                </Popconfirm>
                            )
                        }
                    ]}
                />
            </Card>
        </div>
    );
}
