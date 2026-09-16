// src/pages/StatusPage.jsx
// System status page - equivalent to htroot/Status.html
import React, { useEffect, useState } from 'react';
import { Row, Col, Card, Typography, Tag, Statistic, Table, Space, Button, Spin, Progress } from 'antd';
import {
    DashboardOutlined, DatabaseOutlined, ClusterOutlined,
    GlobalOutlined, ReloadOutlined, CheckCircleOutlined,
    ClockCircleOutlined, RiseOutlined, ApiOutlined
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import dayjs from 'dayjs';
import { statusApi, indexApi, crawlApi, peerApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text } = Typography;

export default function StatusPage() {
    const { t } = useTranslation();
    const [status, setStatus] = useState(null);
    const [index, setIndex] = useState(null);
    const [crawls, setCrawls] = useState(null);
    const [peers, setPeers] = useState(null);
    const [loading, setLoading] = useState(false);

    const load = async () => {
        setLoading(true);
        try {
            const [s, i, c, p] = await Promise.all([
                statusApi.getStatus(),
                indexApi.stats(),
                crawlApi.stats(),
                peerApi.list()
            ]);
            setStatus(s.data);
            setIndex(i.data);
            setCrawls(c.data);
            setPeers(p.data);
        } catch (_) { /* ignore */ }
        setLoading(false);
    };

    useEffect(() => {
        load();
        const t = setInterval(load, 8000);
        return () => clearInterval(t);
    }, []);

    const pieOption = {
        title: { text: t('status.crawlStatus'), left: 'center', textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'item' },
        legend: { bottom: 0 },
        series: [{
            type: 'pie',
            radius: ['40%', '70%'],
            avoidLabelOverlap: false,
            itemStyle: { borderRadius: 4, borderColor: '#fff', borderWidth: 2 },
            data: crawls?.byStatus
                ? Object.entries(crawls.byStatus).map(([k, v]) => {
                    const labelMap = {
                        running: t('crawlPage.statusRunning'),
                        queued: t('crawlPage.statusQueued'),
                        finished: t('crawlPage.statusFinished'),
                        failed: t('crawlPage.statusFailed'),
                        paused: t('crawlPage.statusPaused'),
                        cancelled: t('crawlPage.statusCancelled')
                    };
                    return { name: labelMap[k] || k, value: v };
                })
                : []
        }]
    };

    const barOption = {
        title: { text: t('status.crawlHistory7d'), left: 'center', textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'axis' },
        grid: { top: 40, left: 50, right: 30, bottom: 30 },
        xAxis: { type: 'category', data: crawls?.history?.map((h) => h.date) || [] },
        yAxis: { type: 'value' },
        series: [{
            data: crawls?.history?.map((h) => h.count) || [],
            type: 'bar',
            itemStyle: { color: '#5090d0', borderRadius: [4, 4, 0, 0] }
        }]
    };

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                <Title level={2} style={{ margin: 0 }}>
                    <DashboardOutlined /> {t('status.title')}
                </Title>
                <div style={{ flex: 1 }} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    {t('common.refresh')}
                </Button>
            </div>

            <Row gutter={[16, 16]}>
                <Col xs={24} sm={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('status.serverStatus')}
                            value={status?.status || t('status.running')}
                            valueStyle={{ color: '#3f8600' }}
                            prefix={<CheckCircleOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={24} sm={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('status.uptime')}
                            value={status?.uptime ? Math.floor(status.uptime / 60) : 0}
                            suffix={t('status.minutes')}
                            prefix={<ClockCircleOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={24} sm={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('status.totalUrls')}
                            value={index?.urls?.total || 0}
                            prefix={<DatabaseOutlined />}
                        />
                    </Card>
                </Col>
                <Col xs={24} sm={12} md={6}>
                    <Card>
                        <Statistic
                            title={t('status.p2pPeers')}
                            value={peers?.peers?.length || 0}
                            prefix={<ClusterOutlined />}
                        />
                    </Card>
                </Col>
            </Row>

            <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
                <Col xs={24} md={12}>
                    <Card title={t('status.crawlStatus')}>
                        {crawls?.byStatus && Object.keys(crawls.byStatus).length > 0 ? (
                            <ReactECharts option={pieOption} style={{ height: 300 }} />
                        ) : (
                            <Empty text={t('status.noCrawlData')} />
                        )}
                    </Card>
                </Col>
                <Col xs={24} md={12}>
                    <Card title={t('status.crawlHistory')}>
                        {crawls?.history && crawls.history.length > 0 ? (
                            <ReactECharts option={barOption} style={{ height: 300 }} />
                        ) : (
                            <Empty text={t('status.noHistory')} />
                        )}
                    </Card>
                </Col>
            </Row>

            <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
                <Col xs={24} md={12}>
                    <Card title={t('status.indexStats')}>
                        <Row gutter={[16, 16]}>
                            <Col span={12}>
                                <Statistic
                                    title={t('status.uniqueUrls')}
                                    value={index?.urls?.total || 0}
                                    prefix={<DatabaseOutlined />}
                                />
                            </Col>
                            <Col span={12}>
                                <Statistic
                                    title={t('status.totalWords')}
                                    value={index?.index?.words || index?.index?.totalWords || 0}
                                    prefix={<RiseOutlined />}
                                />
                            </Col>
                            <Col span={12}>
                                <Statistic
                                    title={t('status.rwiEntries')}
                                    value={index?.index?.rwi || 0}
                                />
                            </Col>
                            <Col span={12}>
                                <Statistic
                                    title={t('status.citations')}
                                    value={index?.urls?.citations || 0}
                                />
                            </Col>
                        </Row>
                        {index?.urls?.byStatus && (
                            <div style={{ marginTop: 16 }}>
                                <Text type="secondary">{t('status.byStatus')}</Text>
                                <div style={{ marginTop: 8 }}>
                                    {Object.entries(index.urls.byStatus).map(([k, v]) => {
                                        const labelMap = {
                                            indexed: t('status.byStatusIndexed'),
                                            failed: t('status.byStatusFailed'),
                                            pending: t('status.byStatusPending')
                                        };
                                        return (
                                            <Tag key={k} color="blue" style={{ marginBottom: 4 }}>
                                                {labelMap[k] || k}: {v}
                                            </Tag>
                                        );
                                    })}
                                </div>
                            </div>
                        )}
                    </Card>
                </Col>
                <Col xs={24} md={12}>
                    <Card title={t('status.serverConfig')}>
                        <Table
                            size="small"
                            pagination={false}
                            dataSource={status ? Object.entries(status).map(([k, v]) => ({
                                key: k,
                                name: k,
                                value: typeof v === 'object' ? JSON.stringify(v) : String(v)
                            })).slice(0, 12) : []}
                            columns={[
                                { title: t('status.property'), dataIndex: 'name', key: 'name' },
                                { title: t('status.value'), dataIndex: 'value', key: 'value', ellipsis: true }
                            ]}
                        />
                    </Card>
                </Col>
            </Row>
        </div>
    );
}

function Empty({ text }) {
    return (
        <div style={{ textAlign: 'center', padding: 32, color: '#999' }}>
            <DatabaseOutlined style={{ fontSize: 32, color: '#ddd' }} />
            <div style={{ marginTop: 8 }}>{text}</div>
        </div>
    );
}
