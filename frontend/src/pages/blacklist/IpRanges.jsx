// src/pages/blacklist/IpRanges.jsx
// IP 段（CIDR）黑名单面板。
//
// 与 URL 规则分开放是必须的：两者的判定完全不同（地址区间比较 vs 正则匹配），
// 混在一张表里会让用户以为写 `example.com` 也能被区间匹配拦住。
import React, { useEffect, useState } from 'react';
import {
    Alert, Button, Card, Input, Popconfirm, Space, Switch, Table, Tag, Tooltip, Typography, message
} from 'antd';
import { DeleteOutlined, PlusOutlined, ReloadOutlined, QuestionCircleOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { blacklistApi } from '../../services/api.js';
import { useTranslation } from '../../hooks/useTranslation.js';

const { Text } = Typography;
const { TextArea } = Input;

// A line that is not a range and not an address is almost always a hostname
// that got pasted out of an abuse mail. Telling the user "names are not what
// this table matches" is more useful than reporting `invalid_cidr` at them.
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export default function IpRanges() {
    const { t } = useTranslation();
    const [rows, setRows] = useState([]);
    const [total, setTotal] = useState(0);
    const [hits, setHits] = useState({});
    const [denyTotal, setDenyTotal] = useState(null);
    const [loading, setLoading] = useState(false);
    const [onlyActive, setOnlyActive] = useState(false);
    const [single, setSingle] = useState({ cidr: '', description: '' });
    const [bulk, setBulk] = useState('');
    const [busy, setBusy] = useState(false);
    const [report, setReport] = useState(null); // { added, updated, errors }

    const load = async () => {
        setLoading(true);
        try {
            const res = await blacklistApi.ipList({ activatedOnly: onlyActive });
            setRows(res.data.entries || []);
            setTotal(res.data.total || 0);
            setHits(res.data.ruleHits || {});
            setDenyTotal(res.data.hits?.ipBlacklisted ?? null);
        } catch (e) {
            message.error(t('blacklistPage.ipLoadFailed') + ': ' + (e.response?.data?.error || e.message));
        }
        setLoading(false);
    };

    useEffect(() => {
        load();
        // `onlyActive` is a query parameter, so flipping it must re-request;
        // an empty dep list would keep showing disabled rules under the filter.
    }, [onlyActive]);

    // One request for the whole paste. The server reports each line on its
    // own, so a typo in the middle of forty ranges costs that one line and
    // not the batch -- which is also why the result is kept on screen as an
    // Alert instead of a toast that disappears while the list is being fixed.
    const submit = async (items) => {
        if (!items.length) return;
        setBusy(true);
        try {
            const res = await blacklistApi.ipAdd(items);
            const r = res.data;
            setReport(r);
            setBulk('');
            message.success(t('blacklistPage.ipAddOk', { added: (r.added || []).length, updated: (r.updated || []).length }));
            load();
        } catch (e) {
            // 400 here means NOTHING landed (the route only answers 400 when
            // every line failed), so the per-line errors are the whole story.
            const data = e.response?.data;
            if (data?.errors) {
                setReport(data);
                message.error(t('blacklistPage.ipAddFailed'), 6);
            } else {
                message.error(t('blacklistPage.failed') + ': ' + (data?.error || e.message), 6);
            }
        }
        setBusy(false);
    };

    const onAddSingle = () => {
        const cidr = single.cidr.trim();
        if (!cidr) return;
        submit([{ cidr, description: single.description.trim() || null, source: 'manual' }]);
        setSingle({ cidr: '', description: '' });
    };

    const onAddBulk = () => {
        const seen = new Set();
        const items = [];
        for (const line of bulk.split(/\r?\n/)) {
            const raw = line.trim();
            if (!raw || raw.startsWith('#')) continue;
            // Split on whitespace so "10.0.0.0/8  office vlan" pasted from a
            // table keeps the trailing text as the description.
            const [cidr, ...rest] = raw.split(/\s+/);
            if (seen.has(cidr.toLowerCase())) continue;
            seen.add(cidr.toLowerCase());
            items.push({ cidr, description: rest.join(' ') || null, source: 'paste' });
        }
        submit(items);
    };

    const onResolve = async () => {
        const host = single.cidr.trim();
        if (!host) return;
        setBusy(true);
        try {
            const res = await blacklistApi.ipResolve({ host, description: single.description.trim() || null });
            message.success(t('blacklistPage.ipResolveOk', { host, added: (res.data.added || []).join(', ') }));
            setReport({ added: res.data.added || [], updated: [], errors: res.data.errors || [] });
            load();
        } catch (e) {
            const data = e.response?.data;
            // A name that resolves to nothing, or a lookup that failed, are
            // different from "you typed junk" and must not read the same.
            if (data?.error === 'no_addresses') message.warning(t('blacklistPage.ipResolveNoAnswer', { host }), 6);
            else if (data?.error === 'dns_failed') message.error(t('blacklistPage.ipResolveDnsFailed', { host }), 6);
            else message.error(t('blacklistPage.ipResolveFailed') + ': ' + (data?.error || e.message), 6);
        }
        setBusy(false);
    };

    const onToggle = async (row, activated) => {
        try {
            await blacklistApi.ipSetActivated(row.id, activated);
            setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, activated: activated ? 1 : 0 } : r)));
        } catch (e) {
            message.error(t('blacklistPage.failed') + ': ' + (e.response?.data?.error || e.message));
        }
    };

    const onRemove = async (row) => {
        try {
            await blacklistApi.ipRemove(row.id);
            message.success(t('blacklistPage.deleteSuccess'));
            load();
        } catch (e) {
            const code = e.response?.data?.error;
            // 404 means the row was already deleted somewhere else. Reload
            // rather than leaving a dead row in front of the user.
            if (code === 'not_found') {
                message.warning(t('blacklistPage.ipAlreadyGone'));
                load();
                return;
            }
            message.error(t('blacklistPage.deleteFailed') + ': ' + (code || e.message));
        }
    };

    const columns = [
        {
            title: t('blacklistPage.ipCidr'),
            dataIndex: 'cidr',
            key: 'cidr',
            render: (c) => <Text code>{c}</Text>
        },
        {
            title: t('blacklistPage.ipDescription'),
            dataIndex: 'description',
            key: 'description',
            ellipsis: true,
            render: (d) => d || <Text type="secondary">-</Text>
        },
        {
            title: (
                <Space size={4}>
                    {t('blacklistPage.ipHits')}
                    <Tooltip title={t('blacklistPage.ipHitsTip')}>
                        <QuestionCircleOutlined style={{ color: '#999' }} />
                    </Tooltip>
                </Space>
            ),
            key: 'hits',
            width: 100,
            sorter: (a, b) => (hits[String(a.id)] || 0) - (hits[String(b.id)] || 0),
            render: (_, r) => {
                const n = hits[String(r.id)] || 0;
                return n
                    ? <Tag color="volcano">{n}</Tag>
                    : <Text type="secondary">0</Text>;
            }
        },
        {
            title: t('blacklistPage.source'),
            dataIndex: 'source',
            key: 'source',
            width: 110,
            render: (s) => s || 'manual'
        },
        {
            title: t('blacklistPage.created'),
            dataIndex: 'created_at',
            key: 'created_at',
            width: 130,
            render: (v) => (v ? dayjs(v).format('YYYY-MM-DD HH:mm') : '-')
        },
        {
            title: t('blacklistPage.ipEnabled'),
            dataIndex: 'activated',
            key: 'activated',
            width: 80,
            render: (a, r) => (
                <Switch size="small" checked={!!a} onChange={(v) => onToggle(r, v)} />
            )
        },
        {
            title: t('blacklistPage.actionsLabel'),
            key: 'actions',
            width: 70,
            render: (_, r) => (
                <Popconfirm title={t('blacklistPage.ipRemoveConfirm', { cidr: r.cidr })} onConfirm={() => onRemove(r)}>
                    <Button danger size="small" icon={<DeleteOutlined />} />
                </Popconfirm>
            )
        }
    ];

    const looksLikeHost = HOSTNAME_RE.test(single.cidr.trim());

    return (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 16 }}>
            <Card title={t('blacklistPage.ipAddEntry')}>
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                    <Alert
                        type="info"
                        showIcon
                        message={t('blacklistPage.ipScopeTitle')}
                        description={t('blacklistPage.ipScopeBody')}
                    />
                    <Input
                        addonBefore="CIDR"
                        value={single.cidr}
                        placeholder="192.168.99.0/24"
                        onChange={(e) => setSingle(s => ({ ...s, cidr: e.target.value }))}
                        onPressEnter={onAddSingle}
                    />
                    <Input
                        value={single.description}
                        placeholder={t('blacklistPage.ipDescriptionPlaceholder')}
                        onChange={(e) => setSingle(s => ({ ...s, description: e.target.value }))}
                        onPressEnter={onAddSingle}
                    />
                    <Space wrap>
                        <Button type="primary" icon={<PlusOutlined />} loading={busy} disabled={!single.cidr.trim()} onClick={onAddSingle}>
                            {t('blacklistPage.addToBlacklist')}
                        </Button>
                        {/* Offered only for a name: for a range it would do a
                            pointless lookup and then pin one address where the
                            user meant a whole block. */}
                        {looksLikeHost && (
                            <Button loading={busy} onClick={onResolve}>
                                {t('blacklistPage.ipResolveBtn')}
                            </Button>
                        )}
                    </Space>
                    <div>
                        <Text type="secondary" style={{ fontSize: 12 }}>{t('blacklistPage.ipBulkHint')}</Text>
                        <TextArea
                            rows={5}
                            value={bulk}
                            placeholder={'10.0.0.0/8\r\n172.16.0.0/12  office vlan\r\n# comment lines are skipped'}
                            onChange={(e) => setBulk(e.target.value)}
                        />
                        <Button icon={<PlusOutlined />} loading={busy} disabled={!bulk.trim()} onClick={onAddBulk} block style={{ marginTop: 8 }}>
                            {t('blacklistPage.ipAddBulk')}
                        </Button>
                    </div>
                    {report && (report.errors?.length || report.added?.length || report.updated?.length) ? (
                        <Alert
                            type={report.errors?.length ? (report.added?.length || report.updated?.length ? 'warning' : 'error') : 'success'}
                            showIcon
                            message={t('blacklistPage.ipReportTitle', {
                                added: (report.added || []).length,
                                updated: (report.updated || []).length,
                                failed: (report.errors || []).length
                            })}
                            description={report.errors?.length ? (
                                <ul style={{ margin: 0, paddingLeft: 18 }}>
                                    {report.errors.map((er, i) => (
                                        <li key={`${er.input}-${i}`}>
                                            <Text code>{er.input || '-'}</Text> {er.error}
                                        </li>
                                    ))}
                                </ul>
                            ) : null}
                        />
                    ) : null}
                </Space>
            </Card>

            <Card
                title={
                    <Space>
                        <span>{t('blacklistPage.ipListTitle')} ({total})</span>
                        {denyTotal !== null && (
                            <Tooltip title={t('blacklistPage.ipHitsTip')}>
                                <Tag color={denyTotal ? 'volcano' : 'default'}>
                                    {t('blacklistPage.ipDenyTotal')}: {denyTotal}
                                </Tag>
                            </Tooltip>
                        )}
                        <div style={{ flex: 1 }} />
                        <Text type="secondary" style={{ fontSize: 12 }}>{t('blacklistPage.ipOnlyActive')}</Text>
                        <Switch size="small" checked={onlyActive} onChange={setOnlyActive} />
                        <Button size="small" icon={<ReloadOutlined />} onClick={load} loading={loading} />
                    </Space>
                }
            >
                <Table
                    rowKey="id"
                    size="small"
                    loading={loading}
                    dataSource={rows}
                    columns={columns}
                    pagination={{ pageSize: 10, showSizeChanger: false }}
                    locale={{ emptyText: t('blacklistPage.ipEmpty') }}
                />
            </Card>
        </div>
    );
}
