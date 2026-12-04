// src/pages/crawl/useCrawlConsole.jsx
// 爬取控制台的全部状态、加载器与轮询逻辑，从 CrawlPage 组件体原样搬出。
// 行为与拆分前完全一致；唯一的变化是它现在返回一个对象而不是渲染 JSX。
import { useState, useEffect, useRef } from 'react';
import { Button, Form, Modal, Progress, Space, Tag, Tooltip, message } from 'antd';
import { DeleteOutlined, EyeOutlined, PauseOutlined, PlayCircleOutlined, ReloadOutlined, StopOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { STATUS_COLORS, Text, formatIdleSeconds, statusLabel } from './shared.jsx';
import { autodiscoveryApi, crawlApi, frontierApi, lanApi, recrawlApi, systemApi } from '../../services/api.js';
import dayjs from 'dayjs';
import { useTranslation } from '../../hooks/useTranslation.js';

// Refusal codes from the active-probe gate, in both the shape the route
// answers ({ error: code }) and the shape the in-process scan returns
// ({ skipped: true, reason: code }). One table because they are one
// decision made in two places, and a code added to one of them must not
// silently fall back to showing the raw string to a user.
const SKIP_REASON_KEYS = {
    scan_not_authorized: 'crawlPage.refusedNotAuthorized',
    range_not_permitted: 'crawlPage.refusedPublicRange',
    range_too_large: 'crawlPage.refusedRangeTooLarge',
    too_many_ports: 'crawlPage.tooManyPorts'
};

export function useCrawlConsole(section = 'tasks') {
    const { t } = useTranslation();
    const [form] = Form.useForm();
    const [crawls, setCrawls] = useState([]);
    const [stats, setStats] = useState(null);
    // `loading` now tracks only the crawl-list request; `statsLoading` tracks
    // the slower stats/control round trips. The table used to be gated on a
    // Promise.all of all three, so the ~2M-row frontier scan behind
    // crawlApi.stats kept the whole table spinning even after the rows had
    // arrived. Splitting the flags lets the table render first.
    const [loading, setLoading] = useState(false);
    const [statsLoading, setStatsLoading] = useState(false);
    // In-flight guards for the auto-pollers. A tick that fires while the
    // previous round is still on the wire is skipped instead of stacked --
    // unbounded overlap on SQLite/WAL is what made the console a permanent
    // spinner. User-initiated actions call the same loaders with force
    // (the default), so a deliberate refresh is never dropped.
    const loadBusy = useRef(false);
    const frontierStatsBusy = useRef(false);
    const ipOverviewBusy = useRef(false);
    const autodiscBusy = useRef(false);
    const discoveredBusy = useRef(false);
    // Spans all nine loaders below, so it needs its own flag -- the
    // table's `loading` only tracks load() and would leave the button
    // lit while the other eight panels were still in flight.
    const [refreshingAll, setRefreshingAll] = useState(false);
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

    // ---- IP overview tab state ----
    // The aggregated view of which addresses the crawler has reached.
    // Loaded lazily-ish on a 20s poll (the data moves at crawl speed, not
    // interaction speed), and refreshed on demand from the panel's button.
    const [ipOverview, setIpOverview] = useState(null);
    const [ipOverviewLoading, setIpOverviewLoading] = useState(false);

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

    // ---- Site registry state ----
    // Sites are the scheduling unit, so this table is how the user tells
    // "throttled, working as designed" apart from "broken". Deliberately
    // kept separate from the frontier queue view: a throttled site can
    // have a full queue and still produce no traffic this round.
    const [sites, setSites] = useState({ sites: [], stats: null, round: 0 });
    const [sitesOffset, setSitesOffset] = useState(0);
    const [sitesSort, setSitesSort] = useState('starved');
    const [sitesLoading, setSitesLoading] = useState(false);
    // Per-site spinner for "Crawl now". A plain boolean would light up
    // every row as soon as one of them was clicked.
    const [crawlingHosts, setCrawlingHosts] = useState({});
    // Selected hosts for the bulk bar. Host strings, not row objects, so a
    // selection survives a re-sort and a re-page of the same table.
    const [siteSelection, setSiteSelection] = useState([]);
    // Which bulk action is in flight, so its button alone shows the
    // spinner and the other stays clickable.
    const [bulkBusy, setBulkBusy] = useState(null);

    // ---- Content refresh state ----
    // Mirrors POST /api/recrawl/run: scope picks *which* finished rows
    // are eligible, mode picks how strict that eligibility is, and limit
    // caps how many one run may re-queue. `preview` caches the last
    // dry-run answer so the counts can be shown before anything moves.
    const [refreshScope, setRefreshScope] = useState('all-stale');
    const [refreshMode, setRefreshMode] = useState('stale');
    const [refreshLimit, setRefreshLimit] = useState(500);
    const [refreshHost, setRefreshHost] = useState(null);
    const [refreshCrawl, setRefreshCrawl] = useState(null);
    const [refreshHosts, setRefreshHosts] = useState([]);
    const [refreshHostsLoading, setRefreshHostsLoading] = useState(false);
    const [refreshBusy, setRefreshBusy] = useState(false);
    const [refreshPreview, setRefreshPreview] = useState(null);

    // ---- Refresh schedule state ----
    // The one-shot refresh above needs the button pressed; these are the
    // same scope/mode/limit saved under a cron expression and fired by the
    // backend tick, so the job survives a restart and runs whether or not
    // the app happens to be open. `schedulePreview` caches each saved
    // job's dry-run count, keyed by id.
    const [schedules, setSchedules] = useState([]);
    const [schedulesLoading, setSchedulesLoading] = useState(false);
    const [scheduleBusy, setScheduleBusy] = useState({});
    const [schedulePreview, setSchedulePreview] = useState({});
    // null = closed, { id } = editing an existing job, {} = creating one.
    const [scheduleModal, setScheduleModal] = useState(null);
    const [scheduleForm, setScheduleForm] = useState(null);
    const [scheduleSaving, setScheduleSaving] = useState(false);
    // { valid, error, description, nextRunAt } for the expression as typed.
    const [cronCheck, setCronCheck] = useState(null);
    const cronTimer = useRef(null);
    // Monotonic ticket for the in-flight cron validation. The timer stops
    // an older request from starting, but not one already on the wire.
    const cronSeq = useRef(0);

    const loadDataInfo = async () => {
        try {
            const r = await systemApi.dataInfo();
            setDataInfo(r.data);
        } catch (_) { /* ignore — the banner still prints the path */ }
    };

    const loadAutodiscovery = async ({ force } = {}) => {
        if (autodiscBusy.current && !force) return;
        autodiscBusy.current = true;
        setAutodiscLoading(true);
        try {
            const r = await autodiscoveryApi.status();
            setAutodisc(r.data);
        } catch (_) { /* ignore */ }
        setAutodiscLoading(false);
        autodiscBusy.current = false;
    };

    // ---- Site registry loader ----
    const loadSites = async () => {
        setSitesLoading(true);
        try {
            const r = await autodiscoveryApi.sites({ limit: 50, offset: sitesOffset, sort: sitesSort });
            setSites(r.data);
        } catch (_) { /* ignore */ }
        setSitesLoading(false);
    };

    // ---- Site actions (one host or a whole selection) ----
    // Both endpoints take a host or a list and answer with the same
    // per-host `results` plus an `aggregate`, so the row button and the
    // selection bar share one code path and one set of messages. A
    // partial failure is a warning rather than an error: 49 of 50 sites
    // being reset is a success the user should see, not a failure that
    // hides the 49 behind a red toast.
    const reportSiteAction = (d, okText) => {
        const a = d?.aggregate || {};
        if (a.capped) {
            message.warning(t('crawlPage.autodiscSitesBulkCapped', { sites: a.capped, count: a.rearmed || 0 }));
        } else if (a.failed) {
            message.warning(t('crawlPage.autodiscSitesPartial', { ok: a.ok, failed: a.failed }));
        } else {
            message.success(okText);
        }
    };

    const onResetSite = async (arg) => {
        const many = Array.isArray(arg);
        if (many) setBulkBusy('reset');
        try {
            const r = await autodiscoveryApi.resetSite(arg);
            reportSiteAction(
                r.data,
                many
                    ? t('crawlPage.autodiscSitesBulkResetOk', { sites: r.data?.aggregate?.ok || 0 })
                    : t('crawlPage.autodiscSitesResetOk')
            );
            if (many) setSiteSelection([]);
            await Promise.all([loadSites(), loadAutodiscovery()]);
        } catch (e) {
            message.error(t('crawlPage.autodiscSitesResetFail') + ': ' + (e.response?.data?.error || e.message));
        }
        if (many) setBulkBusy(null);
    };

    // Start one site right now. The server picks which of the three
    // underlying operations this site needs (un-throttle it / queue its
    // root / re-arm what it already fetched) — the row only says "now".
    const onCrawlSiteNow = async (arg) => {
        const many = Array.isArray(arg);
        if (many) setBulkBusy('crawl');
        else setCrawlingHosts((m) => ({ ...m, [arg]: true }));
        try {
            const r = await autodiscoveryApi.crawlNow(arg);
            const a = r.data?.aggregate || {};
            if (many && !a.capped && !a.failed) {
                message.success(t('crawlPage.autodiscSitesBulkCrawlOk', { sites: a.ok || 0, count: a.rearmed || 0 }));
            } else {
                reportSiteAction(
                    r.data,
                    t('crawlPage.autodiscSitesCrawlOk', { host: arg, count: a.rearmed || 0 })
                );
            }
            if (many) setSiteSelection([]);
            // The budget column, the round counter and the queue counts
            // all move when a site is re-armed, so refresh the three
            // panels that display them.
            await Promise.all([loadSites(), loadAutodiscovery(), loadFrontierStats()]);
        } catch (e) {
            message.error(t('crawlPage.autodiscSitesCrawlFail') + ': ' + (e.response?.data?.error || e.message));
        }
        if (many) setBulkBusy(null);
        else setCrawlingHosts((m) => ({ ...m, [arg]: false }));
    };

    // ---- Content refresh ----
    // Resolve the current scope into what the API expects, or explain
    // which picker is still empty. Returns null when it cannot proceed,
    // so both the preview and the run share one guard.
    const refreshTarget = () => {
        if (refreshScope === 'host') {
            if (!refreshHost) { message.warning(t('crawlPage.recrawlPickHost')); return null; }
            return { scope: 'host', scopeValue: refreshHost };
        }
        if (refreshScope === 'crawl') {
            if (refreshCrawl == null) { message.warning(t('crawlPage.recrawlPickCrawl')); return null; }
            return { scope: 'crawl', scopeValue: refreshCrawl };
        }
        return { scope: 'all-stale', scopeValue: null };
    };

    // Fetched the first time the user reaches for the site picker, not
    // on mount — several hundred host rows nobody has looked at yet is a
    // request this page has no reason to make. No server-side search:
    // the Select filters what it was given, and the endpoint already
    // orders by URL count so the hosts worth naming come first.
    const loadRefreshHosts = async () => {
        setRefreshHostsLoading(true);
        try {
            const r = await recrawlApi.hosts({ limit: 500 });
            setRefreshHosts(r.data?.hosts || []);
        } catch (_) { /* ignore — the picker just stays empty */ }
        setRefreshHostsLoading(false);
    };

    // Every knob invalidates the previous preview: those numbers
    // described a different query, and leaving them on screen next to
    // new settings would be a lie rather than a stale cache.
    const onRefreshScopeChange = (v) => {
        setRefreshScope(v);
        setRefreshPreview(null);
        if (v === 'host' && !refreshHosts.length) loadRefreshHosts();
    };

    const onRefreshPreview = async () => {
        const target = refreshTarget();
        if (!target) return;
        setRefreshBusy(true);
        try {
            const r = await recrawlApi.run({ ...target, mode: refreshMode, limit: refreshLimit, dryRun: true });
            setRefreshPreview(r.data || null);
        } catch (e) {
            message.error(t('crawlPage.recrawlFail') + ': ' + (e.response?.data?.error || e.message));
        }
        setRefreshBusy(false);
    };

    const onRefreshRun = async () => {
        const target = refreshTarget();
        if (!target) return;
        setRefreshBusy(true);
        try {
            const r = await recrawlApi.run({ ...target, mode: refreshMode, limit: refreshLimit });
            const d = r.data || {};
            if (!d.changed) {
                message.info(t('crawlPage.recrawlNoMatch'));
            } else if (d.capped) {
                message.warning(t('crawlPage.recrawlDoneCapped', { count: d.changed, limit: d.limit }));
            } else {
                message.success(t('crawlPage.recrawlDone', { count: d.changed }));
            }
            // The preview described the state this run just consumed, so
            // drop it instead of leaving numbers that no longer hold.
            setRefreshPreview(null);
            loadFrontierStats();
        } catch (e) {
            message.error(t('crawlPage.recrawlFail') + ': ' + (e.response?.data?.error || e.message));
        }
        setRefreshBusy(false);
    };

    // ---- Refresh schedules (the "same thing, every night" part) ----
    // The one-shot above needs a button press. A saved schedule is the
    // same scope/mode/limit under a cron expression, fired by the
    // backend's own 60s tick — so the job runs whether or not this window
    // is open, and next_run_at lives in SQLite rather than in a renderer
    // timer that dies with the process.
    const loadSchedules = async () => {
        setSchedulesLoading(true);
        try {
            const r = await recrawlApi.schedules();
            setSchedules(r.data?.schedules || []);
        } catch (_) { /* ignore */ }
        setSchedulesLoading(false);
    };

    // Re-validate the expression as it is typed. Debounced because the
    // editor fires it on every keystroke, and guarded by a sequence number
    // because a slow reply for an expression the field has already moved
    // past would paint its verdict over the current one. Only the newest
    // request is allowed to write.
    const onScheduleCronChange = (expr) => {
        setScheduleForm((f) => (f ? { ...f, cronExpr: expr } : f));
        setCronCheck(null);
        if (cronTimer.current) clearTimeout(cronTimer.current);
        const trimmed = (expr || '').trim();
        if (!trimmed) return;
        const seq = ++cronSeq.current;
        cronTimer.current = setTimeout(async () => {
            try {
                const r = await recrawlApi.validateCron(trimmed);
                if (seq === cronSeq.current) setCronCheck(r.data || null);
            } catch (_) { /* ignore — Save reports the real error */ }
        }, 400);
    };

    // Creating a schedule starts from whatever the one-shot above is
    // already set to, because "this, but every night" is what almost every
    // schedule is, and pre-filling answers it without retyping six fields.
    const openScheduleModal = (s) => {
        if (cronTimer.current) clearTimeout(cronTimer.current);
        setScheduleForm(s ? {
            name: s.name,
            cronExpr: s.cron_expr,
            scope: s.scope_type,
            scopeValue: s.scope_value,
            mode: s.recrawl_mode,
            priorityBoost: s.priority_boost,
            maxRows: s.max_rows,
            enabled: !!s.enabled
        } : {
            name: '',
            cronExpr: '0 3 * * *',
            scope: refreshScope,
            scopeValue: refreshScope === 'host' ? refreshHost : (refreshScope === 'crawl' ? refreshCrawl : null),
            mode: refreshMode,
            priorityBoost: 20,
            maxRows: refreshLimit || 2000,
            enabled: true
        });
        setCronCheck(null);
        setScheduleModal(s ? { id: s.id } : {});
        // A host scope needs the host list; asking for it here means the
        // picker is populated on the modal's first render rather than
        // after the user opens a dropdown and waits.
        if (!s && refreshScope === 'host' && !refreshHosts.length) loadRefreshHosts();
    };

    const onScheduleScopeChange = (v) => {
        setScheduleForm((f) => (f ? {
            ...f,
            scope: v,
            // Dropping the value with the scope: leaving a host behind on
            // an 'all-stale' job would save a filter nobody can see.
            scopeValue: v === 'all-stale' ? null : f.scopeValue
        } : f));
        if (v === 'host' && !refreshHosts.length) loadRefreshHosts();
    };

    const onScheduleSave = async () => {
        const f = scheduleForm;
        if (!f) return;
        const payload = {
            name: (f.name || '').trim(),
            cronExpr: (f.cronExpr || '').trim(),
            scope: f.scope,
            scopeValue: (f.scopeValue === '' || f.scopeValue === undefined) ? null : f.scopeValue,
            mode: f.mode,
            // 0 is meaningful here, not "unset": the scheduler treats it as
            // uncapped, so it must survive the round trip.
            priorityBoost: Number(f.priorityBoost) || 0,
            maxRows: Number(f.maxRows) || 0,
            enabled: !!f.enabled
        };
        setScheduleSaving(true);
        try {
            if (scheduleModal?.id) {
                await recrawlApi.updateSchedule(scheduleModal.id, payload);
            } else {
                // Name is UNIQUE server-side, so this is an upsert: saving
                // over an existing name replaces that job instead of
                // leaving two that fire in lockstep forever.
                await recrawlApi.createSchedule(payload);
            }
            message.success(t('crawlPage.recrawlSchedulesSaved'));
            setScheduleModal(null);
            loadSchedules();
        } catch (e) {
            message.error(t('crawlPage.recrawlSchedulesSaveFail') + ': ' + (e.response?.data?.error || e.message));
        }
        setScheduleSaving(false);
    };

    // Two tiny renderers the schedule list and the editor both need. A
    // crawl scope stores an id and the name lives in the crawls list the
    // page already loaded — showing "#3" when the user named the crawl
    // "Docs nightly" would make two different jobs look identical.
    const scheduleScopeLabel = (s) => {
        if (s.scope_type === 'host') return `${t('crawlPage.recrawlScopeHost')}: ${s.scope_value}`;
        if (s.scope_type === 'crawl') {
            const c = (crawls || []).find((x) => x.id === s.scope_value);
            return `${t('crawlPage.recrawlScopeCrawl')}: ${c ? (c.name || c.baseUrl || `#${s.scope_value}`) : `#${s.scope_value}`}`;
        }
        return t('crawlPage.recrawlScopeAll');
    };

    const scheduleModeLabel = (s) => (s.recrawl_mode === 'all'
        ? t('crawlPage.recrawlModeAll')
        : t('crawlPage.recrawlModeStale'));

    const onScheduleToggle = async (s, enabled) => {
        setScheduleBusy((b) => ({ ...b, [s.id]: true }));
        try {
            // Enabled is the only field sent: _validate() falls back to the
            // stored values for everything absent, so a partial patch does
            // not need the form's copy of the job to be in sync.
            await recrawlApi.updateSchedule(s.id, { enabled });
            loadSchedules();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setScheduleBusy((b) => ({ ...b, [s.id]: false }));
    };

    const onScheduleDelete = async (s) => {
        setScheduleBusy((b) => ({ ...b, [s.id]: true }));
        try {
            await recrawlApi.deleteSchedule(s.id);
            message.success(t('crawlPage.recrawlSchedulesDeleted'));
            loadSchedules();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setScheduleBusy((b) => ({ ...b, [s.id]: false }));
    };

    const onScheduleRunNow = async (s) => {
        setScheduleBusy((b) => ({ ...b, [s.id]: true }));
        try {
            const r = await recrawlApi.runScheduleNow(s.id);
            const d = r.data || {};
            if (d.error) {
                message.error(d.error);
            } else if (!d.changed) {
                message.info(t('crawlPage.recrawlNoMatch'));
            } else {
                message.success(t('crawlPage.recrawlSchedulesRunOk', { count: d.changed }));
            }
            loadSchedules();
            loadFrontierStats();
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setScheduleBusy((b) => ({ ...b, [s.id]: false }));
    };

    // Read-only dry run of a saved job, kept per id so two jobs can both
    // have their number on screen. Deliberately on demand rather than
    // automatic: each call is a full COUNT over the frontier, and doing
    // that for every job on every list load would make the list slower
    // than the work it describes.
    const onSchedulePreview = async (s) => {
        setScheduleBusy((b) => ({ ...b, [s.id]: true }));
        try {
            const r = await recrawlApi.previewSchedule(s.id);
            setSchedulePreview((p) => ({ ...p, [s.id]: r.data || null }));
        } catch (e) {
            message.error(e.response?.data?.error || e.message);
        }
        setScheduleBusy((b) => ({ ...b, [s.id]: false }));
    };

    // ---- Frontier loaders ----
    const loadFrontierStats = async ({ force } = {}) => {
        if (frontierStatsBusy.current && !force) return;
        frontierStatsBusy.current = true;
        try {
            const r = await frontierApi.stats();
            setFrontierStats(r.data);
        } catch (_) { /* ignore */ }
        frontierStatsBusy.current = false;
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
    const loadIpOverview = async ({ force, hosts = true } = {}) => {
        if (ipOverviewBusy.current && !force) return;
        ipOverviewBusy.current = true;
        setIpOverviewLoading(true);
        try {
            const r = await crawlApi.ipOverview({ limit: 200, hosts });
            const data = r.data;
            if (hosts) {
                setIpOverview(data);
            } else {
                // Light poll (?hosts=0) skips the expensive per-IP name list;
                // carry the names forward from the last full load so the
                // host-list column does not blink out between refreshes.
                setIpOverview((prev) => {
                    if (!prev) return data;
                    const names = new Map((prev.public || []).map(p => [p.ip, p.hosts]));
                    return {
                        ...data,
                        public: (data.public || []).map(p => ({ ...p, hosts: names.get(p.ip) || [] }))
                    };
                });
            }
        } catch (_) { /* ignore */ }
        setIpOverviewLoading(false);
        ipOverviewBusy.current = false;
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
            await lanApi.scanSegment(id);
            // The route answers as soon as the probe is handed to the
            // background scan; it reports no hosts because none have been
            // seen yet. Claiming a count here was always a lie -- it printed
            // zero no matter what the segment contained. The autodiscovery
            // poll picks up progress from here.
            message.success(t('crawlPage.lanSegmentScanStarted'), 5);
            loadAutodiscovery();
        } catch (e) {
            // A declined probe must read as a refusal, not as a failure to
            // reach the server: the fix is in the LAN authorisation card, and
            // the card has to be re-read so the user sees it is off.
            const code = e.response?.data?.error;
            const key = SKIP_REASON_KEYS[code];
            message.error(key ? t(key) : (code || e.message), 8);
            if (code === 'scan_not_authorized') loadSafety();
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

    // Header data is needed no matter which panel is open, so it loads once
    // at boot. Everything else is fetched by the section-driven effects
    // below, so entering the page fires a couple of small requests instead
    // of the eight that used to land on the backend all at once.
    useEffect(() => {
        loadDataInfo();
    }, []);

    // ---- Section-driven lazy loading + polling ----
    // Only the active panel fetches, and only its own pollers are armed.
    // Leaving a section clears its interval, so the five panels no longer
    // each keep a background timer (and a SQLite read) alive at the same
    // time. Every auto-poll passes force:false so an overlapping tick is
    // skipped rather than stacked on a slow backend.
    //
    // tasks: crawl list + frontier counters (+ the queue table below).
    useEffect(() => {
        if (section !== 'tasks') return;
        load({ force: false });
        loadFrontierStats({ force: false });
        // 8s for the list, 15s for the heavier frontier counters: the
        // backend caches stats for a few seconds, so polling them faster
        // just re-reads the same cached object and re-scans the frontier.
        const tList = setInterval(() => load({ force: false }), 8000);
        const tStats = setInterval(() => loadFrontierStats({ force: false }), 15000);
        return () => { clearInterval(tList); clearInterval(tStats); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section, filter]);

    // Reload the frontier queue whenever the state filter or offset changes
    // -- but only while the tasks panel that renders it is open.
    useEffect(() => {
        if (section !== 'tasks') return;
        loadFrontierQueue();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section, frontierQueueState, frontierQueueOffset]);

    // explore: auto-discovery status, site registry, discovered URLs.
    useEffect(() => {
        if (section !== 'explore') return;
        loadAutodiscovery({ force: false });
        loadSites();
        loadDiscovered({ force: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section]);

    // Site table paging/sorting, only while the explore panel shows it.
    // Separate from the frontier queue effect on purpose -- different
    // endpoint, different row set.
    useEffect(() => {
        if (section !== 'explore') return;
        loadSites();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section, sitesOffset, sitesSort]);

    // Auto-refresh the auto-discovery status so the user can watch the
    // in-flight tick. While a manual LAN scan is running we poll faster
    // (2s) so the progress bar / found-host list stay responsive, and a
    // scan is worth following even after switching panels -- so the fast
    // poll is not gated by section, but the idle 30s poll is explore-only.
    useEffect(() => {
        if (section !== 'explore' && !lanScanRunning) return;
        const ms = lanScanRunning ? 2000 : 30000;
        const t = setInterval(() => loadAutodiscovery({ force: false }), ms);
        return () => clearInterval(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section, lanScanRunning]);

    // lan: segment registry + discovered host list. Loaded on entering the
    // panel, not polled -- they change on user action, not on a timer.
    useEffect(() => {
        if (section !== 'lan') return;
        loadLanSegments();
        loadLanHosts();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section]);

    // schedule: saved refresh jobs, loaded on entering the panel. A saved
    // schedule fires on the backend regardless, so this is just to show it.
    useEffect(() => {
        if (section !== 'schedule') return;
        loadSchedules();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section]);

    // ip: aggregated IP overview. Moves at crawl speed, so a 20s poll while
    // the panel is open (the backend caches it); the first load fires on
    // entering the section rather than at boot, keeping the default page
    // light -- it used to be one of the eight requests fired unconditionally.
    useEffect(() => {
        if (section !== 'ip') return;
        loadIpOverview({ force: false });
        const t = setInterval(() => loadIpOverview({ force: false, hosts: false }), 20000);
        return () => clearInterval(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [section]);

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
            await loadSites();
        } catch (e) {
            message.error(t('crawlPage.autodiscTriggerFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setAutodiscRunning(false);
    };

    // Operator pause / resume for the background scheduler. Distinct from
    // onAutodiscRun (a one-shot manual tick): pausing stops the hourly
    // auto-fire but keeps the setInterval armed so resume is instant.
    const onAutodiscPause = async () => {
        try {
            await autodiscoveryApi.pause();
            message.success(t('crawlPage.autodiscPaused'));
            await loadAutodiscovery();
        } catch (e) {
            message.error(t('crawlPage.autodiscPauseFailed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const onAutodiscResume = async () => {
        try {
            await autodiscoveryApi.resume();
            message.success(t('crawlPage.autodiscResumed'));
            await loadAutodiscovery();
        } catch (e) {
            message.error(t('crawlPage.autodiscResumeFailed') + ': ' + (e.response?.data?.error || e.message));
        }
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

    // Timestamp of the manual scan we launched, 0 when none is in flight.
    // Set only after the POST is accepted, and read by the completion
    // effect below. Kept in a ref because it must survive re-renders
    // without itself causing one.
    const lanScanStartedAt = useRef(0);

    // The manual LAN scan is fire-and-poll now. A real pass is minutes of
    // work — 15 probe ports across a few thousand addresses at 64-way
    // concurrency — so the POST returns as soon as the pass is launched
    // and the outcome arrives through /status instead.
    //
    // Awaiting it is exactly what produced "timeout of 60000ms exceeded"
    // over a scan that was running perfectly well, and the retry after it
    // could only ever get back "a scan is already in progress": no result,
    // no way to make it move on.
    const onLanScan = async () => {
        setLanScanError('');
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
            if (data.skipped) {
                // A refusal, not a race. "another scan is running" used to be
                // the only reason this branch existed; the privacy gate added
                // the others, and reporting them all as busy would tell the
                // user to wait for something that will never start.
                const key = SKIP_REASON_KEYS[data.reason];
                const text = key ? t(key) : (data.error || t('crawlPage.autodiscLanScanning'));
                message.warning(text, 8);
                if (data.reason === 'scan_not_authorized') loadSafety();
                return;
            }
            lanScanStartedAt.current = Date.now();
            // Stays true until the completion effect sees the scan through
            // to the end — that is what keeps the poll at 2 s.
            setLanScanRunning(true);
            message.info(t('crawlPage.autodiscLanStarted'));
        } catch (e) {
            setLanScanRunning(false);
            const code = e.response?.data?.error;
            const key = SKIP_REASON_KEYS[code];
            // The 403 from the route carries the same code the in-process
            // gate uses, so one table covers both paths -- which matters,
            // because they are reached by different buttons.
            const msg = key ? t(key) : (typeof code === 'string' ? code : e.message);
            setLanScanError(msg);
            message.error(msg, 8);
            if (code === 'scan_not_authorized') loadSafety();
        }
    };

    // Collect the outcome of the scan we started. `autodisc` is a new
    // object on every poll, so this runs constantly; the pair of guards
    // makes it act exactly once, on the transition out of scanning.
    //
    // Completion is keyed on `finishedAt` rather than on "scanning just
    // went false". A pass can start and finish between two 2 s polls, and
    // a boolean flip would be missed entirely — leaving the button
    // spinning forever. `finishedAt` is stamped by the server at the
    // moment the pass ends, so it is later than anything we could have
    // seen before the click.
    useEffect(() => {
        const lan = autodisc?.lan;
        if (!lan || !lanScanStartedAt.current) return;
        if (lan.scanning) return;
        if (!lan.finishedAt || lan.finishedAt < lanScanStartedAt.current) return;
        lanScanStartedAt.current = 0;
        setLanScanRunning(false);

        if (lan.error) {
            setLanScanError(lan.error);
            message.error(lan.error);
            return;
        }
        const result = lan.result;
        if (!result) return;
        setLanScanResult({ ...result, crawlId: lan.crawlId || null });

        const found = (result.found || []).length;
        if (lan.crawlId) {
            message.success(`${t('crawlPage.autodiscLanResultQueued')} #${lan.crawlId} · ${found} ${t('crawlPage.autodiscLanHostsUnit')}`);
        } else if (found) {
            message.success(`${found} ${t('crawlPage.autodiscLanHostsUnit')}`);
        } else {
            message.info(t('crawlPage.autodiscLanNoResult'));
        }
        // Ranges that never answered are passed over, not failed. Saying
        // so stops a low count from reading as "that network is empty".
        if (result.skippedBatches) {
            message.warning(t('crawlPage.autodiscLanSkipped', { count: result.skippedBatches }));
        }
        // Tell the user when the server truncated the queue so they
        // understand why some hosts weren't probed (e.g. /16 has
        // 65k hosts but LAN_MAX_QUEUE caps the scan at 1024).
        if (result.truncated && result.totalRequested && result.total) {
            message.warning(t('crawlPage.autodiscLanTruncated', {
                scanned: result.total,
                requested: result.totalRequested
            }));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autodisc]);

    // What to render under the progress bar: this session's result if we
    // have one, otherwise the last finished pass the server still
    // remembers. Falling back keeps the outcome on screen across a
    // reload, which used to lose it outright.
    const lanShown = lanScanResult
        || (autodisc?.lan && !autodisc.lan.scanning && autodisc.lan.result
            ? { ...autodisc.lan.result, crawlId: autodisc.lan.crawlId || null }
            : null);

    // ---- Advanced discovered-URL panel ----

    const loadDiscovered = async ({ force } = {}) => {
        if (discoveredBusy.current && !force) return;
        discoveredBusy.current = true;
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
        discoveredBusy.current = false;
    };

    // Poll discovered URLs while the explore panel is open and a scan is in
    // flight so the tabs fill up incrementally. Stops with the section, so
    // leaving explore clears the 5s timer entirely.
    useEffect(() => {
        if (section !== 'explore') return;
        let stable = 0;
        let lastSig = '';
        const tick = async () => {
            await loadDiscovered({ force: false });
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
    }, [section, lanScanRunning, autodisc?.lan?.scanning]);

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
    // Single dispatcher for the shared probe-pass menu (scanToolItems).
    // Both the panel header and every host row route through here, so a
    // tool added to the menu shows up in both places for free.
    const onScanTool = (tool, entry) => {
        if (tool === 'fuzz') openVhostFuzz(entry);
        else if (tool === 'bust') openDirBust(entry);
        else if (tool === 'harvest') openHarvest(entry);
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
            const res = await autodiscoveryApi.saveConfig({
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
            // Tokens the server dropped on the floor. Saying nothing would
            // leave the user believing the list they typed is the list that
            // gets probed, which is exactly the failure this setting had
            // before it was validated.
            const warns = res.data?.warnings || [];
            if (warns.length) {
                message.warning(`${t('crawlPage.probeSettingsWarning')}: ${warns.join('; ')}`, 8);
                // Re-read the stored value so the field shows the normalised
                // list the server kept instead of what was typed.
                loadAutodiscovery();
            }
            setSettingsDrawer(false);
        } catch (e) {
            const detail = e.response?.data?.error || e.message;
            // The port ceiling is the refusal a person is most likely to hit
            // by pasting a range, and it arrives as a sentence from the
            // server; the max is what actually belongs in the dialog.
            if (typeof detail === 'string' && detail.startsWith('too_many_ports')) {
                message.error(t('crawlPage.tooManyPorts', { max: e.response?.data?.maxPorts }), 8);
            } else {
                message.error(t('crawlPage.autodiscSaveFailed') + ': ' + detail, 8);
            }
        }
    };

    const fmtBytes = (b) => {
        if (!b || b < 0) return '-';
        if (b < 1024) return `${b} B`;
        if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
        if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
        return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
    };

    // ---- Engine and LAN-probe authorisation --------------------------
    // Both are read-only mirrors of backend state: the crawler engine can
    // be stopped from another tab or by the shutdown path, and the probe
    // authorisation is a server-side config key. Showing a button whose
    // effect is decided elsewhere means polling what the server actually
    // says rather than remembering what was clicked.
    const [engine, setEngine] = useState(null);
    const [engineBusy, setEngineBusy] = useState(false);
    const [safety, setSafety] = useState(null);
    const [safetyBusy, setSafetyBusy] = useState(false);

    // Engine state is read inside load(), which already runs on the 5s task
    // poll, so it needs no loader of its own -- a second timer would only
    // make the two halves of the control bar disagree between ticks.
    const loadSafety = async () => {
        try {
            const res = await lanApi.safety();
            setSafety(res.data);
        } catch (_) { /* the LAN panel shows "unknown" rather than guessing */ }
    };

    const load = async ({ force } = {}) => {
        // The auto-poll passes force:false so a slow round blocks the next
        // tick instead of piling requests onto SQLite; explicit refreshes
        // and post-mutation reloads keep the default force and always run.
        if (loadBusy.current && !force) return;
        loadBusy.current = true;
        setLoading(true);
        setStatsLoading(true);
        // The table only needs the list, so its spinner is cleared the
        // moment that one request resolves -- the crawl-list is quick and
        // the rows can render while the heavier stats/control round trip
        // is still running against the engine card's own flag.
        try {
            const c = await crawlApi.list(filter === 'all' ? undefined : filter);
            setCrawls(c.data.crawls || []);
        } catch (_) { /* ignore */ }
        setLoading(false);
        try {
            const [s, e] = await Promise.all([
                crawlApi.stats(),
                // Engine state rides along with stats: the control bar shows
                // engine state next to per-task state, and letting the two
                // refresh on different ticks is how a UI ends up claiming a
                // stopped engine has running tasks.
                crawlApi.control()
            ]);
            setStats(s.data);
            setEngine(e.data);
        } catch (_) { /* ignore */ }
        setStatsLoading(false);
        loadBusy.current = false;
    };

    // One batch action per control-bar button, and one message reporting
    // what actually happened rather than what was attempted. A control-bar
    // click covers N tasks, so a per-task toast would bury the result; the
    // failures are summarised into one count instead.
    const runBatch = async (rows, fn, okKey) => {
        if (!rows.length) {
            // Said as its own message rather than "paused 0 tasks": the
            // button was pressed because the user expected something to
            // pause, and "nothing matched" is the answer, not a count.
            message.info(t('crawlPage.controlNothing'));
            return;
        }
        setEngineBusy(true);
        try {
            const results = await Promise.allSettled(rows.map((r) => fn(r.id)));
            const done = results.filter((r) => r.status === 'fulfilled').length;
            const failed = results.length - done;
            if (done) message.success(t(okKey, { count: done }));
            if (failed) message.warning(t('crawlPage.controlPartial', { failed }));
            await load();
        } finally {
            setEngineBusy(false);
        }
    };

    const onStartEngine = async () => {
        setEngineBusy(true);
        try {
            await crawlApi.startEngine();
            message.success(t('crawlPage.engineStarted'));
            await load();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setEngineBusy(false);
    };

    // "Start everything": make sure the worker pool runs, then lift the
    // paused tasks. Doing only one of the two would leave the button
    // half-use -- starting the pool with a list of paused rows behind it
    // looks exactly like nothing happened, and resuming rows the pool is not
    // serving does not move a counter either.
    const onStartAll = async () => {
        setEngineBusy(true);
        try {
            if (!engine?.running) await crawlApi.startEngine();
            const rows = crawls.filter((c) => c.status === 'paused');
            if (!rows.length) {
                message.success(t('crawlPage.engineStarted'));
            } else {
                const results = await Promise.allSettled(rows.map((r) => crawlApi.resume(r.id)));
                const done = results.filter((r) => r.status === 'fulfilled').length;
                if (done) message.success(t('crawlPage.allStarted', { count: done }));
                if (done < rows.length) {
                    message.warning(t('crawlPage.controlPartial', { failed: rows.length - done }));
                }
            }
            await load();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        setEngineBusy(false);
    };

    const onStopEngine = () => {
        Modal.confirm({
            title: t('crawlPage.engineStopConfirm'),
            content: t('crawlPage.engineStopConfirmHint'),
            okText: t('common.yes'),
            cancelText: t('common.no'),
            okButtonProps: { danger: true },
            onOk: async () => {
                setEngineBusy(true);
                try {
                    await crawlApi.stopEngine();
                    message.success(t('crawlPage.engineStopped'));
                    await load();
                } catch (e) {
                    message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
                }
                setEngineBusy(false);
            }
        });
    };

    const onPauseAll = () => runBatch(
        crawls.filter((c) => c.status === 'running' || c.status === 'stalled'),
        (id) => crawlApi.pause(id),
        'crawlPage.allPaused'
    );

    // Stop is not pause: it blocks the crawl id in the frontier, so the
    // rows stay queued but nothing is fetched. Confirming because a user
    // who means "pause" would have to restart every task to undo it.
    const onStopAll = () => {
        const rows = crawls.filter((c) => ['running', 'stalled', 'paused', 'queued'].includes(c.status));
        Modal.confirm({
            title: t('crawlPage.stopAllConfirm', { count: rows.length }),
            content: t('crawlPage.stopAllConfirmHint'),
            okText: t('common.yes'),
            cancelText: t('common.no'),
            okButtonProps: { danger: true },
            onOk: () => runBatch(rows, (id) => crawlApi.stop(id), 'crawlPage.allStopped')
        });
    };

    const onRestartFailed = () => runBatch(
        crawls.filter((c) => c.status === 'failed' || c.status === 'stopped'),
        // retryFailed is on: the tasks worth re-running are precisely the
        // ones that failed, and leaving their failed URLs queued for a
        // separate click would make this button half an action.
        (id) => crawlApi.restart(id, { retryFailed: true }),
        'crawlPage.allRestarted'
    );

    const onAuthorizeScan = async () => {
        setSafetyBusy(true);
        try {
            await lanApi.authorize();
            message.success(t('crawlPage.lanAuthorized'));
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        await loadSafety();
        setSafetyBusy(false);
    };

    const onRevokeScan = async () => {
        setSafetyBusy(true);
        try {
            await lanApi.revoke();
            message.success(t('crawlPage.lanRevoked'));
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
        }
        await loadSafety();
        setSafetyBusy(false);
    };

    // One button that re-reads every panel on the page. The per-card
    // refresh buttons are now icon-only, so this is the discoverable way
    // to get a clean sweep without hunting down six identical icons.
    const onRefreshAll = async () => {
        setRefreshingAll(true);
        try {
            await Promise.all([
                load(),
                loadDataInfo(),
                loadAutodiscovery(),
                loadSites(),
                loadFrontierStats(),
                loadFrontierQueue(),
                loadLanSegments(),
                loadLanHosts(),
                loadDiscovered(),
                loadSafety()
            ]);
        } finally {
            setRefreshingAll(false);
        }
    };

    // The crawl list's poll lives in the tasks section effect above, so it
    // is armed only while that panel is open.

    // Probe authorisation is a config flag, not a progress counter: it
    // changes when this operator clicks, and a poll would only add a way to
    // lose a click's result. Read once at mount, refreshed after a write and
    // by the header refresh.
    useEffect(() => {
        loadSafety();
    }, []);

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

    const onStop = (row) => {
        Modal.confirm({
            title: t('crawlPage.stopConfirm'),
            content: row?.baseUrl,
            okText: t('common.yes'),
            cancelText: t('common.no'),
            okButtonProps: { danger: true },
            onOk: async () => {
                try {
                    const res = await crawlApi.stop(row.id);
                    message.success(t('crawlPage.stoppedWithReleased', { count: res.data.released || 0 }));
                    load();
                } catch (e) {
                    message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
                }
            }
        });
    };

    // Re-run a task that is finished, failed, stopped or cancelled. The
    // backend re-arms its own frontier rows, so this is the one button that
    // works for every terminal state -- which is why the row shows it
    // instead of the state-specific pairs.
    const onRestart = async (row, { retryFailed = false } = {}) => {
        try {
            const res = await crawlApi.restart(row.id, { retryFailed });
            message.success(t('crawlPage.restarted', { count: res.data.rearmed || 0 }));
            load();
        } catch (e) {
            message.error(t('common.error') + ': ' + (e.response?.data?.error || e.message));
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

    // Delete now sits inside a dropdown menu, so the old Popconfirm has
    // no anchor left to hang off -- the menu is already closed by the
    // time the click lands, and the confirm would render against the
    // edge of the screen. A centered Modal is the anchor-free
    // equivalent, and stopping to confirm a destructive action is the
    // right weight for it regardless of where the button lives.
    const confirmDeleteTask = (row) => {
        Modal.confirm({
            title: t('crawlPage.deleteConfirm'),
            content: row?.baseUrl,
            okText: t('common.yes'),
            cancelText: t('common.no'),
            okButtonProps: { danger: true },
            onOk: () => onDelete(row.id)
        });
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
            // The whole set is always rendered and disabled instead of hidden.
            // Hiding by state meant a row showed one or two icons at a time and
            // operators could not tell "cannot pause" from "no pause button
            // here" -- which is exactly why the per-row controls were reported
            // as missing. Fixed right so the set survives horizontal scroll.
            width: 168,
            fixed: 'right',
            render: (_, r) => {
                // Lifecycle actions, inline and per status: the one thing
                // this table must answer at a glance is "what can I do to
                // this task right now". Hidden behind a dropdown it took two
                // clicks and a hover to find out, which is why the pause
                // button went unnoticed at all.
                //
                // Detail stays outside the set -- it is not an action, it is
                // the reason a row gets opened, so it is always available and
                // always first.
                const s = r.status;
                const canPause = s === 'running' || s === 'stalled' || s === 'queued';
                const canResume = s === 'paused';
                const canStop = ['running', 'stalled', 'paused', 'queued'].includes(s);
                // Restart means "run the whole job again", which is
                // meaningful for anything that is no longer advancing --
                // including a stopped task, whose rows restartCrawl() re-arms.
                const canRestart = ['finished', 'failed', 'stopped', 'cancelled'].includes(s);
                return (
                    <Space size={2}>
                        <Tooltip title={t('common.detail')}>
                            <Button
                                size="small"
                                type="text"
                                icon={<EyeOutlined />}
                                onClick={() => onShowDetail(r.id)}
                            />
                        </Tooltip>
                        <Tooltip title={t('crawlPage.pause')}>
                            <Button
                                size="small"
                                type="text"
                                icon={<PauseOutlined />}
                                disabled={!canPause}
                                onClick={() => onPause(r.id)}
                            />
                        </Tooltip>
                        <Tooltip title={t('crawlPage.resume')}>
                            <Button
                                size="small"
                                type="text"
                                icon={<PlayCircleOutlined />}
                                disabled={!canResume}
                                onClick={() => onResume(r.id)}
                            />
                        </Tooltip>
                        <Tooltip title={t('crawlPage.restart')}>
                            <Button
                                size="small"
                                type="text"
                                icon={<ReloadOutlined />}
                                disabled={!canRestart}
                                onClick={() => onRestart(r)}
                            />
                        </Tooltip>
                        <Tooltip title={t('crawlPage.retryFailed')}>
                            <Button
                                size="small"
                                type="text"
                                icon={<ThunderboltOutlined />}
                                disabled={s !== 'failed'}
                                onClick={() => onRetryFailed(r.id)}
                            />
                        </Tooltip>
                        {canStop ? (
                            <Tooltip title={t('crawlPage.stop')}>
                                <Button
                                    size="small"
                                    type="text"
                                    danger
                                    icon={<StopOutlined />}
                                    onClick={() => onStop(r)}
                                />
                            </Tooltip>
                        ) : (
                            <Tooltip title={t('crawlPage.delete')}>
                                <Button
                                    size="small"
                                    type="text"
                                    danger
                                    icon={<DeleteOutlined />}
                                    onClick={() => confirmDeleteTask(r)}
                                />
                            </Tooltip>
                        )}
                    </Space>
                );
            }
        },
    ];

    return {
        addSegmentBusy, autodisc, autodiscLoading, autodiscRunning, backingUp, bulkBusy, columns,
        confirmDeleteTask, crawlingHosts, crawls, creating, cronCheck, cronSeq, cronTimer, dataInfo,
        detail, detailLoading, dirBustBusy, dirBustModal, dirBustResult, discoverBusy,
        discoveredByType, discoveredCounts, discoveredList, discoveredLoading, discoveredTab,
        discoveredTick, engine, engineBusy, enqueueBusy, enqueueUrl, filter, fmtBytes, form, frontierLoading,
        frontierQueue, frontierQueueOffset, frontierQueueState, frontierStats, harvestBusy,
        ipOverview, ipOverviewLoading, loadIpOverview,
        harvestModal, harvestResult, lanHosts, lanHostsLoading, lanHostsOffset, lanScanCidr,
        lanScanError, lanScanPrefixes, lanScanResult, lanScanRunning, lanScanStartedAt, lanSegments,
        lanSegmentsLoading, lanShown, load, loadAutodiscovery, loadDataInfo, loadDiscovered,
        loadFrontierQueue, loadFrontierStats, loadLanHosts, loadLanSegments, loadRefreshHosts, loadSafety,
        loadSchedules, loadSites, loading, newSegment, onAddSegment, onAuthorizeScan, onAutodiscRun,
        onAutodiscSaveSitemapRoots, onAutodiscToggle, onBackup, onCrawlSiteNow, onCreate, onDelete,
        onAutodiscPause, onAutodiscResume,
        onDeleteHost, onDeleteSegment, onDiscoverSegments, onEnqueue, onFrontierRecrawl,
        onFrontierRemove, onLanScan, onPause, onPauseAll, onQueueSelected, onRefreshAll, onRefreshPreview,
        onRefreshRun, onRefreshScopeChange, onResetSite, onResume, onResumeStuck, onRestart, onRestartFailed,
        onRetryFailed, onRevokeScan,
        onScanSegment, onScanTool, onScheduleCronChange, onScheduleDelete, onSchedulePreview,
        onScheduleRunNow, onScheduleSave, onScheduleScopeChange, onScheduleToggle, onShowDetail,
        onStartAll, onStartEngine, onStop, onStopAll,
        onToggleSegment, openDirBust, openHarvest, openScheduleModal, openVhostFuzz, probeSettings,
        queueingCrawl, refreshBusy, refreshCrawl, refreshHost, refreshHosts, refreshHostsLoading,
        refreshLimit, refreshMode, refreshPreview, refreshScope, refreshTarget, refreshingAll,
        reportSiteAction, safety, safetyBusy, saveProbeSettings, scanSegmentBusy, scheduleBusy, scheduleForm,
        scheduleModal, scheduleModeLabel, schedulePreview, scheduleSaving, scheduleScopeLabel,
        schedules, schedulesLoading, selectedUrls, setAddSegmentBusy, setAutodisc,
        setAutodiscLoading, setAutodiscRunning, setBackingUp, setBulkBusy, setCrawlingHosts,
        setCrawls, setCreating, setCronCheck, setDataInfo, setDetail, setDetailLoading,
        setDirBustBusy, setDirBustModal, setDirBustResult, setDiscoverBusy, setDiscoveredList,
        setDiscoveredLoading, setDiscoveredTab, setDiscoveredTick, setEnqueueBusy, setEnqueueUrl,
        setFilter, setFrontierLoading, setFrontierQueue, setFrontierQueueOffset,
        setFrontierQueueState, setFrontierStats, setHarvestBusy, setHarvestModal, setHarvestResult,
        setIpOverview, setIpOverviewLoading,
        setLanHosts, setLanHostsLoading, setLanHostsOffset, setLanScanCidr, setLanScanError,
        setLanScanPrefixes, setLanScanResult, setLanScanRunning, setLanSegments,
        setLanSegmentsLoading, setLoading, setNewSegment, setProbeSettings, setQueueingCrawl,
        setRefreshBusy, setRefreshCrawl, setRefreshHost, setRefreshHosts, setRefreshHostsLoading,
        setRefreshLimit, setRefreshMode, setRefreshPreview, setRefreshScope, setRefreshingAll,
        setScanSegmentBusy, setScheduleBusy, setScheduleForm, setScheduleModal, setSchedulePreview,
        setScheduleSaving, setSchedules, setSchedulesLoading, setSelectedUrls, setSettingsDrawer,
        setSiteSelection, setSites, setSitesLoading, setSitesOffset, setSitesSort, setStats,
        setVhostBusy, setVhostModal, setVhostResult, settingsDrawer, siteSelection, sites,
        sitesLoading, sitesOffset, sitesSort, stats, statsLoading, submitDirBust, submitHarvest, submitVhostFuzz,
        t, toggleAllVisible, toggleSelected, vhostBusy, vhostModal, vhostResult,
    };
}
