# Windows 内网开发环境搬迁指南

把整套 YaCy Node 开发环境从 macOS / Linux 搬到一台 Windows 内网机器，
不依赖任何 `dmg` / `exe` 安装包，直接 `git clone` → `npm install` → `npm run dev` 即可跑通。

> **适用场景**：开发机在内网无法访问 GitHub Releases / npm 公网，但能 clone 仓库源码；
> 或者你想在内网 Windows 上做二次开发、调试 native 模块（better-sqlite3），
> 又不想每次改一行代码都重新打 `exe` 安装包再跑一遍安装。

---

## 0. 总览（TL;DR）

```powershell
# 在一台全新的 Windows 上：
git clone <你的仓库地址> C:\work\yacy-web
cd C:\work\yacy-web

# 安装 Node 20+ （见 §1）
node --version   # 必须 >= 20

# 安装所有依赖
npm run setup

# 重建 native 模块（better-sqlite3 编译成 Windows ABI）
npm run rebuild:native

# 起 dev：后端 8091 + 前端 5180
npm run dev
```

打开浏览器访问 <http://localhost:5180> 即可。
后端 REST 单独访问：<http://localhost:8091/api/health>。

> **不用 Electron 也能跑后端 + 前端。** Electron 只是把这两者装进一个桌面壳，
> 纯开发模式不需要它。本文档默认走"裸 Node + Vite"路线。

---

## 1. 安装 Node.js

### 1.1 推荐版本

| 组件         | 版本要求                | 备注                                   |
|--------------|-------------------------|----------------------------------------|
| Node.js      | **>= 20.0.0**（推荐 22 LTS） | 项目 `package.json` engines 字段       |
| npm          | 跟随 Node 自带（>= 10） | 不要装 yarn，会和 lockfile 冲突         |
| Python       | 3.10+（仅在编译时需要）  | 预编译产物不需要；只有自编译 sqlite 才用 |
| MSVC Build Tools | 最新版（仅在编译时需要） | 同上，better-sqlite3 优先走预编译       |

### 1.2 安装步骤

