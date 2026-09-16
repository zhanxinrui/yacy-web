// src/pages/SearchPage.jsx
// Search page - equivalent to htroot/yacysearch.html
import React, { useEffect, useState } from 'react';
import { Input, Select, Button, Card, Row, Col, Typography, Tag, Space, Spin, Empty, Pagination, Divider, Switch, Tooltip, message as AntMessage } from 'antd';
import { SearchOutlined, GlobalOutlined, LinkOutlined, FileTextOutlined, BulbOutlined, ClockCircleOutlined, CloudDownloadOutlined, HomeOutlined, ThunderboltOutlined, FireOutlined, ReloadOutlined } from '@ant-design/icons';
import { useSearchParams, useNavigate, useParams } from 'react-router-dom';
import dayjs from 'dayjs';
import { searchApi } from '../services/api.js';
import { useTranslation } from '../hooks/useTranslation.js';

const { Title, Text, Paragraph } = Typography;

function RANKINGS(t) {
    return [
        { value: 'default', label: t('searchPage.rankingDefault') },
        { value: 'bm25', label: t('searchPage.rankingBm25') },
        { value: 'tfidf', label: t('searchPage.rankingTfidf') },
        { value: 'freshness', label: t('searchPage.rankingFreshness') },
        { value: 'popularity', label: t('searchPage.rankingPopularity') }
    ];
}

function highlight(text, query) {
    if (!text || !query) return text;
    const terms = query
        .split(/\s+/)
        .filter((term) => term.length > 1)
        .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!terms.length) return text;
    // text.split with a single capture-group regex returns alternating
    // [non-match, match, non-match, match, ...]. Use index parity instead of
    // re-testing the regex, which has a stateful `lastIndex` that breaks
    // when called twice in a row.
    const pattern = new RegExp(`(${terms.join('|')})`, 'gi');
    const parts = text.split(pattern);
    return parts.map((p, i) =>
        i % 2 === 1 ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>
    );
}

// Map a public source name (as exposed by /api/search.public.sources)
// to a short label for tooltips and result tags.
const SOURCE_LABELS = {
    hn: 'HackerNews',
    stackexchange: 'StackExchange',
    ddg: 'DuckDuckGo',
    wikipedia: 'Wikipedia',
    openalex: 'OpenAlex',
    crossref: 'CrossRef',
    arxiv: 'arXiv'
};
const SOURCE_COLORS = {
    hn: 'volcano',
    stackexchange: 'geekblue',
    ddg: 'orange',
    wikipedia: 'magenta',
    openalex: 'gold',
    crossref: 'purple',
    arxiv: 'red'
};
function _sourceLabel(name) {
    return SOURCE_LABELS[name] || name;
}
function _sourceColor(name) {
    return SOURCE_COLORS[name] || 'cyan';
}

