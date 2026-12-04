// src/pages/crawl/IpOverviewPanel.jsx
// IP 概览分区：把抓取时记录到的站点 IP（sites.host_ip）与局域网主机清单
// （lan_hosts）汇总成一张视图，并按 /24 段做分布，让运维一眼看清爬虫实际
// 触达了哪些地址段。
import { useEffect } from 'react';
import { Alert, Button, Card, Col, Progress, Row, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { GlobalOutlined, PartitionOutlined, ReloadOutlined, SyncOutlined, WifiOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import dayjs from 'dayjs';
import { Text, TabPane } from './shared.jsx';
import { useCrawlConsoleState } from './consoleContext.js';

const { Paragraph } = Typography;

// The API already decided whether an address is public or local (`kind`),
// using one table of ranges in the backend. Re-deriving that here from the
// cidr is how the two views disagreed about CGNAT (100.64.0.0/10) and
// 0.0.0.0/8, so the tag and the bar colour now read the same field the
// table does. The cidr test is kept only as a fallback for a row that
// arrives without a kind, never as the primary decision.
function segIsLan(s) {
    if (s?.kind) return s.kind !== 'public';
    if (!s?.cidr) return false;
    const [a, b] = s.cidr.split('.').map(Number);
    if (a === 10 || a === 127 || a === 169 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
}

// Same shape as statusLabel() in shared.jsx: the API sends a machine value,
// the Tag must show a translated one, otherwise the column reads "lan" in a
// Chinese UI.
function kindLabel(t, kind) {
    return kind === 'public' ? t('crawlPage.ipKindPublic') : t('crawlPage.ipKindLan');
}

export default function IpOverviewPanel() {
    const {
        ipOverview, ipOverviewLoading, loadIpOverview, t,
    } = useCrawlConsoleState();

    // Load on mount so the panel does not flash empty while waiting for the
    // first poll. The hook's section effect also fires a full load when the
    // ip section is entered; force:false lets the two collapse into a single
    // request via the loader's in-flight guard rather than hitting the
    // backend twice. The light (host-less) poll is armed by that same section
    // effect, so nothing here needs to start a timer.
    useEffect(() => {
        if (!ipOverview) loadIpOverview({ force: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const totals = ipOverview?.totals || {};
    const publicRows = ipOverview?.public || [];
    const lanRows = ipOverview?.lan || [];
    const segments = ipOverview?.bySegment || [];

    // Horizontal bar of the top segments by host count. ECharts wants a
    // category axis on the y and values on the x; reverse the array so the
    // largest segment sits at the top of the chart.
    const segOption = {
        grid: { left: 130, right: 40, top: 10, bottom: 30 },
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        xAxis: { type: 'value' },
        yAxis: {
            type: 'category',
            data: [...segments].reverse().map((s) => `${s.cidr}/24`),
            axisLabel: { fontSize: 11 }
        },
        series: [{
            type: 'bar',
            data: [...segments].reverse().map((s) => ({
                value: s.count,
                itemStyle: { color: segIsLan(s) ? '#5090d0' : '#52c41a' }
            })),
            barMaxWidth: 18
        }]
    };

    const publicColumns = [
        {
            title: t('crawlPage.ipColIp'),
            dataIndex: 'ip',
            key: 'ip',
            width: 160,
            render: (ip) => <Text code>{ip}</Text>
        },
        {
            title: t('crawlPage.ipColHosts'),
            dataIndex: 'hostsCount',
            key: 'hostsCount',
            width: 90,
            sorter: (a, b) => a.hostsCount - b.hostsCount,
            render: (n) => <Tag color="blue">{n}</Tag>
        },
        {
            title: t('crawlPage.ipColHostList'),
            dataIndex: 'hosts',
            key: 'hosts',
            ellipsis: true,
            render: (hosts) => {
                const list = hosts || [];
                if (!list.length) return '-';
                const shown = list.slice(0, 3).join(', ');
                const rest = list.length - 3;
                return (
                    <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{list.join('\n')}</span>}>
                        <span>
                            {shown}
                            {rest > 0 ? <Text type="secondary"> {t('crawlPage.ipMoreHosts', { count: rest })}</Text> : ''}
                        </span>
                    </Tooltip>
                );
            }
        },
        {
            title: t('crawlPage.ipColPages'),
            dataIndex: 'pagesFetched',
            key: 'pagesFetched',
            width: 100,
            sorter: (a, b) => a.pagesFetched - b.pagesFetched
        },
        {
            title: t('crawlPage.ipColLastSeen'),
            dataIndex: 'lastSeen',
            key: 'lastSeen',
            width: 130,
            render: (tm) => tm ? dayjs(tm).format('MM-DD HH:mm') : '-'
        }
    ];

    const lanColumns = [
        {
            title: t('crawlPage.ipColIp'),
            dataIndex: 'ip',
            key: 'ip',
            width: 140,
            render: (ip) => <Text code>{ip}</Text>
        },
        {
            title: t('crawlPage.ipColPort'),
            dataIndex: 'port',
            key: 'port',
            width: 90,
            render: (p, r) => <Text code>{`${r.scheme || 'http'}://${r.ip}:${p}`}</Text>
        },
        {
            title: t('crawlPage.ipColTitle'),
            key: 'title',
            ellipsis: true,
            render: (_, r) => r.title || r.server || '-'
        },
        {
            title: t('crawlPage.ipColStatus'),
            dataIndex: 'lastStatus',
            key: 'lastStatus',
            width: 90,
            render: (s) => s
                ? <Tag color={s >= 200 && s < 400 ? 'green' : 'red'}>{s}</Tag>
                : <Tag>-</Tag>
        },
        {
            title: t('crawlPage.ipColSkipped'),
            dataIndex: 'skippedByRule',
            key: 'skippedByRule',
            width: 140,
            render: (rule) => rule
                ? <Tooltip title={rule.description || ''}><Tag color="red">{rule.cidr}</Tag></Tooltip>
                : <Text type="secondary">-</Text>
        },
        {
            title: t('crawlPage.ipColLastSeen'),
            dataIndex: 'lastSeen',
            key: 'lastSeen',
            width: 130,
            render: (tm) => tm ? dayjs(tm).format('MM-DD HH:mm') : '-'
        }
    ];

    const statCards = [
        { key: 'sites', label: t('crawlPage.ipStatSites'), value: totals.sites, color: '#5090d0' },
        { key: 'withIp', label: t('crawlPage.ipStatWithIp'), value: totals.sitesWithIp, color: '#52c41a' },
        { key: 'withoutIp', label: t('crawlPage.ipStatWithoutIp'), value: totals.sitesWithoutIp, color: '#faad14' },
        { key: 'publicIps', label: t('crawlPage.ipStatPublicIps'), value: totals.publicIps, color: '#5090d0' },
        { key: 'lanIps', label: t('crawlPage.ipStatLanIps'), value: totals.lanIps, color: '#52c41a' }
    ];

    return (
        <div>
            <Card
                size="small"
                style={{ marginBottom: 16 }}
                title={
                    <Space>
                        <PartitionOutlined />
                        <Text strong>{t('crawlPage.ipOverviewTitle')}</Text>
                    </Space>
                }
                extra={
                    <Button
                        size="small"
                        icon={<SyncOutlined />}
                        loading={ipOverviewLoading}
                        onClick={loadIpOverview}
                    >
                        {t('common.refresh')}
                    </Button>
                }
            >
                <Row gutter={[16, 16]}>
                    {statCards.map((c) => (
                        <Col xs={12} md={4} key={c.key}>
                            <Card size="small">
                                <Text type="secondary">{c.label}</Text>
                                <div style={{ fontSize: 22, fontWeight: 600, color: c.color }}>
                                    {c.value ?? 0}
                                </div>
                            </Card>
                        </Col>
                    ))}
                    <Col xs={24} md={4}>
                        <Card size="small">
                            <Text type="secondary">{t('crawlPage.ipCoverage')}</Text>
                            <Progress
                                percent={totals.sites ? Math.round((totals.sitesWithIp / totals.sites) * 100) : 0}
                                size="small"
                                status="active"
                            />
                        </Card>
                    </Col>
                </Row>
                {totals.sitesWithoutIp > 0 && (
                    <Alert
                        style={{ marginTop: 12 }}
                        type="info"
                        showIcon
                        message={t('crawlPage.ipCoverageHint')}
                    />
                )}
            </Card>

            <Tabs defaultActiveKey="public">
                <TabPane tab={<span><GlobalOutlined />{t('crawlPage.ipTabPublic')}</span>} key="public">
                    <Table
                        rowKey="ip"
                        size="small"
                        loading={ipOverviewLoading}
                        columns={publicColumns}
                        dataSource={publicRows}
                        pagination={{ pageSize: 20, showSizeChanger: true }}
                    />
                </TabPane>
                <TabPane tab={<span><WifiOutlined />{t('crawlPage.ipTabLan')}</span>} key="lan">
                    <Table
                        rowKey={(r) => `${r.ip}:${r.port}`}
                        size="small"
                        loading={ipOverviewLoading}
                        columns={lanColumns}
                        dataSource={lanRows}
                        pagination={{ pageSize: 20, showSizeChanger: true }}
                    />
                </TabPane>
                <TabPane tab={<span><PartitionOutlined />{t('crawlPage.ipTabSegment')}</span>} key="segment">
                    {segments.length ? (
                        <ReactECharts option={segOption} style={{ height: Math.max(280, segments.length * 28) }} />
                    ) : (
                        <Paragraph type="secondary">{t('crawlPage.ipNoSegments')}</Paragraph>
                    )}
                    <Table
                        rowKey="cidr"
                        size="small"
                        style={{ marginTop: 16 }}
                        columns={[
                            { title: t('crawlPage.ipColSegment'), dataIndex: 'cidr', key: 'cidr', render: (c) => <Text code>{c}/24</Text> },
                            {
                                title: t('crawlPage.ipColKind'),
                                dataIndex: 'kind',
                                key: 'kind',
                                render: (k, r) => <Tag color={segIsLan(r) ? 'blue' : 'green'}>{kindLabel(t, k)}</Tag>
                            },
                            { title: t('crawlPage.ipColIps'), dataIndex: 'count', key: 'count' },
                            { title: t('crawlPage.ipColHosts'), dataIndex: 'hosts', key: 'hosts' }
                        ]}
                        dataSource={segments}
                        pagination={false}
                    />
                </TabPane>
            </Tabs>
        </div>
    );
}