推荐用 [nvm-windows](https://github.com/coreybutler/nvm-windows)：

```powershell
nvm install 22
nvm use 22
node --version   # v22.x.x
npm --version
```

如果公司环境断网、装不了 nvm，直接下载 `node-v22.x.x-win-x64.zip` 解压到
`C:\node\` 并把 `C:\node\` 加到 PATH 即可。

### 1.3 npm 镜像（如果需要）

```powershell
npm config set registry https://registry.npmmirror.com
# 验证
npm ping
```

---

## 2. 拉代码

```powershell
# 任意目录
git clone <repo-url> C:\work\yacy-web
cd C:\work\yacy-web
```

> 如果仓库在内网 Gitea / GitLab，请把 `<repo-url>` 换成对应的地址。
> SSH key 配好之后，建议也把 `git config --global core.autocrlf input`
> 设为 false，避免行尾转换导致 shell 脚本炸掉。

---

## 3. 安装依赖

### 3.1 一键安装（推荐）

```powershell
npm run setup
```

等价于：

```powershell
npm install --prefix backend
npm install --prefix frontend
```

### 3.2 单独安装

```powershell
# 后端（含 better-sqlite3 native）
npm install --prefix backend

# 前端
npm install --prefix frontend
```

> 后端依赖里有 **`better-sqlite3`**，需要 native binding。
> 它的 npm 包自带 Windows 预编译产物（`prebuild-install` 会自动下载），
> 通常不需要装 Visual Studio。如果预编译下载失败，再走 §3.3。

### 3.3 手动编译 better-sqlite3（备选）

只有当 §3.1 / §3.2 跑完报 `prebuild-install` 失败时才需要：

```powershell
npm install --prefix backend --build-from-source
```

需要先装：

* **Visual Studio Build Tools 2022**（勾选 "Desktop development with C++"）
* **Python 3.10+**（VS Installer 也可以一起装）

```powershell
# 验证工具链
where cl
where python
```

> 编译耗时较长（5–10 分钟），首次构建一次后即可。
> 之后改了任何 native 模块的源码才需要重编。

---

## 4. 重建 native 模块（可选）

`rebuild:native` 是给 **Electron** 用的（让 better-sqlite3 的 ABI 匹配 Electron 的 Node 版本）。
纯 Node 开发**不需要**执行这一步。文档保留是因为排错时可能用得上。

```powershell
npm run rebuild:native
```

执行逻辑（见 [`scripts/rebuild-native.js`](../scripts/rebuild-native.js)）：

1. 检测 `better-sqlite3` 位置
2. 用 `@electron/rebuild` 重新编译
3. 把 ABI 改成 Electron 的（当前项目 Electron 32 = ABI 128）

如果想跑 Electron 开发模式（`npm run electron:dev`）才需要这一步。
**纯后端 + Vite 开发不需要。**

---

## 5. 启动开发服务器

### 5.1 一键启动（后端 + 前端同时起）

```powershell
npm run dev
```

等价于（见 [`package.json`](../package.json) 的 `scripts`）：

```powershell
npm run dev:backend    # 后端，监听 :8091
npm run dev:frontend   # 前端 Vite，监听 :5180，proxy /api → 8091
```

打开 <http://localhost:5180> 即看到完整 UI。

### 5.2 分两个窗口启动（看日志更清楚）

PowerShell 窗口 1 — 后端：

```powershell
cd C:\work\yacy-web
npm run dev:backend
```

PowerShell 窗口 2 — 前端：

```powershell
cd C:\work\yacy-web
npm run dev:frontend
```

后端启动后会打印：

```
[STARTUP] HTTP server listening on http://0.0.0.0:8091
[STARTUP] WebSocket on ws://0.0.0.0:8091/ws
[STARTUP] Solr API at http://0.0.0.0:8091/solr/select
[STARTUP] MCP at http://0.0.0.0:8091/mcp
```

前端 Vite 会打印：

```
  VITE v5.4.x  ready in 1xx ms
  ➜  Local:   http://localhost:5180/
  ➜  Network: http://<your-ip>:5180/
```

> 后端默认监听 `0.0.0.0:8091`，意味着同一内网的其他机器也能直接访问
> `http://<windows-ip>:8091` / `:5180`，方便多端调试。
> 如果只想本机访问，启动前加 `set YACY_HOST=127.0.0.1`。

### 5.3 仅启动后端（无 UI）

```powershell
npm run start --prefix backend
```

等价于 `node backend/src/index.js`，监听 :8091。
适合做接口调试、CI 集成测试。

---

## 6. 关键端口与目录

| 用途           | 端口  | 路径 / URL                                  |
|----------------|-------|---------------------------------------------|
| 前端 Vite dev  | 5180  | <http://localhost:5180>                     |
| 后端 HTTP API  | 8091  | <http://localhost:8091/api/health>          |
| 后端 Solr      | 8091  | <http://localhost:8091/solr/select>         |
| 后端 MCP       | 8091  | <http://localhost:8091/mcp>                 |
| WebSocket      | 8091  | `ws://localhost:8091/ws`                    |
| 数据目录(dev)  | -     | `backend/data/DATA/`（sqlite、settings）|
| 配置           | -     | `backend/data/DATA/SETTINGS/yacy.conf`      |
| 默认值         | -     | `backend/defaults/yacy.conf`                |

> 想换端口就改 `backend/defaults/yacy.conf` 里的 `port = 8091`。
> 前端 Vite 端口改 `frontend/vite.config.js` 里的 `server.port`。

### 6.1 Electron 安装版的数据目录（重要）

`npm run dev` 跑的是开发模式，**`data.dir` 解析到仓库里的 `backend/data/`**，
跟着代码走。**`YaCy Node-Setup-*.exe` 安装版则完全不同**：

| 平台    | 安装位置（默认）                                        | 数据位置（持久）                                  |
|---------|--------------------------------------------------------|---------------------------------------------------|
| Windows | `%LOCALAPPDATA%\Programs\YaCy Node\`（per-user）        | `%APPDATA%\YaCy Node\DATA\`                      |
| macOS   | `/Applications/YaCy Node.app`                          | `~/Library/Application Support/YaCy Node/DATA/`  |
| Linux   | (取决于 AppImage 挂载点)                               | `~/.config/YaCy Node/DATA/`                      |

关键点：**NSIS 安装器不会触碰数据目录**（`deleteAppDataOnUninstall: false`），
所以**重新安装 / 升级 / 卸载重装**都保留已爬取的内容和设置。

打开 Help → Open data folder 可以直接跳到数据目录。

#### 历史背景：v1 → v2 升级路径

v1 的 build 因为一个 config 路径解析 bug，会把数据写到安装目录下
（`<install>/resources/app/backend/data/DATA`）。如果用户是先卸载 v1 再安装 v2，
那部分数据就随安装目录一起没了 —— 这是 **v1 的 bug**，不是 v2 删的。

v2 启动时会自动做以下两件事：

1. **迁移**：如果新数据目录是空的，但安装目录下还有遗留的旧数据，会自动拷贝过去。
2. **备份**：每次启动都会在 `%APPDATA%\YaCy Node\BACKUPS\yacy-data-<时间戳>\`
   下做一次完整快照，保留最近两份。Help → Open backups folder 可以打开。

---

## 7. 防火墙放行（如果需要从其他机器访问）

PowerShell（管理员）：

```powershell
New-NetFirewallRule -DisplayName "YaCy Node Dev Backend" -Direction Inbound -LocalPort 8091 -Protocol TCP -Action Allow
New-NetFirewallRule -DisplayName "YaCy Node Dev Frontend" -Direction Inbound -LocalPort 5180 -Protocol TCP -Action Allow
```

或图形化：`控制面板 → Windows Defender 防火墙 → 高级设置 → 入站规则 → 新建规则 → 端口`。

---

## 8. 内网扫描 / 自动站点发现

开发服务器跑起来之后，CrawlPage → 自动索引卡片里有：

* **扫描局域网** 按钮（独立端点 `POST /api/autodiscovery/lan/scan`）
  - 不会等定时节流，按下立即触发
  - 默认扫描本机所有 IPv4 接口所在 /24
  - 可手动指定 prefix（如 `192.168.1, 10.0.0`）和 CIDR（24/25/26）
* **接口标签** 显示当前机器的 IPv4 地址 + 子网大小
* **结果列表** 展示每个发现的主机的 `IP:port` + HTTP 状态码 + 延迟
* 纯 IP 内网主机（没有 DNS 域名）会直接以 `http://192.168.x.x:port/` 形式入队

> **并发保护**：服务端用 `p-limit` 限制 64 路并发请求，
> 单次扫描最多探测 1024 个 IP，超出会截断并在响应里返回 `truncated: true`。
> 单次扫描最多发现 64 台主机入队（避免 DDoS 自己 DB）。

### 8.1 验证 LAN 扫描

启动 dev 服务器后另开一个终端：

```powershell
curl -X POST http://localhost:8091/api/autodiscovery/lan/scan `
     -H "Content-Type: application/json" `
     -d "{}"
```

返回示例：

```json
{
  "success": true,
  "interfaces": [
    {"name":"以太网","address":"192.168.1.20","netmask":"255.255.255.0","cidr":24,"prefix":"192.168.1","subnetSize":254}
  ],
  "total": 254,
  "found": [
    {"url":"http://192.168.1.5:8080/","ip":"192.168.1.5","port":8080,"status":200,"latencyMs":12}
  ],
  "crawlId": 7,
  "prefixes": ["192.168.1"],
  "cidr": 24
}
```

---

## 9. 常见坑

### 9.1 `better-sqlite3` 加载报错

```
Error: The module '\\?\C:\...\better-sqlite3.node' was compiled against a different Node.js version
```

说明 npm 自动下了和当前 Node 不匹配的预编译。
**解法**：

```powershell
# 1) 删掉旧的 binding
rd /s /q backend\node_modules\better-sqlite3\build

# 2) 重装，让 prebuild-install 重新匹配
npm install --prefix backend

# 或者从源码编译（需要 VS + Python）：
npm install --prefix backend --build-from-source
```

### 9.2 Vite proxy 不通 / 跨域

前端 `/api/*` 走的是 Vite proxy（`vite.config.js` 里写了）。
如果改了后端端口或主机，要同步修改 `frontend/vite.config.js` 里的 `proxy.target`。

### 9.3 `npm run setup` 卡在 `better-sqlite3 install`

通常是因为要下载 Windows prebuild。给 npm 设个超时：

```powershell
npm config set fetch-timeout 600000
npm config set fetch-retries 5
```

或者设镜像后重试：

```powershell
npm config set registry https://registry.npmmirror.com
```

### 9.4 想清空数据重新来

```powershell
# 停掉 dev
# 删除数据目录（注意：会清空所有索引！）
rd /s /q backend\data\DATA
# 重启会自动用 defaults/yacy.conf 重建
npm run dev
```

### 9.5 想跑 Electron 桌面壳（可选）

如果想用 Electron 壳包起来调试：

```powershell
# 需要先装 Electron
npm install

# 然后
npm run electron:dev
```

> 注意：**Electron 32 内置的 Node ABI 是 128**，和系统 Node 不一样。
> 所以 `npm run electron:dev` 之前必须先 `npm run rebuild:native`。
> 但 **纯 dev 后端 + 前端不需要 Electron**，跳过这一步即可。

---

## 10. 推荐的 Windows 工具链

| 工具               | 用途                             | 推荐                                  |
|--------------------|----------------------------------|---------------------------------------|
| 终端               | 运行命令                         | [Windows Terminal](https://aka.ms/terminal) |
| Shell              | 类 Unix 体验                     | Git for Windows 自带 Git Bash          |
| 编辑器             | 写代码                           | VS Code                                |
| VS Code 扩展       | 调试                             | ESLint + Prettier + Node Debugger       |
| 进程查看           | 端口占用 / 进程管理              | PowerShell `Get-Process` / `netstat -ano` |
| HTTP 调试          | 调 API                           | VS Code REST Client 扩展               |

---

## 11. 总结对照表

| 我想要…                                  | 跑这个命令                                                |
|------------------------------------------|-----------------------------------------------------------|
| 安装所有依赖                             | `npm run setup`                                            |
| 跑后端 + 前端 dev（不要 Electron）       | `npm run dev`                                              |
| 单独跑后端                                | `npm run dev:backend`                                      |
| 单独跑前端                                | `npm run dev:frontend`                                     |
| 触发一次自动站点发现                      | `curl -X POST http://localhost:8091/api/autodiscovery/run`  |
| 立刻扫描当前局域网（不等定时）            | `curl -X POST http://localhost:8091/api/autodiscovery/lan/scan` |
| 跑测试                                    | `npm test --prefix backend`                                |
| 重建 better-sqlite3 给 Electron          | `npm run rebuild:native`                                   |
| 打 Windows 安装包（mac / Win 都行）      | `npm run electron:build:win`                               |
| 打 macOS dmg 安装包（只在 mac 上跑）     | `npm run electron:build:mac`                               |
| 跑 Electron 桌面壳                        | `npm run electron:dev`                                     |

> **再次强调**：除了"打安装包"和"跑 Electron 壳"这两件事需要 Windows / macOS 专用流程，
> 其他所有日常开发动作都和 macOS / Linux 完全一样。

---

## 12. 同时产出 dmg 和 exe 安装包

> **如果用户最终想要"双端安装包"而不是裸 dev**：项目根目录的 `package.json` 已经
> 配好了两条产线，互不干扰。

### 12.1 在 mac 上交叉打包 Windows exe

```bash
# macOS 终端（PowerShell 也行）
cd <repo>
npm run electron:build:win
```

这条命令做三件事：

1. `npm run build:frontend` —— 把 Vite 产物 build 到 `frontend/dist/`
2. `node scripts/build-windows-native.js` —— 下载 better-sqlite3 v11.10.0 的
   win32-x64 + Electron v128 预编译，替换本机 arm64 binding
3. `electron-builder --win nsis --x64` —— 生成 NSIS 安装包到 `release/YaCy Node-Setup-2.0.0.exe`

> **首次跑会下载 Wine**（约 300 MB，缓存到 `~/Library/Caches/electron-builder/`），
> 之后再跑就走缓存。如果内网环境装不了 Wine，可以跳过 Windows 端，把 dmg 单独发布。

### 12.2 在 Windows 上打 Windows exe（推荐正式发布用）

```powershell
cd C:\work\yacy-web
npm run electron:build:win
```

`build-windows-native.js` 在 Windows 上跑会走 `prebuild-install` 自动下载匹配 ABI 的预编译，
**不需要** Wine。产物和 mac 端交叉打包完全一致。

### 12.3 在 mac 上打 mac dmg

```bash
npm run electron:build:mac
```

做两件事：

1. `npm run rebuild:native` —— 把 better-sqlite3 重新编译成 macOS ABI
2. `electron-builder --mac` —— 产出 `release/YaCy Node-2.0.0-arm64.dmg`
   （Apple Silicon；如要打 x64 加 `--x64`）

> **首次跑会要求 Apple Developer ID 证书**做签名。如果只是内部分发可以跳过签名，
> 安装时会提示"未知开发者"，右键 → 打开即可。

### 12.4 在 Linux 上打 Windows exe（CI 友好）

GitHub Actions / GitLab CI 上跑：

```yaml
- name: Build Windows installer
  run: |
    npm ci
    npm run setup
    npm run electron:build:win
  env:
    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}   # 用于下载 better-sqlite3 预编译
```

### 12.5 产物清单

跑完两个 build 后，`release/` 目录会长这样：

```
release/
├── YaCy Node-2.0.0-arm64.dmg          # macOS Apple Silicon 安装包（~115 MB）
├── YaCy Node-2.0.0-arm64.dmg.blockmap # dmg 增量更新块图
├── YaCy Node-Setup-2.0.0.exe          # Windows x64 NSIS 安装包（~95 MB）
├── YaCy Node-Setup-2.0.0.exe.blockmap # exe 增量更新块图
├── mac-arm64/YaCy Node.app/           # macOS 解包后的 .app（可用于直接双击调试）
├── win-unpacked/                      # Windows 解包后的 portable 版本
└── latest.yml / latest-mac.yml        # electron-updater 用的版本元数据
```

> **注意**：两个 build **不要并行**跑，因为它们都写 `release/`。先打 dmg，再打 exe（或反过来）。

### 12.6 验证产物

**mac dmg**：

```bash
hdiutil verify "release/YaCy Node-2.0.0-arm64.dmg"      # dmg 完整性
hdiutil attach "release/YaCy Node-2.0.0-arm64.dmg"      # 挂载看内容
```

**Windows exe**：

```powershell
# PowerShell 用 7z / expand 看 NSIS 内部
& "C:\Program Files\7-Zip\7z.exe" l "release\YaCy Node-Setup-2.0.0.exe"

# 关键文件必须存在：
Get-Item release\win-unpacked\YaCy Node.exe
Get-Item release\win-unpacked\resources\app\backend\node_modules\better-sqlite3\build\Release\better_sqlite3.node
```

第二个文件必须是 `PE32+ DLL x86-64`（ABI=128），不是 macOS 的 `Mach-O arm64`，
否则装到 Windows 上启动会报 NODE_MODULE_VERSION 错。