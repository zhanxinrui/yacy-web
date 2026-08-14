// src/pages/SearchPage.jsx
// Search page - equivalent to htroot/yacysearch.html
import React, { useEffect, useState } from 'react';
import { Input, Select, Button, Card, Row, Col, Typography, Tag, Space, Spin, Empty, Pagination, Divider, Switch, Tooltip } from 'antd';
import { SearchOutlined, GlobalOutlined, LinkOutlined, FileTextOutlined, BulbOutlined, ClockCircleOutlined } from '@ant-design/icons';
import { useSearchParams, useNavigate, useParams } from 'react-router-dom';
import dayjs from 'dayjs';
import { searchApi } from '../services/api.js';

const { Title, Text, Paragraph } = Typography;

const RANKINGS = [
    { value: 'default', label: 'Default' },
    { value: 'bm25', label: 'BM25' },
    { value: 'tfidf', label: 'TF-IDF' },
    { value: 'freshness', label: 'Freshness' },
    { value: 'popularity', label: 'Popularity' }
];

function highlight(text, query) {
    if (!text || !query) return text;
    const terms = query
        .split(/\s+/)
        .filter((t) => t.length > 1)
        .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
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

export default function SearchPage() {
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

    // Debounced suggest
    useEffect(() => {
        if (!q || q.length < 2) {
            setAutocomplete([]);
            return;
        }
        const t = setTimeout(async () => {
            try {
                const res = await searchApi.suggest(q);
                setAutocomplete(res.data.suggestions || []);
            } catch (_) { setAutocomplete([]); }
        }, 250);
        return () => clearTimeout(t);
    }, [q]);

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
        } catch (e) {
            setResults({ error: e.message, results: [], totalResults: 0 });
        }
        setLoading(false);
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
                    placeholder="Search the decentralized web..."
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onSearch={onSearch}
                    enterButton={<><SearchOutlined /> Search</>}
                    allowClear
                />
                {autocomplete.length > 0 && (
                    <Card size="small" style={{ marginTop: 4 }}>
                        <Space wrap>
                            <Text type="secondary">Suggestions:</Text>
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
                    options={RANKINGS}
                    style={{ width: 160 }}
                    placeholder="Ranking"
                />
                <Input
                    placeholder="Filter by domain (e.g. example.com)"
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
                <Empty description="No results found">
                    {didYouMean && (
                        <Paragraph>
                            Did you mean:{' '}
                            <a onClick={() => onSearch(didYouMean)} style={{ fontWeight: 600 }}>
                                {didYouMean}
                            </a>?
                        </Paragraph>
                    )}
                </Empty>
            )}

            {!loading && results && results.results && results.results.length > 0 && (
                <>
                    <div style={{ marginBottom: 16, color: '#666' }}>
                        About <b>{results.totalResults.toLocaleString()}</b> results
                        {results.durationMs && (
                            <span> ({results.durationMs} ms)</span>
                        )}
                    </div>

                    {results.results.map((r, i) => (
                        <Card key={r.urlHash || r.hash || i} className="search-result-card" bordered={false}>
                            <div className="result-title">
                                <a href={r.url} target="_blank" rel="noreferrer">
                                    {r.title || r.url}
                                </a>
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
                                            <FileTextOutlined /> {Math.round(r.size / 1024)} KB
                                        </span>
                                    )}
                                    {r.language && <Tag color="cyan">{r.language}</Tag>}
                                    {r.score != null && (
                                        <Tooltip title="Relevance score">
                                            <Tag>score: {r.score.toFixed(3)}</Tag>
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
                            showTotal={(t) => `Total ${t} results`}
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
                            <Title level={4}>Start searching</Title>
                            <Text type="secondary">
                                Enter a query above to search the decentralized web index.
                            </Text>
                        </div>
                    }
                />
            )}
        </div>
    );
}