export default function SearchPage() {
    const { t } = useTranslation();
    const [params, setParams] = useSearchParams();
    const navigate = useNavigate();
    const initialQ = params.get('q') || '';
    const [q, setQ] = useState(initialQ);
    const [results, setResults] = useState(null);
    const [loading, setLoading] = useState(false);
    const [page, setPage] = useState(parseInt(params.get('page') || '1', 10));
    const [pageSize, setPageSize] = useState(parseInt(params.get('count') || '10', 10));
    const [ranking, setRanking] = useState(params.get('ranking') || 'default');
    const [contentDom, setContentDom] = useState(params.get('contentdom') || '');
    const [didYouMean, setDidYouMean] = useState(null);
    const [autocomplete, setAutocomplete] = useState([]);
    // Trending searches (top queries in the last 24h, with fallback to
    // local index word frequency). Loaded once on mount.
    const [trending, setTrending] = useState([]);
    // Cache snapshot for the header "cache" badge. Refreshed after every
    // search so the user can see whether the result came from memory.
    const [cacheStats, setCacheStats] = useState(null);

    // Debounced suggest
    useEffect(() => {
        if (!q || q.length < 2) {
            setAutocomplete([]);
            return;
        }
        const timer = setTimeout(async () => {
            try {
                const res = await searchApi.suggest(q);
                setAutocomplete(res.data.suggestions || []);
            } catch (_) { setAutocomplete([]); }
        }, 250);
        return () => clearTimeout(timer);
    }, [q]);

    // Trending searches — load once on mount.
    useEffect(() => {
        (async () => {
            try {
                const res = await searchApi.trending();
                setTrending(res.data.suggestions || []);
            } catch (_) { /* ignore */ }
        })();
    }, []);

    // Run search
    useEffect(() => {
        const query = params.get('q');
        if (!query) {
            setResults(null);
            return;
        }
        runSearch();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [params.toString()]);

    const runSearch = async () => {
        const query = params.get('q');
        if (!query) return;
        setLoading(true);
        try {
            const res = await searchApi.search(query, {
                limit: pageSize,
                offset: (page - 1) * pageSize,
                ranking,
                contentdom: contentDom || undefined
            });
            setResults(res.data);
            // Did-you-mean
            if (res.data.totalResults === 0) {
                try {
                    const dym = await searchApi.didYouMean(query);
                    if (dym.data.suggestions && dym.data.suggestions.length) {
                        setDidYouMean(dym.data.suggestions[0]);
                    } else {
                        setDidYouMean(null);
                    }
                } catch (_) { setDidYouMean(null); }
            } else {
                setDidYouMean(null);
            }
            // Refresh the cache snapshot in the background so the header
            // badge shows the latest hit/miss counters.
            try {
                const cache = await searchApi.cache();
                setCacheStats(cache.data);
            } catch (_) { /* ignore */ }
        } catch (e) {
            setResults({ error: e.message, results: [], totalResults: 0 });
        }
        setLoading(false);
    };

    // Force a fresh fetch by setting ?refresh=1 on the URL — the backend
    // honors this flag and bypasses both LRU caches for one request.
    const onRefresh = async () => {
        const query = params.get('q');
        if (!query) return;
        setLoading(true);
        try {
            const res = await searchApi.search(query, {
                limit: pageSize,
                offset: (page - 1) * pageSize,
                ranking,
                contentdom: contentDom || undefined,
                refresh: 1
            });
            setResults(res.data);
            try {
                const cache = await searchApi.cache();
                setCacheStats(cache.data);
            } catch (_) { /* ignore */ }
            AntMessage.success(t('searchPage.refreshed'));
        } catch (e) {
            AntMessage.error(String(e.message || e));
        }
        setLoading(false);
    };

    // Admin: clear both caches. Disabled when no auth available.
    const onClearCache = async () => {
        try {
            const res = await searchApi.clearCache();
            setCacheStats(res.data);
            AntMessage.success(t('searchPage.cacheCleared'));
        } catch (e) {
            AntMessage.error(String(e.message || e));
        }
    };

    const onSearch = (value) => {
        if (!value) return;
        const next = new URLSearchParams();
        next.set('q', value);
        next.set('page', '1');
        setParams(next);
        setQ(value);
    };

    const onPageChange = (p, ps) => {
        const next = new URLSearchParams(params);
        next.set('page', String(p));
        next.set('count', String(ps));
        setParams(next);
        setPage(p);
        setPageSize(ps);
    };

    return (
        <div style={{ maxWidth: 960, margin: '0 auto' }}>
            <div className="search-input" style={{ margin: '16px auto 24px' }}>
                <Input.Search
                    size="large"
                    placeholder={t('searchPage.inputPlaceholder')}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onSearch={onSearch}
                    enterButton={<><SearchOutlined /> {t('searchPage.enterButton')}</>}
                    allowClear
                />
                {autocomplete.length > 0 && (
                    <Card size="small" style={{ marginTop: 4 }}>
                        <Space wrap>
                            <Text type="secondary">{t('searchPage.suggestions')}</Text>
                            {autocomplete.slice(0, 5).map((s) => (
                                <Tag
                                    key={s}
                                    color="blue"
                                    style={{ cursor: 'pointer' }}
                                    onClick={() => onSearch(s)}
                                >
                                    {s}
                                </Tag>
                            ))}
                        </Space>
                    </Card>
                )}
            </div>

            <div style={{ marginBottom: 16, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <Select
                    value={ranking}
                    onChange={setRanking}
                    options={RANKINGS(t)}
                    style={{ width: 160 }}
                    placeholder={t('searchPage.ranking')}
                />
                <Input
                    placeholder={t('searchPage.filterPlaceholder')}
                    value={contentDom}
                    onChange={(e) => setContentDom(e.target.value)}
                    onPressEnter={() => onSearch(q)}
                    style={{ width: 240 }}
                />
            </div>

            {loading && (
                <div style={{ textAlign: 'center', padding: 48 }}>
                    <Spin size="large" />
                </div>
            )}

            {!loading && results && results.totalResults === 0 && (
                <Empty description={t('searchPage.noResults')}>
                    {didYouMean && (
                        <Paragraph>
                            {t('searchPage.didYouMean')}{' '}
                            <a onClick={() => onSearch(didYouMean)} style={{ fontWeight: 600 }}>
                                {didYouMean}
                            </a>?
                        </Paragraph>
                    )}
                </Empty>
            )}

            {!loading && results && results.results && results.results.length > 0 && (
                <>
                    <div style={{ marginBottom: 16, color: '#666', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                        <span>
                            {t('searchPage.resultsCount', { count: results.totalResults.toLocaleString() })}
                            {results.durationMs && (
                                <span> ({t('searchPage.durationMs', { ms: results.durationMs })})</span>
                            )}
                        </span>
                        {results.p2p && !results.p2p.disabled && (
                            <Tooltip
                                title={
                                    results.p2p.peers && results.p2p.peers.length
                                        ? results.p2p.peers
                                              .filter(p => p.ok)
                                              .slice(0, 6)
                                              .map(p => `• ${p.peer} (${p.items} 结果, ${p.durationMs}ms)`)
                                              .join('\n') +
                                          (results.p2p.peers.length > 6 ? `\n... 共 ${results.p2p.peers.length} 个节点` : '')
                                        : t('searchPage.p2pHint')
                                }
                            >
                                <Tag icon={<GlobalOutlined />} color="purple">
                                    {t('searchPage.p2pBadge', {
                                        ok: results.p2p.okCount,
                                        total: results.p2p.peerCount,
                                        remote: results.p2p.remoteCount || 0
                                    })}
                                </Tag>
                            </Tooltip>
                        )}
                        {results.public && !results.public.disabled && (
                            <Tooltip
                                title={
                                    results.public.sources && results.public.sources.length
                                        ? results.public.sources
                                              .map(p => `• ${_sourceLabel(p.name)}${p.ok ? ` (${p.items} 结果, ${p.durationMs}ms)` : ` ⚠ ${(p.error || 'fail').slice(0, 60)}`}`)
                                              .join('\n')
                                        : t('searchPage.publicSearchHint')
                                }
                            >
                                <Tag
                                    icon={<CloudDownloadOutlined />}
                                    color={results.public.okCount > 0 ? 'cyan' : 'default'}
                                >
                                    {t('searchPage.publicBadge', {
                                        ok: results.public.okCount,
                                        total: results.public.peerCount,
                                        remote: results.public.remoteCount || 0
                                    })}
                                </Tag>
                            </Tooltip>
                        )}
                        {results.local && results.local.count > 0 && (
                            <Tag icon={<HomeOutlined />} color="default">
                                {t('searchPage.localBadge', { count: results.local.count })}
                            </Tag>
                        )}
                        {/* Cache badge — shows whether the response was served
                            from the LRU. Helps the user understand why repeated
                            queries feel instant. */}
                        {cacheStats && (
                            <Tooltip
                                title={
                                    results.p2p && results.p2p.cacheHit
                                        ? t('searchPage.cacheHitP2pHint')
                                        : results.public && results.public.cacheHit
                                            ? t('searchPage.cacheHitPublicHint')
                                            : t('searchPage.cacheMissHint')
                                }
                            >
                                <Tag
                                    icon={<ThunderboltOutlined />}
                                    color={
                                        (results.p2p && results.p2p.cacheHit) ||
                                        (results.public && results.public.cacheHit)
                                            ? 'green'
                                            : 'default'
                                    }
                                >
                                    {t('searchPage.cacheBadge', {
                                        hitRate: Math.round(
                                            ((cacheStats.public?.hitRate || 0) +
                                                (cacheStats.p2p?.hitRate || 0)) /
                                                2 * 100
                                        ),
                                        size:
                                            (cacheStats.public?.size || 0) +
                                            (cacheStats.p2p?.size || 0)
                                    })}
                                </Tag>
                            </Tooltip>
                        )}
                        <Tooltip title={t('searchPage.refreshHint')}>
                            <Button
                                size="small"
                                icon={<ReloadOutlined />}
                                onClick={onRefresh}
                                loading={loading}
                            >
                                {t('searchPage.refresh')}
                            </Button>
                        </Tooltip>
                    </div>

                    {results.results.map((r, i) => (
                        <Card key={r.urlHash || r.hash || i} className="search-result-card" bordered={false}>
                            <div className="result-title">
                                <a href={r.url} target="_blank" rel="noreferrer">
                                    {r.title || r.url}
                                </a>
                                {r.source === 'remote' && (
                                    <Tooltip title={r.peerAddress ? `来自节点 ${r.peer}` : '来自 P2P 网络'}>
                                        <Tag
                                            color="purple"
                                            icon={<CloudDownloadOutlined />}
                                            style={{ marginLeft: 8, fontSize: 11 }}
                                        >
                                            P2P · {r.peer || t('searchPage.remotePeer')}
                                        </Tag>
                                    </Tooltip>
                                )}
                                {['hn', 'stackexchange', 'ddg', 'wikipedia'].includes(r.source) && (
                                    <Tooltip title={`来自 ${_sourceLabel(r.source)} 公共搜索`}>
                                        <Tag
                                            color={_sourceColor(r.source)}
                                            icon={<CloudDownloadOutlined />}
                                            style={{ marginLeft: 8, fontSize: 11 }}
                                        >
                                            {_sourceLabel(r.source)}
                                        </Tag>
                                    </Tooltip>
                                )}
                                {r.source === 'local' && (
                                    <Tooltip title={t('searchPage.localIndexHint')}>
                                        <Tag
                                            color="default"
                                            icon={<HomeOutlined />}
                                            style={{ marginLeft: 8, fontSize: 11 }}
                                        >
                                            {t('searchPage.localIndex')}
                                        </Tag>
                                    </Tooltip>
                                )}
                            </div>
                            <div className="result-url">
                                <LinkOutlined /> {r.url}
                            </div>
                            <div className="result-snippet">
                                {highlight(r.snippet || r.description || '', q)}
                            </div>
                            <div style={{ marginTop: 8, fontSize: 12, color: '#888' }}>
                                <Space size="middle">
                                    {r.size && (
                                        <span>
                                            <FileTextOutlined /> {Math.round(r.size / 1024)} {t('searchPage.size')}
                                        </span>
                                    )}
                                    {r.language && <Tag color="cyan">{r.language}</Tag>}
                                    {r.score != null && (
                                        <Tooltip title={t('searchPage.relevanceScore')}>
                                            <Tag>{t('searchPage.scoreLabel')}: {r.score.toFixed(3)}</Tag>
                                        </Tooltip>
                                    )}
                                    {r.lastModified && (
                                        <span>
                                            <ClockCircleOutlined /> {dayjs(r.lastModified).format('YYYY-MM-DD')}
                                        </span>
                                    )}
                                </Space>
                            </div>
                        </Card>
                    ))}

                    <div style={{ textAlign: 'center', marginTop: 24 }}>
                        <Pagination
                            current={page}
                            pageSize={pageSize}
                            total={results.totalResults}
                            showSizeChanger
                            showTotal={(tot) => t('searchPage.paginationTotal', { total: tot })}
                            pageSizeOptions={['10', '20', '50', '100']}
                            onChange={onPageChange}
                        />
                    </div>
                </>
            )}

            {!loading && !results && (
                <Empty
                    image={<BulbOutlined style={{ fontSize: 64, color: '#ddd' }} />}
                    description={
                        <div>
                            <Title level={4}>{t('searchPage.startSearching')}</Title>
                            <Text type="secondary">
                                {t('searchPage.startSearchingHint')}
                            </Text>
                        </div>
                    }
                >
                    {trending.length > 0 && (
                        <div style={{ marginTop: 16, maxWidth: 720, margin: '16px auto 0' }}>
                            <Divider style={{ margin: '12px 0' }}>
                                <Space>
                                    <FireOutlined style={{ color: '#fa541c' }} />
                                    {t('searchPage.trending')}
                                </Space>
                            </Divider>
                            <Space wrap size={[8, 8]} style={{ justifyContent: 'center' }}>
                                {trending.map((s, i) => (
                                    <Tag
                                        key={s}
                                        color={i === 0 ? 'red' : i < 3 ? 'orange' : 'default'}
                                        style={{ cursor: 'pointer', padding: '4px 10px', fontSize: 13 }}
                                        onClick={() => onSearch(s)}
                                    >
                                        {s}
                                    </Tag>
                                ))}
                            </Space>
                        </div>
                    )}
                </Empty>
            )}
        </div>
    );
}