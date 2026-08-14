// src/mcp/mcpServer.js
// MCP (Model Context Protocol) server. Exposes YaCy as MCP tools for AI agents.
// Mirrors net.yacy.http.servlets.MCPSearchServlet
import crypto from 'crypto';
import { getSearchEngine } from '../search/SearchEngine.js';
import { getCrawlManager } from '../crawler/CrawlSwitchboard.js';
import { getSwitchboard } from '../core/Switchboard.js';
import { getPeerManager } from '../peer/PeerManager.js';

const MCP_PROTOCOL_VERSION = '2024-11-05';

export const TOOLS = [
    {
        name: 'search',
        description: 'Search the local YaCy index. Returns a list of matching documents with title, URL, snippet, and metadata.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search query string' },
                limit: { type: 'integer', description: 'Maximum number of results (default 10)', default: 10 },
                offset: { type: 'integer', description: 'Result offset for pagination', default: 0 },
                contentDom: { type: 'string', description: 'Restrict results to this host' },
                language: { type: 'string', description: 'Filter by language code (e.g. en, de, fr)' }
            },
            required: ['query']
        }
    },
    {
        name: 'crawl',
        description: 'Start a crawl job from a seed URL. Returns crawl job ID.',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'Seed URL to start crawling' },
                depth: { type: 'integer', description: 'Maximum crawl depth (default 1)', default: 1 },
                maxPages: { type: 'integer', description: 'Maximum pages to fetch (default 100)', default: 100 }
            },
            required: ['url']
        }
    },
    {
        name: 'index_stats',
        description: 'Get index statistics (number of documents, words, hosts).',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'crawl_status',
        description: 'Get status of crawl jobs.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'integer', description: 'Optional crawl job ID; if omitted, lists all' }
            }
        }
    },
    {
        name: 'peer_list',
        description: 'List known peer nodes.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'system_status',
        description: 'Get YaCy system status: memory, uptime, counts, network info.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'suggest',
        description: 'Get auto-completion suggestions for a query prefix.',
        inputSchema: {
            type: 'object',
            properties: { prefix: { type: 'string', description: 'Word prefix to complete' } },
            required: ['prefix']
        }
    }
];

export class MCPServer {
    constructor() {
        this.search = getSearchEngine();
        this.crawl = getCrawlManager();
        this.switchboard = getSwitchboard();
        this.peers = getPeerManager();
    }

    /**
     * Handle a JSON-RPC 2.0 MCP request.
     */
    handleRequest(request) {
        const { method, params, id } = request || {};
        try {
            switch (method) {
                case 'initialize':
                    return this._result(id, {
                        protocolVersion: MCP_PROTOCOL_VERSION,
                        serverInfo: { name: 'yacy-mcp-server', version: '2.0.0' },
                        capabilities: { tools: {} }
                    });
                case 'notifications/initialized':
                    return null; // no response for notifications
                case 'tools/list':
                    return this._result(id, { tools: TOOLS });
                case 'tools/call':
                    return this._handleToolCall(id, params);
                case 'ping':
                    return this._result(id, {});
                default:
                    return this._error(id, -32601, `Method not found: ${method}`);
            }
        } catch (e) {
            return this._error(id, -32603, `Internal error: ${e.message}`);
        }
    }

    _handleToolCall(id, params) {
        if (!params || !params.name) return this._error(id, -32602, 'Missing params.name');
        const { name, arguments: args = {} } = params;
        let result;
        switch (name) {
            case 'search':
                result = this._toolSearch(args);
                break;
            case 'crawl':
                result = this._toolCrawl(args);
                break;
            case 'index_stats':
                result = this._toolIndexStats();
                break;
            case 'crawl_status':
                result = this._toolCrawlStatus(args);
                break;
            case 'peer_list':
                result = this._toolPeerList();
                break;
            case 'system_status':
                result = this._toolSystemStatus();
                break;
            case 'suggest':
                result = this._toolSuggest(args);
                break;
            default:
                return this._error(id, -32602, `Unknown tool: ${name}`);
        }
        return this._result(id, {
            content: [
                { type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }
            ],
            isError: false
        });
    }

    _toolSearch(args) {
        const event = this.search.search(args.query, {
            limit: args.limit || 10,
            offset: args.offset || 0,
            contentDom: args.contentDom,
            language: args.language
        });
        return {
            query: event.query,
            total: event.results.totalCount,
            offset: event.results.offset,
            results: event.results.items.map(i => ({
                title: i.title,
                url: i.url,
                snippet: i.snippet,
                host: i.host,
                score: i.score
            }))
        };
    }

    _toolCrawl(args) {
        const crawlId = this.crawl.createCrawl({
            name: `mcp-crawl-${Date.now()}`,
            baseUrl: args.url,
            depth: args.depth || 1,
            maxPages: args.maxPages || 100
        });
        return { crawlId, status: 'queued', url: args.url };
    }

    _toolIndexStats() {
        const status = this.switchboard.status();
        return {
            urls: status.urls,
            index: status.index,
            citations: status.citations,
            crawls: status.crawls
        };
    }

    _toolCrawlStatus(args) {
        if (args.id) {
            return this.crawl.getCrawl(args.id);
        }
        return this.crawl.listCrawls({ limit: 50 });
    }

    _toolPeerList() {
        return {
            self: this.peers.myProfile(),
            peers: this.peers.listPeers({ limit: 50 }),
            stats: this.peers.peerStats()
        };
    }

    _toolSystemStatus() {
        return this.switchboard.status();
    }

    _toolSuggest(args) {
        const suggestions = this.search.suggest(args.prefix || '');
        return { prefix: args.prefix, suggestions };
    }

    _result(id, result) {
        return { jsonrpc: '2.0', id, result };
    }
    _error(id, code, message) {
        return { jsonrpc: '2.0', id, error: { code, message } };
    }
}

let _instance = null;
export function getMCPServer() {
    if (!_instance) _instance = new MCPServer();
    return _instance;
}
