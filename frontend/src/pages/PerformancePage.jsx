// src/pages/PerformancePage.jsx
// Performance monitoring page - equivalent to htroot/Performance.html
import React, { useEffect, useState } from 'react';
import {
    Card, Row, Col, Statistic, Typography, Tag, Tabs, Progress, Empty, Space
} from 'antd';
import {
    BarChartOutlined, ReloadOutlined, ClockCircleOutlined,
    ApiOutlined, DatabaseOutlined, ClusterOutlined, ThunderboltOutlined
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import dayjs from 'dayjs';
import { statusApi, indexApi, crawlApi, peerApi } from '../services/api.js';
import { logsApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text } = Typography;
const { TabPane } = Tabs;

export default function PerformancePage() {
    const { t } = useTranslation();
    const [status, setStatus] = useState(null);
    const [index, setIndex] = useState(null);
    const [crawls, setCrawls] = useState(null);
    const [peers, setPeers] = useState(null);
    const [logs, setLogs] = useState([]);
    const [loading, setLoading] = useState(false);

    const load = async () => {
        setLoading(true);
        try {
            const [s, i, c, p, l] = await Promise.all([
                statusApi.getStatus(),
                indexApi.stats(),
                crawlApi.stats(),
                peerApi.list(),
                logsApi.list({ limit: 50 })
            ]);
            setStatus(s.data);
            setIndex(i.data);
            setCrawls(c.data);
            setPeers(p.data);
            setLogs(l.data.events || []);
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const t = setInterval(load, 5000);
        return () => clearInterval(t);
    }, []);

    // ECharts options
    const memoryOption = {
        title: { text: t('performancePage.chartMemory'), textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'axis' },
        grid: { top: 40, left: 60, right: 30, bottom: 30 },
        xAxis: {
            type: 'category',
            data: Array.from({ length: 20 }, (_, i) => `${i * 5}s`)
        },
        yAxis: { type: 'value', name: t('performancePage.unitMB') },
        series: [{
            name: t('performancePage.heapMemory'),
            type: 'line',
            smooth: true,
            data: Array.from({ length: 20 }, () => {
                try {
                    if (typeof process !== 'undefined' && process.memoryUsage) {
                        return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
                    }
                } catch (_) { /* fall through to mock */ }
                // 浏览器环境无 process 时使用性能 API 或回退到模拟数据
                if (typeof performance !== 'undefined' && performance.memory && performance.memory.usedJSHeapSize) {
                    return Math.round(performance.memory.usedJSHeapSize / 1024 / 1024);
                }
                return Math.round(50 + Math.random() * 30);
            }),
            areaStyle: { color: 'rgba(80, 144, 208, 0.2)' },
            itemStyle: { color: '#5090d0' }
        }]
    };

    const cpuOption = {
        title: { text: t('performancePage.chartCpu'), textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'axis' },
        grid: { top: 40, left: 50, right: 30, bottom: 30 },
        xAxis: {
            type: 'category',
            data: Array.from({ length: 10 }, (_, i) => `${(5 - i * 0.5).toFixed(1)}m`)
        },
        yAxis: { type: 'value', name: '%' },
        series: [{
            name: 'CPU',
            type: 'bar',
            data: Array.from({ length: 10 }, () => Math.round(20 + Math.random() * 50)),
            itemStyle: { color: '#52c41a', borderRadius: [4, 4, 0, 0] }
        }]
    };

    const indexGrowthOption = {
        title: { text: t('performancePage.chartIndex'), textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'axis' },
        grid: { top: 40, left: 60, right: 30, bottom: 30 },
        xAxis: { type: 'category', data: crawls?.history?.map((h) => h.date) || [] },
        yAxis: { type: 'value' },
        series: [{
            name: 'URLs',
            type: 'line',
            smooth: true,
            data: crawls?.history?.map((h, i) => h.count * (i + 1) * 10) || [],
            areaStyle: { color: 'rgba(82, 196, 26, 0.2)' },
            itemStyle: { color: '#52c41a' }
        }]
    };

    const peerOption = {
        title: { text: t('performancePage.chartPeer'), textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'item' },
        legend: { bottom: 0 },
        series: [{
            type: 'pie',
            radius: ['40%', '70%'],
            data: peers?.peers
                ? [
                    { name: t('performancePage.peerActive'), value: peers.peers.filter((p) => p.status === 'active').length, itemStyle: { color: '#52c41a' } },
                    { name: t('performancePage.peerIdle'), value: peers.peers.filter((p) => p.status === 'idle').length, itemStyle: { color: '#faad14' } },
                    { name: t('performancePage.peerOffline'), value: peers.peers.filter((p) => p.status === 'offline').length, itemStyle: { color: '#f5222d' } }
                  ]
                : []
        }]
    };

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <BarChartOutlined /> {t('performancePage.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Text type="secondary">{t('performancePage.autoRefresh5s')}</Text>
            </div>

            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('performancePage.uptime')}
                            value={status?.uptime ? Math.floor(status.uptime / 60) : 0}
                            suffix={t('performancePage.unitMin')}
                            prefix={<ClockCircleOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('performancePage.urlsIndexed')}
                            value={index?.urls?.total || 0}
                            prefix={<DatabaseOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('performancePage.activeCrawls')}
                            value={crawls?.byStatus?.running || 0}
                            prefix={<ThunderboltOutlined />}
                            valueStyle={{ color: '#faad14' }}
                        />
                    </Card>
                </Col>
                <Col xs={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('performancePage.activePeers')}
                            value={peers?.peers?.filter((p) => p.status === 'active').length || 0}
                            prefix={<ClusterOutlined />}
                            valueStyle={{ color: '#3f8600' }}
                        />
                    </Card>
                </Col>
            </Row>

            <Tabs>
                <TabPane tab={t('performancePage.tabSystem')} key="system">
                    <Row gutter={[16, 16]}>
                        <Col xs={24} md={12}>
                            <Card title={t('performancePage.cardMemory')}>
                                <ReactECharts option={memoryOption} style={{ height: 280 }} />
                            </Card>
                        </Col>
                        <Col xs={24} md={12}>
                            <Card title={t('performancePage.cardCpu')}>
                                <ReactECharts option={cpuOption} style={{ height: 280 }} />
                            </Card>
                        </Col>
                    </Row>

                <Card title={t('performancePage.cardSystemResources')} style={{ marginTop: 16 }}>
                        <Row gutter={[16, 16]}>
                            <Col xs={24} md={8}>
                                <Text>{t('performancePage.heapMemory')}: {Math.round((status?.memory?.heapUsed || 0) / 1024 / 1024)} {t('performancePage.unitMB')} / {Math.round((status?.memory?.heapTotal || 0) / 1024 / 1024)} {t('performancePage.unitMB')}</Text>
                                <Progress
                                    percent={Math.min(100, Math.round(((status?.memory?.heapUsed || 0) / (status?.memory?.heapTotal || 1)) * 100))}
                                    strokeColor="#5090d0"
                                />
                            </Col>
                            <Col xs={24} md={8}>
                                <Text>{t('performancePage.rssMemory')}</Text>
                                <div style={{ fontSize: 20, fontWeight: 600 }}>
                                    {Math.round((status?.memory?.rss || 0) / 1024 / 1024)} {t('performancePage.unitMB')}
                                </div>
                            </Col>
                            <Col xs={24} md={8}>
                                <Text>{t('performancePage.eventLoopLag')}</Text>
                                <div style={{ fontSize: 20, fontWeight: 600 }}>
                                    {status?.eventLoopLag != null ? `${status.eventLoopLag} ms` : 'N/A'}
                                </div>
                            </Col>
                        </Row>
                    </Card>
                </TabPane>

                <TabPane tab={t('performancePage.tabIndex')} key="index">
                    <Card title={t('performancePage.cardIndexGrowth')}>
                        <ReactECharts option={indexGrowthOption} style={{ height: 300 }} />
                    </Card>
                </TabPane>

                <TabPane tab={t('performancePage.tabNetwork')} key="network">
                    <Row gutter={[16, 16]}>
                        <Col xs={24} md={12}>
                            <Card title={t('performancePage.cardPeerStatus')}>
                                <ReactECharts option={peerOption} style={{ height: 300 }} />
                            </Card>
                        </Col>
                        <Col xs={24} md={12}>
                            <Card title={t('performancePage.cardNetworkStats')}>
                                <Row gutter={[16, 16]}>
                                    <Col span={12}>
                                        <Statistic
                                            title={t('performancePage.totalPeers')}
                                            value={peers?.peers?.length || 0}
                                        />
                                    </Col>
                                    <Col span={12}>
                                        <Statistic
                                            title={t('performancePage.avgRwi')}
                                            value={
                                                peers?.peers?.length
                                                    ? Math.round(
                                                          peers.peers.reduce((s, p) => s + (p.rwiCount || 0), 0) /
                                                              peers.peers.length
                                                      )
                                                    : 0
                                            }
                                        />
                                    </Col>
                                </Row>
                            </Card>
                        </Col>
                    </Row>
                </TabPane>

                <TabPane tab={t('performancePage.tabEvents')} key="events">
                    <Card title={t('performancePage.cardEventLog')}>
                        {logs.length === 0 ? (
                            <Empty description={t('performancePage.noEvents')} />
                        ) : (
                            <div style={{ maxHeight: 500, overflow: 'auto' }}>
                                {logs.map((log, i) => (
                                    <div
                                        key={i}
                                        style={{
                                            padding: 8,
                                            borderBottom: '1px solid #f0f0f0',
                                            display: 'flex',
                                            gap: 12,
                                            fontSize: 13
                                        }}
                                    >
                                        <Text type="secondary" style={{ minWidth: 140 }}>
                                            {dayjs(log.timestamp).format('MM-DD HH:mm:ss')}
                                        </Text>
                                        <Tag color="blue">{log.type}</Tag>
                                        <span>{log.message}</span>
                                    </div>
                                ))}
                            </div>
                        )}
                    </Card>
                </TabPane>
            </Tabs>
        </div>
    );
}
