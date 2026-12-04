// src/pages/CrawlPage.jsx
// 兼容入口：/crawl 路由与 ErrorBoundary 的注释都引用这个名字，实际实现已经
// 拆到 pages/crawl/ 下的控制台与各分区面板。保持纯 re-export，不要再往这里加代码。
export { default } from './crawl/CrawlConsole.jsx';
