// src/pages/crawl/CrawlConsole.jsx
// 爬取控制台外壳：分区导航 + 共享状态 provider + 全局设置抽屉。
// 四个分区各自渲染自己的面板，数据加载与轮询仍然只有一份，挂在这一层。
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Card, Drawer, Input, InputNumber, Segmented, Space, Switch, Tag, Tooltip, message } from 'antd';
import { CompassOutlined, DatabaseOutlined, FolderOpenOutlined, GlobalOutlined, PartitionOutlined, ReloadOutlined, SafetyCertificateOutlined, SafetyOutlined, SettingOutlined, ThunderboltOutlined, WifiOutlined } from '@ant-design/icons';
import { Text, Title } from './shared.jsx';
import { CrawlConsoleContext } from './consoleContext.js';
import { useCrawlConsole } from './useCrawlConsole.jsx';
import TasksPanel from './TasksPanel.jsx';
import ExplorePanel from './ExplorePanel.jsx';
import LanPanel from './LanPanel.jsx';
import SchedulePanel from './SchedulePanel.jsx';
import IpOverviewPanel from './IpOverviewPanel.jsx';

// 与 Segmented options 一一对应；hash 里出现别的值一律回落到 tasks。
const SECTIONS = ['tasks', 'explore', 'lan', 'schedule', 'ip'];

function readSection() {
    const m = /^#crawl\/(\w+)$/.exec(window.location.hash || '');
    return m && SECTIONS.includes(m[1]) ? m[1] : 'tasks';
}

export default function CrawlConsole() {
    const navigate = useNavigate();
    // Declared before the hook so it can drive the hook's section-aware
    // lazy loading / polling: only the active panel fetches, and only its
    // pollers are armed. The panels themselves still read `section` from
    // the context below.
    const [section, setSection] = useState(readSection);
    const consoleState = useCrawlConsole(section);
    const {
        backingUp, dataInfo, fmtBytes, loading, onBackup, onRefreshAll, probeSettings, refreshingAll,
        safety, saveProbeSettings, setProbeSettings, setSettingsDrawer, settingsDrawer, t,
    } = consoleState;

    useEffect(() => {
        const onHash = () => setSection(readSection());
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    useEffect(() => {
        const want = `#crawl/${section}`;
        // replaceState, not pushState: moving between panels of the same
        // page should not add an entry per click to the back history.
        if (window.location.hash !== want) {
            window.history.replaceState(null, '', want);
        }
    }, [section]);

    return (
        <CrawlConsoleContext.Provider
            value={{
                ...consoleState,
                section,
                setSection,
            }}
        >
            <div>
                <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                    <Title level={2} style={{ margin: 0 }}>
                        <ThunderboltOutlined /> {t('crawlPage.title')}
                    </Title>
                    <div style={{ flex: 1 }} />
                    <Button icon={<ReloadOutlined />} onClick={onRefreshAll} loading={refreshingAll}>
                        {t('crawlPage.refreshAll')}
                    </Button>
                    <Tooltip title={t('crawlPage.settings')}>
                        <Button
                            size="small"
                            type="text"
                            icon={<SettingOutlined />}
                            onClick={() => setSettingsDrawer(true)}
                        />
                    </Tooltip>
                    {/* Deny-list shortcut. Blocking a range while a crawl is
                        running is the moment the list is actually wanted, and
                        without a link here the person has to remember that
                        the blacklist lives under its own menu entry and
                        navigate away from the queue they are watching. */}
                    <Tooltip title={t('crawlPage.blacklistTip')}>
                        <Button
                            size="small"
                            type="text"
                            icon={<SafetyOutlined />}
                            onClick={() => navigate('/blacklist?tab=ip')}
                        />
                    </Tooltip>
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
                                    <Button
                                        size="small"
                                        type="text"
                                        icon={<FolderOpenOutlined />}
                                        onClick={() => window.electronAPI?.openDataFolder?.()}
                                    />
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

                {/* ---- Section navigation ----
                    分区选择记在 location.hash 上（#crawl/tasks）。刷新、前进后退
                    和复制链接都落在同一个分区；用 hash 而不是 query，是因为路由
                    本身就是 BrowserRouter，改 query 会被当成一次新的页面导航。 */}
                <Segmented
                    block
                    value={section}
                    onChange={setSection}
                    style={{ marginBottom: 16 }}
                    options={[
                        { value: 'tasks', label: t('crawlPage.sectionTasks'), icon: <ThunderboltOutlined /> },
                        { value: 'explore', label: t('crawlPage.sectionExplore'), icon: <CompassOutlined /> },
                        { value: 'lan', label: t('crawlPage.sectionLan'), icon: <WifiOutlined /> },
                        { value: 'schedule', label: t('crawlPage.sectionSchedule'), icon: <GlobalOutlined /> },
                        { value: 'ip', label: t('crawlPage.sectionIp'), icon: <PartitionOutlined /> },
                    ]}
                />

                {section === 'tasks' && <TasksPanel />}
                {section === 'explore' && <ExplorePanel />}
                {section === 'lan' && <LanPanel />}
                {section === 'schedule' && <SchedulePanel />}
                {section === 'ip' && <IpOverviewPanel />}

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
                        {/* The port list is the one setting that turns a
                            discovery pass into a port scan, so it is read-only
                            until the active-probe authorisation is granted in
                            the LAN section. Saving is still allowed for the
                            other switches -- they do not open new sockets. */}
                        <Tooltip title={safety?.authorized ? '' : t('crawlPage.portsLockedHint')}>
                            <Input
                                addonBefore="Ports"
                                value={probeSettings.ports}
                                disabled={!safety?.authorized}
                                onChange={(e) => setProbeSettings(s => ({ ...s, ports: e.target.value }))}
                                placeholder="80,443,8080,8000,..."
                            />
                        </Tooltip>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('crawlPage.portsFormatHint', { max: safety?.maxPorts || 30 })}
                        </Text>
                    </Space>
                </Drawer>
            </div>
        </CrawlConsoleContext.Provider>
    );
}
