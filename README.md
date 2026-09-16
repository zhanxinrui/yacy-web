# YaCy Node — Decentralized Search Engine

A complete, modern **Node.js port** of the [YaCy](https://github.com/yacy/yacy_search_server) P2P decentralized search engine. Same features, same htroot templates, same servlet surface — but a single binary, no JVM, no Java, no Jetty.

> YaCy is a free, open-source, fully decentralized search engine. Each peer indexes the web, indexes itself, and shares its index with other peers. YaCy Node preserves all of that behaviour and adds a modern React + Vite admin console.

## Features

| Subsystem | Implementation |
|-----------|----------------|
| Crawler   | Multi-threaded web crawler with `robots.txt`, politeness, depth limits |
| Parser    | HTML / JSON / XML / RSS / text tokenizer & language detection |
| Index     | SQLite (FTS5) reverse-word index with citations |
| Search    | BM25 / TF-IDF / freshness / popularity ranking + did-you-mean + suggest |
| P2P       | Peer manager with seed list refresh, peer profiles, peer ping |
| Auth      | JWT + session + bcrypt-style hashed accounts + admin roles |
| Bookmarks | Per-user bookmarks with tags & full-text search |
| Messages  | Peer-to-peer message board (public / private / broadcast) |
| Blacklist | URL / domain / host / IP / keyword / regex / MIME blocking |
| Solr API  | `/solr/select`, `/solr/schema`, `/solr/suggest`, `/solr/admin/ping` |
| MCP       | JSON-RPC 2.0 MCP server with 7 tools for AI agents |
| AI/RAG    | Context retrieval, prompt builder, answer composition |
| Proxy     | `/proxy?url=…` URL fetcher with size/timeouts |
| Templates | YaCy-compatible `#{list}#…#{/list}#`, `#[…|…]#`, `#%include%#` |
| WebSocket | Real-time stats stream at `/ws` |
| Frontend  | Vite + React 18 + Ant Design + ECharts |

## Project layout

```
yacy-web/
├── backend/                  # Express server
│   ├── src/
│   │   ├── index.js          # main entry
│   │   ├── config/           # ConfigManager + SB constants
│   │   ├── core/             # Switchboard, serverSwitch, serverObjects
│   │   ├── db/               # SQLite schema + URL/word stores
│   │   ├── document/         # parsers, tokenizer, HTML toolkit
│   │   ├── crawler/          # HTTPLoader + CrawlSwitchboard
│   │   ├── search/           # SearchEngine + ranking profiles
│   │   ├── peer/             # PeerManager
│   │   ├── auth/             # AuthService + middleware
│   │   ├── template/         # YaCy template engine
│   │   ├── servlets/         # all htroot servlet handlers (88+)
│   │   ├── api/              # /api REST routes
│   │   ├── solr/             # Solr-compatible API
│   │   ├── mcp/              # MCP JSON-RPC server
│   │   ├── ai/               # RAG helpers
│   │   ├── proxy/            # URL proxy
│   │   ├── data/             # bookmarks, messages, blacklist, dict
│   │   └── log/              # ConcurrentLog
│   ├── defaults/yacy.conf    # default config (port, peer, etc.)
│   ├── htroot/               # original YaCy HTML templates (194 files)
│   └── data/                 # runtime data (auto-created)
├── frontend/                 # Vite + React app
│   ├── src/
│   │   ├── App.jsx           # routes + sidebar
│   │   ├── main.jsx
│   │   ├── pages/            # 14 page components
│   │   ├── services/api.js   # axios + named exports per domain
│   │   ├── stores/auth.js    # zustand auth store
│   │   └── styles/global.css
│   ├── vite.config.js
│   └── index.html
├── package.json              # monorepo scripts
└── README.md
```

## Quick start

```bash
# 1. install dependencies (backend + frontend)
npm run setup

# 2. start backend + frontend in dev mode (two terminals)
npm run dev:backend     # http://localhost:8091
npm run dev:frontend    # http://localhost:5173 (proxies to backend)

# 3. (or) build frontend once and start backend in production mode
npm run start:prod      # http://localhost:8091 (serves the built React app)
```

Open the admin console at <http://localhost:8091>.
Default credentials: `admin` / `yacy` (change them under **Configuration → Accounts**).

## API surface

### REST (under `/api/*`)

| Method | Path | Description |
|--------|------|-------------|
| GET    | `/api/status` | System stats (server, memory, urls, index, peers, crawls, …) |
| GET    | `/api/version` | Service version |
| GET    | `/api/health` | Liveness probe |
| GET    | `/api/ping` | Returns `{ pong }` |
| GET    | `/api/search?q=…&limit=…&offset=…` | Full-text search |
| GET    | `/api/suggest?q=…` | Autocomplete suggestions |
| GET    | `/api/didyoumean?q=…` | Spelling suggestions |
| GET    | `/api/index/stats` | Index statistics |
| GET    | `/api/index/urls?limit=…&offset=…` | Browse URLs |
| GET    | `/api/index/url/:hash` | URL detail |
| DELETE | `/api/index/url/:hash` | Delete a URL |
| POST   | `/api/index/clear` | Clear index |
| GET    | `/api/crawl/list` | List crawl jobs |
| GET    | `/api/crawl/stats` | Crawl stats + byStatus + history |
| POST   | `/api/crawl/create` | Start a crawl |
| GET    | `/api/crawl/:id` | Crawl detail |
| POST   | `/api/crawl/:id/pause` | Pause a crawl |
| POST   | `/api/crawl/:id/resume` | Resume a crawl |
| DELETE | `/api/crawl/:id` | Delete a crawl |
| POST   | `/api/auth/login` | Issue JWT |
| POST   | `/api/auth/logout` | Invalidate session |
| GET    | `/api/auth/me` | Current account |
| GET    | `/api/auth/accounts` | List accounts |
| POST   | `/api/auth/accounts` | Create account |
| DELETE | `/api/auth/accounts/:username` | Delete account |
| GET    | `/api/peers` | List peers + stats |
| GET    | `/api/peers/profile` | My peer profile |
| POST   | `/api/peers/refresh` | Refresh seed list |
| GET    | `/api/bookmarks` | List my bookmarks |
| POST   | `/api/bookmarks` | Add bookmark |
| DELETE | `/api/bookmarks` | Remove bookmark |
| GET    | `/api/messages` | List messages |
| POST   | `/api/messages` | Post message |
| GET    | `/api/blacklist` | List blacklist entries |
| POST   | `/api/blacklist` | Add blacklist entry |
| DELETE | `/api/blacklist` | Remove blacklist entry |
| GET    | `/api/config` | All config keys |
| GET    | `/api/config/:key` | Single config value |
| POST   | `/api/config/:key` | Set config value |
| DELETE | `/api/config/:key` | Delete config key |
| POST   | `/api/ai/rag` | RAG context retrieval |
| POST   | `/api/ai/prompt` | Build LLM prompt |
| POST   | `/api/ai/answer` | Compose RAG answer |
| GET    | `/api/logs` | Event log |
| GET    | `/proxy?url=…` | Fetch URL through the node |

### Solr-compatible (under `/solr/*`)

| Endpoint | Notes |
|----------|-------|
| `GET /solr/select?q=…&rows=…&start=…&fl=…&fq=…&sort=…&hl=…&defType=…` | Solr select, translated to FTS5 |
| `GET /solr/suggest?prefix=…` | Suggestions |
| `GET /solr/schema` | Field definitions |
| `GET /solr/admin/ping` | Returns `{ status: "OK" }` |

### MCP (Model Context Protocol — JSON-RPC 2.0 at `POST /mcp`)

| Tool | Description |
|------|-------------|
| `search` | Search the local index |
| `crawl` | Start a crawl |
| `index_stats` | Index statistics |
| `crawl_status` | Get a crawl's status |
| `peer_list` | List known peers |
| `system_status` | Get system status |
| `suggest` | Query suggestions |

Example:

```bash
curl -X POST http://localhost:8091/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"decentralized","limit":5}}}'
```

### WebSocket (`ws://host:port/ws`)

Real-time push of `/api/status` every 5 seconds:

```json
{ "type": "status", "payload": { ... full status object ... } }
```

Send `{"type":"ping"}` → receive `{"type":"pong", "t":<timestamp>}`.

### YaCy-compatible servlets

All original YaCy htroot URLs (`Status_p.html`, `Network_p.html`, `Crawler_p.html`, `IndexBrowser_p.html`, `ConfigAccounts_p.html`, …) are served by the same Express server, rendered through the YaCy-compatible template engine. If a URL does not match a servlet, the request falls back to the React SPA index.

## React pages (UI)

| Route | Page | Description |
|-------|------|-------------|
| `/` | Home | Landing page with search hero + system stats |
| `/search` | Search | Full-text search with filters, pagination, snippets, suggest |
| `/status` | Status | Server / memory / index / peer dashboard |
| `/crawl` | Crawler | Create / pause / resume / delete crawl jobs |
| `/index` | Index Browser | Browse and manage indexed URLs |
| `/network` | Network | P2P peer list + profile + seed refresh |
| `/bookmarks` | Bookmarks | Per-user bookmark manager |
| `/messages` | Messages | Public / private peer messages |
| `/ai` | AI / RAG | Context retrieval / prompt / answer |
| `/performance` | Performance | Real-time memory, CPU, peer activity charts |
| `/blacklist` | Blacklist | URL / domain / host / IP / regex blocklists |
| `/config` | Configuration | Server config + account management |
| `/api-explorer` | API Explorer | Try out Solr, MCP and REST APIs in the browser |
| `/login` | Login | JWT login form |

## Configuration

All runtime config lives in `backend/defaults/yacy.conf` (port, peer name, limits, etc.). You can also change any value at runtime via the UI (**Configuration → Server config**) or via the API (`/api/config/:key`). Persisted to `backend/data/yacy.runtime.conf`.

Key keys:

```
port               8091
host               0.0.0.0
admin.account.username   admin
admin.account.password   yacy
peer.name          YaCyNode-<hash>
peer.type          publicpeer
crawler.maxDepth   3
crawler.maxPages   10000
crawler.threads    4
index.maxWordLen   64
search.maxResults  100
```

## Default data locations

| Path | Content |
|------|---------|
| `backend/data/DATA/INDEX/yacy-index.db` | SQLite index |
| `backend/data/DATA/yacy.runtime.conf` | Persisted config |
| `backend/data/LOGS/` | Log files |
| `backend/data/DATA/<other>.db` | Per-table sqlite files (legacy compat) |

## Development

```bash
# hot-reload backend
npm run dev:backend

# hot-reload frontend
npm run dev:frontend

# build frontend for production
npm run build:frontend

# start everything (production)
npm run start:prod
```

The backend listens on **8091** by default (changed from the Java original's 8090 to avoid collisions with OrbStack / Docker). The frontend dev server runs on **5173** and proxies `/api`, `/solr`, `/mcp`, `/htroot` and `/ws` to the backend.

## Desktop app (Electron)

A bundled desktop wrapper lives under `electron/`. The Electron main process boots the Node backend **in-process** (same address space, single SQLite handle, WebSocket on the same port), waits for `/api/health`, then opens a `BrowserWindow` pointed at it. Data lives under Electron's standard `app.getPath('userData')` so it survives reinstalls and upgrades.

```bash
# Run the desktop app against the dev backend (HMR on both sides)
npm run dev:backend       # in one terminal
npm run electron:dev      # in another — auto-waits for /api/health

# Run with an embedded backend (useful for testing the packaged layout)
npm run electron:dev:embed

# Build installers
npm run electron:build:mac      # → release/YaCy Node-2.0.0-arm64.dmg
npm run electron:build:win      # → release/YaCy Node-Setup-2.0.0.exe (NSIS)
npm run electron:build:linux    # → release/YaCy Node-2.0.0.AppImage
```

### What ships in the installer

| Path                                          | Purpose                                              |
|-----------------------------------------------|------------------------------------------------------|
| `resources/app.asar`                          | `electron/main.js` + built `frontend/dist/`         |
| `resources/app/backend/`                      | Backend source + its own `node_modules/` (express, ws, better-sqlite3, …) |
| `resources/app/backend/defaults/yacy.*`       | Server-switch config files (no secrets)              |
| `resources/app/backend/htroot/`               | YaCy-compatible template assets                      |
| `extra` (NSIS only)                          | Per-user `DATA/` written on first run                |

Runtime data (the `DATA/` tree with the SQLite index, logs, crawl cache) is **never** packed — it is generated under `app.getPath('userData')/DATA/` the first time the user launches the installer.

### Cross-platform notes

- **Windows installer** needs `makensis` to build, which is bundled in `electron-builder` and runs under Wine on macOS. macOS users typically see a 100–300 MB Wine download on the first build (cached under `~/.cache/electron-builder/wine/` on this repo, or `~/Library/Caches/electron-builder/wine/` by default).
- **better-sqlite3** ships prebuilt binaries for every supported platform inside `node_modules/better-sqlite3/prebuilds/`, so the same installer works on Windows x64, macOS arm64/x64, and major Linux distributions without any local compilation.
- **Code signing is disabled** by default — Windows shows "Unknown publisher", macOS Gatekeeper will need `xattr -d com.apple.quarantine /Applications/YaCy\ Node.app`. Drop a certificate in `CSC_LINK` / `CSC_KEY_PASSWORD` to opt in.

### Sandbox / CI caveats

- Electron's post-install script downloads the platform binary to `~/.cache/electron/`. On a sandboxed CI runner where that path is read-only, set `npm_config_cache=.npm-cache` and `electron_config_cache=.cache/electron` to redirect both npm and the Electron download to writable directories.
- The macOS DMG stage uses `hdiutil`, the Windows stage uses Wine — both may fail in a sandbox that blocks Mach ports. In that case run `electron-builder --dir` (or `--win --dir`) to ship the unpacked `Contents/Resources/` / `win-unpacked/` tree as a portable bundle, and have a Windows machine finish the NSIS step.

## License

GPL-2.0-or-later — same as the original YaCy project.
