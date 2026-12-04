// src/pages/crawl/LanPanel.jsx
// 局域网分区：安全授权卡片、手动网段扫描、网段管理与已知主机清单。
import { useState } from 'react';
import { Alert, Button, Card, Checkbox, Col, Input, InputNumber, List, Modal, Popconfirm, Progress, Row, Space, Switch, Table, Tag, Tooltip, message } from 'antd';
import { CompassOutlined, DatabaseOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined, SafetyCertificateOutlined, ScanOutlined, WifiOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { Paragraph, Text } from './shared.jsx';
import { useCrawlConsoleState } from './consoleContext.js';

export default function LanPanel() {
    const {
        addSegmentBusy, autodisc, columns, discoverBusy, lanHosts, lanHostsLoading, lanHostsOffset,
        lanScanCidr, lanScanError, lanScanPrefixes, lanScanRunning, lanSegments, lanSegmentsLoading,
        lanShown, loadLanHosts, loadLanSegments, loading, newSegment, onAddSegment, onAuthorizeScan,
        onDeleteHost, onDeleteSegment, onDiscoverSegments, onLanScan, onRevokeScan, onScanSegment,
        onToggleSegment, safety, safetyBusy, scanSegmentBusy, setLanHostsOffset, setLanScanCidr,
        setLanScanPrefixes, setNewSegment, t,
    } = useCrawlConsoleState();

    // The acknowledgement is local UI state on purpose: it exists so that
    // the click which grants the permission is not the same click which
    // reveals what the permission means. Nothing is written until
    // onAuthorizeScan() posts confirm:true.
    const [ackOpen, setAckOpen] = useState(false);
    const [acked, setAcked] = useState(false);

    const submitAuthorize = async () => {
        await onAuthorizeScan();
        setAckOpen(false);
        setAcked(false);
    };

    return (
        <div>
        {/* ---- Active-probe authorisation ----
            置顶，并且未授权时把边界写清楚：这个开关打开的是向局域网内每台
            主机发 TCP 探测的权限，不是「刷新一下列表」。默认关，授权只记一个
            配置键，撤销和授权一样一步完成——用户被安全部门找上门时，第一件事
            得是能马上把它关掉。 */}
        <Card
            size="small"
            style={{ marginBottom: 16 }}
            title={
                <Space>
                    <SafetyCertificateOutlined />
                    <Text strong>{t('crawlPage.lanSafetyTitle')}</Text>
                    <Tag color={safety?.authorized ? 'red' : 'default'}>
                        {safety?.authorized ? t('crawlPage.lanSafetyOn') : t('crawlPage.lanSafetyOff')}
                    </Tag>
                </Space>
            }
        >
            {!safety?.authorized ? (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                    <Alert
                        type="warning"
                        showIcon
                        message={t('crawlPage.lanSafetyOffMsg')}
                        description={t('crawlPage.lanSafetyOffDesc')}
                    />
                    {safety && (
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('crawlPage.lanSafetyEnvelope', {
                                ports: safety.maxPorts,
                                cidr: safety.minCidrPrefix,
                                delay: safety.perIpDelayMs
                            })}
                        </Text>
                    )}
                    <Space wrap>
                        <Button
                            danger
                            icon={<SafetyCertificateOutlined />}
                            loading={safetyBusy}
                            disabled={!safety}
                            onClick={() => { setAcked(false); setAckOpen(true); }}
                        >
                            {t('crawlPage.lanAuthorizeBtn')}
                        </Button>
                        <Tooltip title={t('crawlPage.lanSafetyWhyHint')}>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                                {t('crawlPage.lanSafetyWhy')}
                            </Text>
                        </Tooltip>
                    </Space>
                </Space>
            ) : (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                    <Alert
                        type="error"
                        showIcon
                        message={t('crawlPage.lanSafetyOnMsg')}
                        description={t('crawlPage.lanSafetyOnDesc')}
                    />
                    {safety && (
                        <Space wrap size={4}>
                            <Tag>{t('crawlPage.lanSafetyMaxPorts')}: {safety.maxPorts}</Tag>
                            <Tag>{t('crawlPage.lanSafetyMinCidr')}: /{safety.minCidrPrefix}</Tag>
                            <Tag>{t('crawlPage.lanSafetyDelay')}: {safety.perIpDelayMs} ms</Tag>
                            <Tag>{t('crawlPage.lanSafetyRanges')}: {(safety.privateRanges || []).join(', ')}</Tag>
                        </Space>
                    )}
                    <Button
                        icon={<SafetyCertificateOutlined />}
                        loading={safetyBusy}
                        onClick={onRevokeScan}
                    >
                        {t('crawlPage.lanRevokeBtn')}
                    </Button>
                </Space>
            )}
        </Card>

        <Modal
            open={ackOpen}
            title={t('crawlPage.lanAckTitle')}
            onCancel={() => { setAckOpen(false); setAcked(false); }}
            okText={t('common.confirm')}
            cancelText={t('common.cancel')}
            okButtonProps={{ danger: true, disabled: !acked, loading: safetyBusy }}
            onOk={submitAuthorize}
        >
            <Alert
                type="warning"
                showIcon
                message={t('crawlPage.lanAckMsg')}
                style={{ marginBottom: 12 }}
            />
            <Paragraph>{t('crawlPage.lanAckBody', { ports: safety?.maxPorts, cidr: safety?.minCidrPrefix })}</Paragraph>
            <Checkbox checked={acked} onChange={(e) => setAcked(e.target.checked)}>
                {t('crawlPage.lanAckCheck')}
            </Checkbox>
        </Modal>

        {/* ---- Manual LAN scan block ----
            Independent from the 1h periodic auto-discovery tick.
            Fires POST /api/autodiscovery/lan/scan immediately, so
            the button is always responsive. */}
        {autodisc && (
            <Card
                size="small"
                style={{ marginBottom: 16 }}
                title={
                    <Space>
                        <WifiOutlined />
                        <Text strong>{t('crawlPage.lanScanCard')}</Text>
                    </Space>
                }
            >
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <Space wrap>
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
                {(lanScanRunning || autodisc?.lan?.scanning || lanShown) && (
                    <Space direction="vertical" size={4} style={{ width: '100%' }}>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                            {t('crawlPage.autodiscLanProgress')}: {autodisc?.lan?.done || 0} / {autodisc?.lan?.total || 0}
                            {' · '}
                            {t('crawlPage.autodiscLanFound')}: <strong>{autodisc?.lan?.found || 0}</strong>
                            {' · '}
                            {t('crawlPage.autodiscLanIface')}: {autodisc?.lan?.currentIface || '-'}
                        </Text>
                        {(autodisc?.lan?.skippedBatches || 0) > 0 && (
                            // Said here, next to the number it explains.
                            // A bar that stops short with a low count
                            // otherwise reads as a dead scan, when the
                            // range was in fact unreachable and the
                            // pass moved on to the next one.
                            <Text type="warning" style={{ fontSize: 12 }}>
                                {t('crawlPage.autodiscLanSkippedInline', { count: autodisc.lan.skippedBatches })}
                            </Text>
                        )}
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
                {lanShown && !lanShown.skipped && (
                    <div>
                        <Text strong>
                            {t('crawlPage.autodiscLanResult', { count: (lanShown.found || []).length })}
                            {lanShown.crawlId
                                ? ` · ${t('crawlPage.autodiscLanResultQueued')} #${lanShown.crawlId}`
                                : ''}
                            {(lanShown.skippedBatches || 0) > 0
                                ? ` · ${t('crawlPage.autodiscLanSkipped', { count: lanShown.skippedBatches })}`
                                : ''}
                        </Text>
                        <List
                            size="small"
                            style={{ marginTop: 8, maxHeight: 240, overflow: 'auto' }}
                            bordered
                            dataSource={lanShown.found || []}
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
                    <Tooltip title={t('common.refresh')}>
                        <Button
                            size="small"
                            type="text"
                            icon={<ReloadOutlined />}
                            onClick={loadLanSegments}
                            loading={lanSegmentsLoading}
                        />
                    </Tooltip>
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
                <Tooltip title={t('common.refresh')}>
                    <Button
                        size="small"
                        type="text"
                        icon={<ReloadOutlined />}
                        onClick={loadLanHosts}
                        loading={lanHostsLoading}
                    />
                </Tooltip>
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
