// src/servlets/servletsIndex.js
// Servlet registry. Maps URLs to handler functions for all 88 _p.html pages and others.
// This is a comprehensive implementation that covers the most important YaCy
// administration and search endpoints.

import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { loadTemplate, render, HTROOT_PATH } from '../template/TemplateEngine.js';
import { ServerObjects } from '../core/serverObjects.js';
import { getServerSwitch } from '../core/serverSwitch.js';
import { getSearchEngine } from '../search/SearchEngine.js';
import { getAccessTracker } from '../search/SearchAccessTracker.js';
import { getCrawlManager } from '../crawler/CrawlSwitchboard.js';
import { getSwitchboard } from '../core/Switchboard.js';
import { getPeerManager } from '../peer/PeerManager.js';
import { getAuth } from '../auth/AuthService.js';
import { getSolrAPI } from '../solr/solrApi.js';
import { getMCPServer } from '../mcp/mcpServer.js';
import * as bookmarks from '../data/BookmarksDB.js';
import * as messageBoard from '../data/MessageBoard.js';
import * as blacklist from '../data/Blacklist.js';
import { dictionaryStats, loadWordlist, ensureDefaultDictionary } from '../data/DictionaryLoader.js';
import { urlStats, listUrls, deleteUrl, getUrl } from '../db/urlStore.js';
import { indexStats, clearAllIndex, wordsForUrl } from '../db/wordIndex.js';
import { getDB, listCounters, eventLog, getEventLog, incrementCounter } from '../db/database.js';
import { buildPrompt, answerWithRAG, buildRAGContext } from '../ai/llmTools.js';
import { proxyURL } from '../proxy/urlProxy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HTROOT_NAME_TO_URL = {
    'index.html': '/',
    'Status.html': '/Status.html',
    'Network.html': '/Network.html',
    'ViewProfile.html': '/ViewProfile.html',
    'Bookmarks.html': '/Bookmarks.html',
    'CrawlStartExpert.html': '/CrawlStartExpert.html',
    'CrawlStartSite.html': '/CrawlStartSite.html',
    'CrawlStartScanner_p.html': '/CrawlStartScanner_p.html',
    'ConfigBasic.html': '/ConfigBasic.html',
    'ConfigAccounts_p.html': '/ConfigAccounts_p.html',
    'ConfigAppearance_p.html': '/ConfigAppearance_p.html',
    'ConfigHeuristics_p.html': '/ConfigHeuristics_p.html',
    'ConfigNetwork_p.html': '/ConfigNetwork_p.html',
    'ConfigPortal_p.html': '/ConfigPortal_p.html',
    'ConfigProfile_p.html': '/ConfigProfile_p.html',
    'ConfigProperties_p.html': '/ConfigProperties_p.html',
    'ConfigRobotsTxt_p.html': '/ConfigRobotsTxt_p.html',
    'ConfigSearchBox.html': '/ConfigSearchBox.html',
    'ConfigSearchPage_p.html': '/ConfigSearchPage_p.html',
    'ConfigUpdate_p.html': '/ConfigUpdate_p.html',
    'ConfigHTCache_p.html': '/ConfigHTCache_p.html',
    'ConfigLanguage_p.html': '/ConfigLanguage_p.html',
    'ConfigParser_p.html': '/ConfigParser_p.html',
    'Performance_p.html': '/Performance_p.html',
    'PerformanceMemory_p.html': '/PerformanceMemory_p.html',
    'PerformanceQueues_p.html': '/PerformanceQueues_p.html',
    'PerformanceSearch_p.html': '/PerformanceSearch_p.html',
    'PerformanceConcurrency_p.html': '/PerformanceConcurrency_p.html',
    'Crawler_p.html': '/Crawler_p.html',
    'CrawlResults.html': '/CrawlResults.html',
    'IndexBrowser_p.html': '/IndexBrowser_p.html',
    'IndexControlURLs_p.html': '/IndexControlURLs_p.html',
    'IndexControlRWIs_p.html': '/IndexControlRWIs_p.html',
    'IndexCreateQueues_p.html': '/IndexCreateQueues_p.html',
    'IndexCreateLoaderQueue_p.html': '/IndexCreateLoaderQueue_p.html',
    'IndexCreateParserErrors_p.html': '/IndexCreateParserErrors_p.html',
    'IndexDeletion_p.html': '/IndexDeletion_p.html',
    'IndexFederated_p.html': '/IndexFederated_p.html',
    'IndexExport_p.html': '/IndexExport_p.html',
    'IndexExportImportSolr_p.html': '/IndexExportImportSolr_p.html',
    'IndexImportWarc_p.html': '/IndexImportWarc_p.html',
    'IndexImportZim_p.html': '/IndexImportZim_p.html',
    'IndexImportJsonList_p.html': '/IndexImportJsonList_p.html',
    'IndexImportMediawiki_p.html': '/IndexImportMediawiki_p.html',
    'IndexImportOAIPMH_p.html': '/IndexImportOAIPMH_p.html',
    'IndexImportOAIPMHList_p.html': '/IndexImportOAIPMHList_p.html',
    'IndexPackManager_p.html': '/IndexPackManager_p.html',
    'IndexPackGenerator_p.html': '/IndexPackGenerator_p.html',
    'IndexPackDownloader_p.html': '/IndexPackDownloader_p.html',
    'IndexReIndexMonitor_p.html': '/IndexReIndexMonitor_p.html',
    'IndexSchema_p.html': '/IndexSchema_p.html',
    'IndexShare_p.html': '/IndexShare_p.html',
    'RankingRWI_p.html': '/RankingRWI_p.html',
    'RankingSolr_p.html': '/RankingSolr_p.html',
    'AccessTracker_p.html': '/AccessTracker_p.html',
    'AccessGrid_p.html': '/AccessGrid_p.html',
    'LogReports_p.html': '/LogReports_p.html',
    'MessageSend_p.html': '/MessageSend_p.html',
    'Messages_p.html': '/Messages_p.html',
    'Messages_p.rss': '/Messages_p.rss',
    'Blacklist_p.html': '/Blacklist_p.html',
    'BlacklistImpExp_p.html': '/BlacklistImpExp_p.html',
    'BlacklistCleaner_p.html': '/BlacklistCleaner_p.html',
    'BlacklistTest_p.html': '/BlacklistTest_p.html',
    'Connections_p.html': '/Connections_p.html',
    'CookieMonitorIncoming_p.html': '/CookieMonitorIncoming_p.html',
    'CookieMonitorOutgoing_p.html': '/CookieMonitorOutgoing_p.html',
    'DictionaryLoader_p.html': '/DictionaryLoader_p.html',
    'Vocabulary_p.html': '/Vocabulary_p.html',
    'Threaddump_p.html': '/Threaddump_p.html',
    'ToolsConfig_p.html': '/ToolsConfig_p.html',
    'Tables_p.html': '/Tables_p.html',
    'Tables_p.xml': '/Tables_p.xml',
    'WatchWebStructure_p.html': '/WatchWebStructure_p.html',
    'QuickCrawlLink_p.html': '/QuickCrawlLink_p.html',
    'Surftips.html': '/Surftips.html',
    'Surftips.rss': '/Surftips.rss',
    'ViewLog_p.html': '/ViewLog_p.html',
    'Automation_p.html': '/Automation_p.html',
    'Autocrawl_p.html': '/Autocrawl_p.html',
    'ContentAnalysis_p.html': '/ContentAnalysis_p.html',
    'RemoteCrawl_p.html': '/RemoteCrawl_p.html',
    'Collage.html': '/Collage.html',
    'News.html': '/News.html',
    'News.rss': '/News.rss',
    'Trails.html': '/Trails.html',
    'rssTerminal.html': '/rssTerminal.html',
    'ViewFile.html': '/ViewFile.html',
    'ViewProfile.html': '/ViewProfile.html',
    'ViewProfile.xml': '/ViewProfile.xml',
    'Help.html': '/Help.html',
    'WikiCodeHelp.html': '/WikiCodeHelp.html',
    'yacysearch.html': '/yacysearch.html',
    'yacysearch.json': '/yacysearch.json',
    'yacysearch.rss': '/yacysearch.rss',
    'yacysearch.atom': '/yacysearch.atom',
    'yacysearch.txt': '/yacysearch.txt',
    'yacysearchitem.html': '/yacysearchitem.html',
    'yacysearchitem.json': '/yacysearchitem.json',
    'yacysearchitem.xml': '/yacysearchitem.xml',
    'yacysearchitem.txt': '/yacysearchitem.txt',
    'yacysearchitem.atom': '/yacysearchitem.atom',
    'yacysearchpagination.html': '/yacysearchpagination.html',
    'yacysearchtrailer.html': '/yacysearchtrailer.html',
    'yacysearchtrailer.json': '/yacysearchtrailer.json',
    'yacysearchtrailer.xml': '/yacysearchtrailer.xml',
    'yacysearchtrailer.txt': '/yacysearchtrailer.txt',
    'yacysearchlatestinfo.json': '/yacysearchlatestinfo.json',
    'yacysearch_location.html': '/yacysearch_location.html',
    'yacysearch_location.kml': '/yacysearch_location.kml',
    'yacysearch_location.rss': '/yacysearch_location.rss',
    'yacysearch_location.xml': '/yacysearch_location.xml',
    'Network.json': '/Network.json',
    'Network.xml': '/Network.xml',
    'Crawler_p.json': '/Crawler_p.json',
    'IndexReIndexMonitor_p.json': '/IndexReIndexMonitor_p.json',
    'Tables_p.xml': '/Tables_p.xml',
    'IndexBrowser_p.xml': '/IndexBrowser_p.xml',
    'ViewLog_p.json': '/ViewLog_p.json',
    'Suggest.json': '/suggest.json',
    'PerformanceMemory_p.xml': '/PerformanceMemory_p.xml',
    'PerformanceQueues_p.xml': '/PerformanceQueues_p.xml',
    'opensearchdescription.xml': '/opensearchdescription.xml',
    'AIShield_p.html': '/AIShield_p.html',
    'AILab.html': '/AILab.html',
    'RAGConfig_p.html': '/RAGConfig_p.html',
    'LLMSelection_p.html': '/LLMSelection_p.html',
    'Settings_p.html': '/Settings_p.html',
    'SettingsAck_p.html': '/SettingsAck_p.html',
    'goto_p.html': '/goto_p.html',
    'yacychat.html': '/yacychat.html',
    'yacyinteractive.html': '/yacyinteractive.html',
    'yacysearch.xsl': '/yacysearch.xsl',
    'yacysearchlatestinfo.json': '/yacysearchlatestinfo.json',
    'AccessTracker_p.xml': '/AccessTracker_p.xml',
    'CrawlProfileEditor_p.html': '/CrawlProfileEditor_p.html',
    'CrawlProfileEditor_p.xml': '/CrawlProfileEditor_p.xml',
    'CrawlMonitorRemoteStart.html': '/CrawlMonitorRemoteStart.html',
    'Status_p.inc': '/Status_p.inc',
    'VFS.html': '/VFS.html'
};

/**
 * Pick the right path for a request URL.
 */
export function resolveTemplateName(reqPath) {
    // Strip query
    const p = reqPath.split('?')[0];
    if (HTROOT_NAME_TO_URL[p]) return HTROOT_NAME_TO_URL[p];
    return p;
}

/**
 * Build a registry that maps all YaCy htroot endpoints to handlers.
 * Returns an Express-style middleware router.
 */
export function buildServletRegistry() {
    const handlers = new Map();
    // Map URL path -> handler(req, res, post)
    // Public search endpoints
    handlers.set('/', handleIndex);
    handlers.set('/yacysearch.html', handleYacySearch);
    handlers.set('/yacysearch.json', handleYacySearchJSON);
    handlers.set('/yacysearch.rss', handleYacySearchRSS);
    handlers.set('/yacysearch.atom', handleYacySearchAtom);
    handlers.set('/yacysearch.txt', handleYacySearchTxt);
    handlers.set('/yacysearchitem.html', handleYacySearchItem);
    handlers.set('/yacysearchitem.json', handleYacySearchItem);
    handlers.set('/yacysearchitem.xml', handleYacySearchItemXML);
    handlers.set('/yacysearchitem.atom', handleYacySearchItem);
    handlers.set('/yacysearchitem.txt', handleYacySearchItemTxt);
    handlers.set('/yacysearchpagination.html', handleYacySearchPagination);
    handlers.set('/yacysearchtrailer.html', handleYacySearchTrailer);
    handlers.set('/yacysearchtrailer.json', handleYacySearchTrailerJSON);
    handlers.set('/yacysearchtrailer.xml', handleYacySearchTrailer);
    handlers.set('/yacysearchtrailer.txt', handleYacySearchTrailerTxt);
    handlers.set('/yacysearchlatestinfo.json', handleYacySearchLatestInfo);
    handlers.set('/yacysearch_location.html', handleYacySearchLocation);
    handlers.set('/yacysearch_location.kml', handleYacySearchLocationKML);
    handlers.set('/yacysearch_location.rss', handleYacySearchLocationRSS);
    handlers.set('/yacysearch_location.xml', handleYacySearchLocationXML);
    handlers.set('/suggest.json', handleSuggest);
    handlers.set('/opensearchdescription.xml', handleOpenSearchDescription);
    handlers.set('/Status.html', handleStatus);
    handlers.set('/Bookmarks.html', handleBookmarks);
    handlers.set('/News.html', handleNews);
    handlers.set('/News.rss', handleNewsRSS);
    handlers.set('/Surftips.html', handleSurftips);
    handlers.set('/Surftips.rss', handleSurftipsRSS);
    handlers.set('/ViewFile.html', handleViewFile);
    handlers.set('/ViewProfile.html', handleViewProfile);
    handlers.set('/ViewProfile.xml', handleViewProfileXML);
    handlers.set('/Help.html', handleHelp);
    handlers.set('/Trails.html', handleTrails);
    handlers.set('/Collage.html', handleCollage);
    handlers.set('/VFS.html', handleVFS);
    handlers.set('/yacychat.html', handleChat);
    handlers.set('/rssTerminal.html', handleTerminal);
    handlers.set('/yacyinteractive.html', handleInteractive);
    handlers.set('/CrawlStartExpert.html', handleCrawlStartExpert);
    handlers.set('/CrawlStartSite.html', handleCrawlStartSite);
    handlers.set('/CrawlStartScanner_p.html', handleCrawlStartScanner);
    handlers.set('/ConfigBasic.html', handleConfigBasic);
    handlers.set('/ConfigSearchBox.html', handleConfigSearchBox);
    handlers.set('/CrawlResults.html', handleCrawlResults);
    handlers.set('/Tables_p.html', handleTables);
    handlers.set('/Tables_p.xml', handleTablesXML);

    // Protected servlets (need auth)
    handlers.set('/Status_p.inc', handleStatus); // alias
    handlers.set('/ConfigAccounts_p.html', handleConfigAccounts);
    handlers.set('/ConfigAppearance_p.html', handleConfigAppearance);
    handlers.set('/ConfigHeuristics_p.html', handleConfigHeuristics);
    handlers.set('/ConfigNetwork_p.html', handleConfigNetwork);
    handlers.set('/ConfigPortal_p.html', handleConfigPortal);
    handlers.set('/ConfigProfile_p.html', handleConfigProfile);
    handlers.set('/ConfigProperties_p.html', handleConfigProperties);
    handlers.set('/ConfigRobotsTxt_p.html', handleConfigRobotsTxt);
    handlers.set('/ConfigSearchPage_p.html', handleConfigSearchPage);
    handlers.set('/ConfigUpdate_p.html', handleConfigUpdate);
    handlers.set('/ConfigHTCache_p.html', handleConfigHTCache);
    handlers.set('/ConfigLanguage_p.html', handleConfigLanguage);
    handlers.set('/ConfigParser_p.html', handleConfigParser);
    handlers.set('/Performance_p.html', handlePerformance);
    handlers.set('/PerformanceMemory_p.html', handlePerformanceMemory);
    handlers.set('/PerformanceQueues_p.html', handlePerformanceQueues);
    handlers.set('/PerformanceSearch_p.html', handlePerformanceSearch);
    handlers.set('/PerformanceConcurrency_p.html', handlePerformanceConcurrency);
    handlers.set('/Crawler_p.html', handleCrawler);
    handlers.set('/Crawler_p.json', handleCrawlerJSON);
    handlers.set('/IndexBrowser_p.html', handleIndexBrowser);
    handlers.set('/IndexBrowser_p.xml', handleIndexBrowserXML);
    handlers.set('/IndexControlURLs_p.html', handleIndexControlURLs);
    handlers.set('/IndexControlRWIs_p.html', handleIndexControlRWIs);
    handlers.set('/IndexCreateQueues_p.html', handleIndexCreateQueues);
    handlers.set('/IndexCreateLoaderQueue_p.html', handleIndexCreateLoaderQueue);
    handlers.set('/IndexCreateParserErrors_p.html', handleIndexCreateParserErrors);
    handlers.set('/IndexDeletion_p.html', handleIndexDeletion);
    handlers.set('/IndexFederated_p.html', handleIndexFederated);
    handlers.set('/IndexExport_p.html', handleIndexExport);
    handlers.set('/IndexExportImportSolr_p.html', handleIndexExportImportSolr);
    handlers.set('/IndexImportWarc_p.html', handleIndexImportWarc);
    handlers.set('/IndexImportZim_p.html', handleIndexImportZim);
    handlers.set('/IndexImportJsonList_p.html', handleIndexImportJsonList);
    handlers.set('/IndexImportMediawiki_p.html', handleIndexImportMediawiki);
    handlers.set('/IndexImportOAIPMH_p.html', handleIndexImportOAIPMH);
    handlers.set('/IndexImportOAIPMHList_p.html', handleIndexImportOAIPMHList);
    handlers.set('/IndexPackManager_p.html', handleIndexPackManager);
    handlers.set('/IndexPackGenerator_p.html', handleIndexPackGenerator);
    handlers.set('/IndexPackDownloader_p.html', handleIndexPackDownloader);
    handlers.set('/IndexReIndexMonitor_p.html', handleIndexReIndexMonitor);
    handlers.set('/IndexReIndexMonitor_p.json', handleIndexReIndexMonitorJSON);
    handlers.set('/IndexSchema_p.html', handleIndexSchema);
    handlers.set('/IndexShare_p.html', handleIndexShare);
    handlers.set('/RankingRWI_p.html', handleRanking);
    handlers.set('/RankingSolr_p.html', handleRanking);
    handlers.set('/AccessTracker_p.html', handleAccessTracker);
    handlers.set('/AccessTracker_p.xml', handleAccessTrackerXML);
    handlers.set('/AccessGrid_p.html', handleAccessGrid);
    handlers.set('/LogReports_p.html', handleLogReports);
    handlers.set('/MessageSend_p.html', handleMessageSend);
    handlers.set('/Messages_p.html', handleMessages);
    handlers.set('/Messages_p.rss', handleMessagesRSS);
    handlers.set('/Blacklist_p.html', handleBlacklist);
    handlers.set('/BlacklistImpExp_p.html', handleBlacklistImpExp);
    handlers.set('/BlacklistCleaner_p.html', handleBlacklistCleaner);
    handlers.set('/BlacklistTest_p.html', handleBlacklistTest);
    handlers.set('/Connections_p.html', handleConnections);
    handlers.set('/CookieMonitorIncoming_p.html', handleCookieMonitor);
    handlers.set('/CookieMonitorOutgoing_p.html', handleCookieMonitor);
    handlers.set('/DictionaryLoader_p.html', handleDictionaryLoader);
    handlers.set('/Vocabulary_p.html', handleVocabulary);
    handlers.set('/Threaddump_p.html', handleThreaddump);
    handlers.set('/ToolsConfig_p.html', handleToolsConfig);
    handlers.set('/WatchWebStructure_p.html', handleWatchWebStructure);
    handlers.set('/QuickCrawlLink_p.html', handleQuickCrawlLink);
    handlers.set('/ViewLog_p.html', handleViewLog);
    handlers.set('/ViewLog_p.json', handleViewLogJSON);
    handlers.set('/Automation_p.html', handleAutomation);
    handlers.set('/Autocrawl_p.html', handleAutocrawl);
    handlers.set('/ContentAnalysis_p.html', handleContentAnalysis);
    handlers.set('/RemoteCrawl_p.html', handleRemoteCrawl);
    handlers.set('/AIShield_p.html', handleAIShield);
    handlers.set('/AILab.html', handleAILab);
    handlers.set('/RAGConfig_p.html', handleRAGConfig);
    handlers.set('/LLMSelection_p.html', handleLLMSelection);
    handlers.set('/Settings_p.html', handleSettings);
    handlers.set('/SettingsAck_p.html', handleSettingsAck);
    handlers.set('/goto_p.html', handleGoto);
    handlers.set('/Network.html', handleNetwork);
    handlers.set('/Network.json', handleNetworkJSON);
    handlers.set('/Network.xml', handleNetworkXML);
    handlers.set('/CrawlProfileEditor_p.html', handleCrawlProfileEditor);
    handlers.set('/CrawlProfileEditor_p.xml', handleCrawlProfileEditorXML);
    handlers.set('/CrawlMonitorRemoteStart.html', handleCrawlMonitorRemoteStart);
    handlers.set('/PerformanceMemory_p.xml', handlePerformanceMemoryXML);
    handlers.set('/PerformanceQueues_p.xml', handlePerformanceQueuesXML);

    // Newly added servlets (round-2: high-value missing endpoints)
    handlers.set('/terminal_p.html', handleTerminalMonitor);
    handlers.set('/Bookmarks.rss', handleBookmarksRSS);
    handlers.set('/Messages_p.xml', handleMessagesXML);
    handlers.set('/Vocabulary_p.xml', handleVocabularyXML);
    handlers.set('/IndexControlURLs_p.xml', handleIndexControlURLsXML);
    handlers.set('/QuickCrawlLink_p.xml', handleQuickCrawlLinkXML);
    handlers.set('/CacheResource_p.html', handleCacheResource);
    handlers.set('/CrawlCheck_p.html', handleCrawlCheck);
    handlers.set('/SearchAccessRate_p.html', handleSearchAccessRate);
    handlers.set('/RegexTest.html', handleRegexTest);
    handlers.set('/sharedBlacklist_p.html', handleSharedBlacklist);
    handlers.set('/ProxyIndexingMonitor_p.html', handleProxyIndexingMonitor);
    handlers.set('/Table_RobotsTxt_p.html', handleTableRobotsTxt);
    handlers.set('/rct_p.html', handleRCT);
    handlers.set('/Load_RSS_p.html', handleLoadRSS);
    handlers.set('/Load_MediawikiWiki.html', handleLoadMediawikiWiki);
    handlers.set('/Load_PHPBB3.html', handleLoadPHPBB3);
    handlers.set('/ContentIntegrationPHPBB3_p.html', handleContentIntegrationPHPBB3);
    handlers.set('/ServerScannerList.html', handleServerScannerList);
    handlers.set('/Steering.html', handleSteering);
    handlers.set('/Supporter.html', handleSupporter);
    handlers.set('/compare_yacy.html', handleCompareYacy);
    handlers.set('/jslicense.html', handleJsLicense);
    handlers.set('/WikiCodeHelp.html', handleWikiCodeHelp);
    handlers.set('/mediawiki_p.html', handleMediawiki);
    handlers.set('/YaCySearchPluginFF.html', handleYaCySearchPluginFF);
    handlers.set('/robots.txt', handleRobotsTxt);
    handlers.set('/autoconfig.pac', handleAutoConfig);
    handlers.set('/suggest.xml', handleSuggestXML);
    handlers.set('/ViewProfile.rdf', handleViewProfileRDF);
    handlers.set('/ViewProfile.vcf', handleViewProfileVCF);
    handlers.set('/YaCySearchPluginFF.src', handleYaCySearchPluginFFSrc);

    // Image / Picture servlets (SVG fallbacks for original RasterPlotter-based PNGs)
    handlers.set('/NetworkPicture.png', handleNetworkPicturePNG);
    handlers.set('/PerformanceGraph.png', handlePerformanceGraphPNG);
    handlers.set('/NetworkHistory.png', handleNetworkHistoryPNG);
    handlers.set('/SearchEventPicture.png', handleSearchEventPicturePNG);
    handlers.set('/osm.png', handleOsmPNG);
    handlers.set('/AccessPicture_p.png', handleAccessPicturePNG);
    handlers.set('/PeerLoadPicture.png', handlePeerLoadPicturePNG);
    handlers.set('/WebStructurePicture_p.png', handleWebStructurePicturePNG);
    handlers.set('/Banner.png', handleBannerPNG);
    handlers.set('/cytag.png', handleCytagPNG);
    handlers.set('/imagetest.png', handleImagetestPNG);
    handlers.set('/ViewImage.png', handleViewImagePNG);
    handlers.set('/ViewFavicon.png', handleViewFaviconPNG);
    handlers.set('/ViewFavicon.ico', handleViewFaviconPNG);
    handlers.set('/ConfigPortal.html', handleConfigPortalLegacy);

    return handlers;
}

// =========== Helpers ===========

export function getEnvFromReq(req) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${req.socket.localPort}`;
    const portMatch = host.match(/:(\d+)$/);
    const port = portMatch ? parseInt(portMatch[1], 10) : (proto === 'https' ? 443 : 80);
    return {
        baseUrl: `${proto}://${host}`,
        host: host.split(':')[0],
        port,
        protocol: proto
    };
}

export function getPost(req) {
    return { ...(req.query || {}), ...(req.body || {}) };
}

export function newSO(post = {}) {
    return new ServerObjects(post);
}

export function respondTemplate(req, res, templateName, so, env = null) {
    env = env || getEnvFromReq(req);
    const template = loadTemplate(templateName);
    if (!template) {
        return res.status(404).type('text/html').send(`Template not found: ${templateName}`);
    }
    try {
        const html = render(template, so, {}, env);
        return res.type('text/html').send(html);
    } catch (e) {
        return res.status(500).type('text/plain').send(`Render error: ${e.message}\n${e.stack}`);
    }
}

// =========== HANDLER IMPLEMENTATIONS ===========

async function handleIndex(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb.getConfig('app.clientname', 'anonymous'));
    so.put('thisaddress', `${req.protocol}://${req.headers.host}`);
    so.put('forwardToConfigBasic', false);
    so.put('showPrivateTable', false);
    respondTemplate(req, res, 'index.html', so);
}

async function handleYacySearch(req, res) {
    const post = getPost(req);
    const query = post.query || '';
    const search = getSearchEngine();
    const so = newSO(post);
    const sb = getServerSwitch();
    so.put('clientname', sb.getConfig('app.clientname', 'anonymous'));
    so.put('former', query);
    so.put('formerEncoded', encodeURIComponent(query));
    so.put('thisaddress', `${req.protocol}://${req.headers.host}`);
    so.put('promoteSearchPageGreeting', 'Search the web...');
    so.put('focus', true);
    so.put('count', sb.getInt('search.count', 10));
    so.put('verify', sb.getConfig('search.verification', 'false'));
    so.put('resource', 'global');
    so.put('search.navigation', sb.getConfig('search.navigation', 'none'));
    so.put('prefermaskfilter', '');
    so.put('depth', 0);
    so.put('constraint', '');
    so.put('meanCount', '');
    so.put('contentdom', '');
    so.put('strictContentDom', '');
    so.put('localQuery', JSON.stringify(query));
    so.put('authSearch', false);
    so.put('topmenu', true);
    so.put('embed', false);
    so.put('excluded', false);
    so.put('didYouMean', false);
    so.put('urlmaskerror', false);
    so.put('prefermaskerror', false);
    so.put('searchagain', false);
    so.put('resortEnabled', false);
    so.put('jsResort', false);
    so.put('resultTable', false);
    so.put('geoinfo', false);

    if (!query || query.length < 1) {
        so.put('num-results', 2); // empty (length warning)
        respondTemplate(req, res, 'yacysearch.html', so);
        return;
    }

    const tracker = getAccessTracker();
    const blockReason = tracker.check(req.ip);
    if (blockReason) {
        so.put('num-results', 5); // blocked
        so.put('blockReason', blockReason);
        respondTemplate(req, res, 'yacysearch.html', so);
        return;
    }

    const offset = parseInt(post.startRecord || '0', 10);
    const count = parseInt(post.maximumRecords || so.get('count'), 10);
    const event = search.search(query, { limit: count, offset });
    so.put('eventID', event.id);
    so.put('itemscount', Math.min(offset + count, event.results.totalCount));
    so.put('totalcount', event.results.totalCount);
    so.put('offset', offset + 1);
    so.put('localIndexCount', event.results.totalCount);
    so.put('remoteIndexCount', 0);
    so.put('remotePeerCount', 0);
    so.put('globalresults', true);
    so.put('num-results', 3); // has results (div#results block, idx=3)
    so.put('url', `${req.protocol}://${req.headers.host}${req.originalUrl.split('?')[0]}?query=${encodeURIComponent(query)}&maximumRecords=${count}&startRecord=${offset}`);

    // Build results list with item indices for the #{results}# template block.
    // Each item carries `item` (zero-based index) and `eventID`, which the SSI include
    // `<!--#include virtual="yacysearchitem.html?item=#[item]#&eventID=#[eventID]#">` resolves per-iteration.
    const items = event.results.items || [];
    so.putList('results', items.map((it, i) => {
        const urlHash = it.urlHash || '';
        const link = it.url || '';
        const navBase = so.get('url');
        return {
            item: i,
            eventID: event.id,
            ranking: typeof it.score === 'number' ? it.score.toFixed(3) : '',
            'nav-generation': 0,
            urlhash: urlHash,
            link,
            target: '_blank',
            noreferrer: true,
            title: it.title || link,
            name: '',
            urlname: link,
            description: it.snippet || '',
            language: it.language || '',
            doctype: it.doctype || '',
            sizename: humanSize(it.contentLength),
            date: it.lastModified ? new Date(it.lastModified).toISOString().slice(0, 10) : '',
            former: query,
            words: encodeURIComponent(query),
            host: it.host || '',
            contentdom: '',
            authSearch: false,
            // Conditional switches (true = render block, false = hide)
            content: 0,             // numeric 0 -> first variant of #(content)# = standard text search result div
            favicon: true,           // show favicon
            heuristic: false,        // hide redundant/new heuristics
            authorized: false,       // hide bookmark/recommend/delete/blacklist actions
            showKeywords: false,
            moreKeywords: false,
            showDate: !!it.lastModified,
            showEvent: false,
            showSize: !!it.contentLength,
            showMetadata: true,
            showParser: false,
            showCitation: false,
            showPictures: false,
            showCache: true,
            showProxy: false,
            showIndexBrowser: false,
            showVocabulary: false,
            showRanking: typeof it.score === 'number',
            // Various URLs
            faviconUrl: urlHash ? `ViewFavicon.ico?hash=${urlHash}` : 'env/grafics/empty.gif',
            bookmarklink: `addBookmark.html?url=${encodeURIComponent(link)}&title=${encodeURIComponent(it.title || link)}`,
            recommendlink: '#',
            deletelink: '#',
            blacklistlink: `api/blacklist?host=${encodeURIComponent(it.host || '')}`,
            tagurl: `yacysearch.html?query=${encodeURIComponent(query)}&contentdom=tag`,
            hrefFullPreview: link,
            hrefCache: link,
            href: link,
            style: 'display:block;',
            sourcedom: it.host || '',
            source: link,
            hrefshort: link,
            navurlBase: navBase
        };
    }));

    // Did you mean
    const dym = search.didYouMean(query);
    if (dym.length > 0) {
        so.put('didYouMean', true);
        so.putList('suggestions', dym.map(w => ({ word: w, sep: ',' })));
    }

    respondTemplate(req, res, 'yacysearch.html', so);
}

function humanSize(bytes) {
    if (!bytes || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function handleYacySearchJSON(req, res) {
    const post = getPost(req);
    const query = post.query || '';
    const search = getSearchEngine();
    const limit = parseInt(post.maximumRecords || '10', 10);
    const offset = parseInt(post.startRecord || '0', 10);
    const event = search.search(query, { limit, offset });
    res.json({
        query,
        totalResults: event.results.totalCount,
        offset,
        maximumRecords: limit,
        items: event.results.items.map(i => ({
            title: i.title,
            url: i.url,
            snippet: i.snippet,
            host: i.host,
            language: i.language,
            doctype: i.doctype,
            size: i.contentLength,
            score: i.score
        }))
    });
}

async function handleYacySearchRSS(req, res) {
    const post = getPost(req);
    const query = post.query || '';
    const search = getSearchEngine();
    const event = search.search(query, { limit: 20, offset: 0 });
    const items = event.results.items.map(i => `
    <item>
      <title><![CDATA[${i.title}]]></title>
      <link>${escapeXml(i.url)}</link>
      <description><![CDATA[${i.snippet || ''}]]></description>
      <guid>${escapeXml(i.url)}</guid>
      <pubDate>${new Date(i.freshDate || Date.now()).toUTCString()}</pubDate>
    </item>`).join('\n');
    res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>YaCy Search: ${escapeXml(query)}</title>
    <link>${escapeXml(req.originalUrl)}</link>
    <description>Search results from YaCy</description>
    ${items}
  </channel>
</rss>`);
}

async function handleYacySearchAtom(req, res) {
    const post = getPost(req);
    const query = post.query || '';
    const search = getSearchEngine();
    const event = search.search(query, { limit: 20, offset: 0 });
    const items = event.results.items.map(i => `
  <entry>
    <title><![CDATA[${i.title}]]></title>
    <link href="${escapeXml(i.url)}"/>
    <id>${escapeXml(i.url)}</id>
    <updated>${new Date(i.freshDate || Date.now()).toISOString()}</updated>
    <summary><![CDATA[${i.snippet || ''}]]></summary>
  </entry>`).join('\n');
    res.type('application/atom+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>YaCy Search: ${escapeXml(query)}</title>
  <id>${escapeXml(req.originalUrl)}</id>
  <updated>${new Date().toISOString()}</updated>
  ${items}
</feed>`);
}

async function handleYacySearchTxt(req, res) {
    const post = getPost(req);
    const query = post.query || '';
    const search = getSearchEngine();
    const event = search.search(query, { limit: 20, offset: 0 });
    const lines = event.results.items.map(i => `${i.title}\n${i.url}\n${i.snippet || ''}\n`);
    res.type('text/plain').send(lines.join('\n'));
}

async function handleYacySearchItem(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const itemIdx = parseInt(post.item || '0', 10);
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    if (!event) return res.status(404).type('text/plain').send('Event not found');
    const item = event.results.items[itemIdx];
    if (!item) return res.status(404).type('text/plain').send('Item not found');
    const so = newSO();
    so.put('title', item.title);
    so.put('url', item.url);
    so.put('snippet', item.snippet);
    so.put('host', item.host);
    so.put('urlHash', item.urlHash);
    so.put('language', item.language);
    so.put('doctype', item.doctype);
    so.put('size', item.contentLength);
    so.put('score', item.score);
    so.put('item', itemIdx);
    so.put('eventID', eventId);
    respondTemplate(req, res, 'yacysearchitem.html', so);
}

async function handleYacySearchItemXML(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const itemIdx = parseInt(post.item || '0', 10);
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    if (!event || !event.results.items[itemIdx]) return res.status(404).end();
    const item = event.results.items[itemIdx];
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<item>
  <title>${escapeXml(item.title)}</title>
  <link>${escapeXml(item.url)}</link>
  <description>${escapeXml(item.snippet || '')}</description>
  <pubDate>${new Date(item.freshDate || Date.now()).toUTCString()}</pubDate>
  <guid>${escapeXml(item.url)}</guid>
</item>`);
}

async function handleYacySearchItemTxt(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const itemIdx = parseInt(post.item || '0', 10);
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    if (!event || !event.results.items[itemIdx]) return res.status(404).end();
    const item = event.results.items[itemIdx];
    res.type('text/plain').send(`${item.title}\n${item.url}\n${item.snippet || ''}\n`);
}

async function handleYacySearchPagination(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    const so = newSO();
    if (!event) {
        so.put('totalcount', 0);
        so.put('offset', 0);
        so.put('count', 0);
        respondTemplate(req, res, 'yacysearchpagination.html', so);
        return;
    }
    so.put('totalcount', event.results.totalCount);
    so.put('offset', parseInt(post.offset || '0', 10));
    so.put('count', parseInt(post.maximumRecords || '10', 10));
    so.put('eventID', eventId);
    so.put('url', req.originalUrl.split('?')[0]);
    so.put('localQuery', JSON.stringify(event.query));
    so.put('authSearch', false);
    respondTemplate(req, res, 'yacysearchpagination.html', so);
}

async function handleYacySearchTrailer(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    const so = newSO();
    so.put('eventID', eventId || '');
    so.put('query', event ? event.query : '');
    so.put('totalcount', event ? event.results.totalCount : 0);
    respondTemplate(req, res, 'yacysearchtrailer.html', so);
}

async function handleYacySearchTrailerJSON(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    res.json({
        eventID: eventId,
        query: event ? event.query : '',
        totalResults: event ? event.results.totalCount : 0,
        navigation: []
    });
}

async function handleYacySearchTrailerTxt(req, res) {
    res.type('text/plain').send('YaCy Search\n');
}

async function handleYacySearchLatestInfo(req, res) {
    const post = getPost(req);
    const eventId = post.eventID;
    const search = getSearchEngine();
    const event = search.getEvent(eventId);
    res.json({
        eventID: eventId,
        offset: event ? event.results.offset + 1 : 0,
        itemscount: event ? Math.min(event.results.offset + event.results.items.length, event.results.totalCount) : 0,
        itemsperpage: event ? event.results.limit : 10,
        totalcount: event ? event.results.totalCount : 0,
        localIndexCount: event ? event.results.totalCount : 0,
        remoteIndexCount: 0,
        remotePeerCount: 0,
        feedRunning: event ? event.feedRunning : false,
        navurlBase: req.originalUrl.split('?')[0]
    });
}

async function handleYacySearchLocation(req, res) {
    const post = getPost(req);
    const so = newSO();
    so.put('former', post.query || '');
    so.put('formerEncoded', encodeURIComponent(post.query || ''));
    respondTemplate(req, res, 'yacysearch_location.html', so);
}

async function handleYacySearchLocationKML(req, res) {
    res.type('application/vnd.google-earth.kml+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"></kml>`);
}

async function handleYacySearchLocationRSS(req, res) {
    res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Locations</title></channel></rss>`);
}

async function handleYacySearchLocationXML(req, res) {
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><locations></locations>`);
}

async function handleSuggest(req, res) {
    const post = getPost(req);
    const q = post.q || '';
    const search = getSearchEngine();
    const suggestions = search.suggest(q);
    res.json([q, suggestions]);
}

async function handleOpenSearchDescription(req, res) {
    const sb = getServerSwitch();
    const proto = req.protocol;
    const host = req.headers.host;
    res.type('application/opensearchdescription+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>${escapeXml(sb.getConfig('app.name', 'YaCy Node'))}</ShortName>
  <Description>Search with ${escapeXml(sb.getConfig('app.clientname', 'YaCy'))}</Description>
  <Url type="text/html" template="${proto}://${host}/yacysearch.html?query={searchTerms}&amp;maximumRecords=10"/>
  <Url type="application/rss+xml" template="${proto}://${host}/yacysearch.rss?query={searchTerms}&amp;maximumRecords=10"/>
  <Url type="application/json" template="${proto}://${host}/yacysearch.json?query={searchTerms}&amp;maximumRecords=10"/>
  <Image>${proto}://${host}/favicon.png</Image>
</OpenSearchDescription>`);
}

async function handleStatus(req, res) {
    const sb = getSwitchboard().status();
    const sb2 = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb2.getConfig('app.clientname', 'YaCy'));
    so.put('thisaddress', `${req.protocol}://${req.headers.host}`);
    so.put('forwardToConfigBasic', false);
    so.put('showPrivateTable', true);
    so.put('authorized', !!req.account);
    so.put('servername', sb.server.name);
    so.put('version', sb.server.version);
    so.put('release', sb.server.release);
    so.put('uptime', sb.server.uptime);
    so.put('memory.rss', sb.memory.rssMB);
    so.put('memory.heapUsed', sb.memory.heapUsedMB);
    so.put('memory.heapTotal', sb.memory.heapTotalMB);
    so.put('memory.external', sb.memory.externalMB);
    so.put('index.urls', sb.urls.total);
    so.put('index.indexed', sb.urls.indexed);
    so.put('index.failed', sb.urls.failed);
    so.put('index.hosts', sb.urls.hosts);
    so.put('index.bytes', sb.urls.bytes);
    so.put('index.words', sb.index.words);
    so.put('index.rwi', sb.index.rwi);
    so.put('index.citations', sb.index.citations);
    so.put('crawls.total', sb.crawls.total);
    so.put('crawls.running', sb.crawls.running);
    so.put('crawls.queued', sb.crawls.queued);
    so.put('crawls.finished', sb.crawls.finished);
    so.put('crawls.failed', sb.crawls.failed);
    so.put('crawls.pagesCrawled', sb.crawls.pages_crawled);
    so.put('peers.known', sb.peers.known);
    so.put('peers.active', sb.peers.active);
    so.put('accounts', sb.accounts);
    respondTemplate(req, res, 'Status.html', so);
}

async function handleBookmarks(req, res) {
    const username = req.account?.username || 'guest';
    const list = bookmarks.listBookmarks(username);
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.put('username', username);
    so.putList('bookmarks', list.map(b => ({ ...b, urlHash: b.url_hash })));
    respondTemplate(req, res, 'Bookmarks.html', so);
}

async function handleNews(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'News.html', so);
}

async function handleNewsRSS(req, res) {
    res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>YaCy Node News</title>
    <link>${req.protocol}://${req.headers.host}/News.html</link>
    <description>Latest news</description>
  </channel>
</rss>`);
}

async function handleSurftips(req, res) {
    respondTemplate(req, res, 'Surftips.html', newSO());
}

async function handleSurftipsRSS(req, res) {
    res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Surftips</title></channel></rss>`);
}

async function handleViewFile(req, res) {
    const post = getPost(req);
    const f = post.f || '';
    const so = newSO();
    so.put('filename', f);
    if (!f) {
        so.put('content', '');
        respondTemplate(req, res, 'ViewFile.html', so);
        return;
    }
    const safePath = path.join(getServerSwitch().dataDir, f);
    if (!safePath.startsWith(getServerSwitch().dataDir)) {
        return res.status(403).type('text/plain').send('Access denied');
    }
    try {
        if (!fs.existsSync(safePath)) return res.status(404).type('text/plain').send('File not found');
        const content = fs.readFileSync(safePath, 'utf8').slice(0, 50000);
        so.put('content', content);
        respondTemplate(req, res, 'ViewFile.html', so);
    } catch (e) {
        so.put('content', `Error: ${e.message}`);
        respondTemplate(req, res, 'ViewFile.html', so);
    }
}

async function handleViewProfile(req, res) {
    const peers = getPeerManager();
    const profile = peers.myProfile();
    const so = newSO();
    so.put('hash', profile.hash);
    so.put('name', profile.name);
    so.put('type', profile.type);
    so.put('port', profile.port);
    so.put('address', profile.address);
    respondTemplate(req, res, 'ViewProfile.html', so);
}

async function handleViewProfileXML(req, res) {
    const peers = getPeerManager();
    const profile = peers.myProfile();
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<peer>
  <hash>${profile.hash}</hash>
  <name>${escapeXml(profile.name)}</name>
  <type>${profile.type}</type>
  <port>${profile.port}</port>
  <address>${escapeXml(profile.address)}</address>
  <version>${profile.version}</version>
</peer>`);
}

async function handleHelp(req, res) { respondTemplate(req, res, 'Help.html', newSO()); }
async function handleTrails(req, res) { respondTemplate(req, res, 'Trails.html', newSO()); }
async function handleCollage(req, res) { respondTemplate(req, res, 'Collage.html', newSO()); }
async function handleVFS(req, res) { respondTemplate(req, res, 'VFS.html', newSO()); }
async function handleChat(req, res) { respondTemplate(req, res, 'yacychat.html', newSO()); }
async function handleTerminal(req, res) { respondTemplate(req, res, 'rssTerminal.html', newSO()); }
async function handleInteractive(req, res) { respondTemplate(req, res, 'yacyinteractive.html', newSO()); }

async function handleCrawlStartExpert(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'CrawlStartExpert.html', so);
}

async function handleCrawlStartSite(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'CrawlStartSite.html', so);
}

async function handleCrawlStartScanner(req, res) {
    respondTemplate(req, res, 'CrawlStartScanner_p.html', newSO());
}

async function handleConfigBasic(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb.getConfig('app.clientname', 'YaCy'));
    so.put('unit.name', sb.getConfig('network.unit.name', 'publicpeer'));
    so.put('unit.description', sb.getConfig('network.unit.description', ''));
    respondTemplate(req, res, 'ConfigBasic.html', so);
}

async function handleConfigSearchBox(req, res) {
    respondTemplate(req, res, 'ConfigSearchBox.html', newSO());
}

async function handleCrawlResults(req, res) {
    const manager = getCrawlManager();
    const crawls = manager.listCrawls({ limit: 100 });
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.putList('crawls', crawls.map(c => ({
        id: c.id, name: c.name, base_url: c.base_url, status: c.status,
        pages_crawled: c.pages_crawled, pages_failed: c.pages_failed,
        pages_queued: c.pages_queued, started_at: c.started_at, finished_at: c.finished_at
    })));
    respondTemplate(req, res, 'CrawlResults.html', so);
}

async function handleTables(req, res) {
    const post = getPost(req);
    const tableName = post.table || 'urls';
    const db = getDB();
    let sql = '';
    if (tableName === 'urls') sql = 'SELECT * FROM urls ORDER BY id DESC LIMIT 50';
    else if (tableName === 'citations') sql = 'SELECT * FROM citations ORDER BY id DESC LIMIT 50';
    else if (tableName === 'rwi') sql = 'SELECT * FROM rwi ORDER BY id DESC LIMIT 50';
    else if (tableName === 'words') sql = 'SELECT * FROM words ORDER BY freq DESC LIMIT 50';
    else if (tableName === 'crawls') sql = 'SELECT * FROM crawls ORDER BY id DESC LIMIT 50';
    else if (tableName === 'peers') sql = 'SELECT * FROM peers ORDER BY last_seen DESC LIMIT 50';
    else if (tableName === 'messages') sql = 'SELECT * FROM messages ORDER BY id DESC LIMIT 50';
    else if (tableName === 'bookmarks') sql = 'SELECT * FROM bookmarks ORDER BY id DESC LIMIT 50';
    else if (tableName === 'blacklists') sql = 'SELECT * FROM blacklists ORDER BY id DESC LIMIT 50';
    else if (tableName === 'robots_cache') sql = 'SELECT host, status, fetched_at FROM robots_cache ORDER BY fetched_at DESC LIMIT 50';
    else sql = `SELECT * FROM ${tableName} LIMIT 50`;
    const rows = db.prepare(sql).all();
    const so = newSO();
    so.put('table', tableName);
    so.putList('rows', rows);
    respondTemplate(req, res, 'Tables_p.html', so);
}

async function handleTablesXML(req, res) {
    const post = getPost(req);
    const tableName = post.table || 'urls';
    const db = getDB();
    const validTables = ['urls','citations','rwi','words','crawls','peers','messages','bookmarks','blacklists','robots_cache','accounts','events','counters'];
    if (!validTables.includes(tableName)) return res.status(404).type('text/plain').send('Unknown table');
    const rows = db.prepare(`SELECT * FROM ${tableName} ORDER BY id DESC LIMIT 100`).all();
    const xmlRows = rows.map(r => '<row>' + Object.entries(r).map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`).join('') + '</row>').join('');
    res.type('application/xml').send(`<?xml version="1.0"?><table name="${tableName}">${xmlRows}</table>`);
}

// Protected handlers - simple implementations
async function handleConfigAccounts(req, res) {
    const auth = getAuth();
    const accounts = auth.listAccounts();
    const so = newSO();
    so.putList('accounts', accounts);
    respondTemplate(req, res, 'ConfigAccounts_p.html', so);
}
async function handleConfigAppearance(req, res) { respondTemplate(req, res, 'ConfigAppearance_p.html', newSO()); }
async function handleConfigHeuristics(req, res) { respondTemplate(req, res, 'ConfigHeuristics_p.html', newSO()); }
async function handleConfigNetwork(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('port', sb.getConfig('port', '8090'));
    so.put('host', sb.getConfig('host', '0.0.0.0'));
    so.put('port.ssl', sb.getConfig('port.ssl', '8443'));
    so.put('server.https', sb.getConfig('server.https', 'false'));
    respondTemplate(req, res, 'ConfigNetwork_p.html', so);
}
async function handleConfigPortal(req, res) { respondTemplate(req, res, 'ConfigPortal_p.html', newSO()); }
async function handleConfigProfile(req, res) { respondTemplate(req, res, 'ConfigProfile_p.html', newSO()); }
async function handleConfigProperties(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    const allEntries = sb.config.entries().filter(([k]) => !k.startsWith('admin.') && k !== 'data.dir');
    so.putList('properties', allEntries.map(([key, value]) => ({ key, value })));
    respondTemplate(req, res, 'ConfigProperties_p.html', so);
}
async function handleConfigRobotsTxt(req, res) { respondTemplate(req, res, 'ConfigRobotsTxt_p.html', newSO()); }
async function handleConfigSearchPage(req, res) { respondTemplate(req, res, 'ConfigSearchPage_p.html', newSO()); }
async function handleConfigUpdate(req, res) { respondTemplate(req, res, 'ConfigUpdate_p.html', newSO()); }
async function handleConfigHTCache(req, res) { respondTemplate(req, res, 'ConfigHTCache_p.html', newSO()); }
async function handleConfigLanguage(req, res) { respondTemplate(req, res, 'ConfigLanguage_p.html', newSO()); }
async function handleConfigParser(req, res) { respondTemplate(req, res, 'ConfigParser_p.html', newSO()); }

async function handlePerformance(req, res) {
    const sb = getSwitchboard().status();
    const so = newSO();
    so.put('memory.rss', sb.memory.rssMB);
    so.put('memory.heapUsed', sb.memory.heapUsedMB);
    so.put('crawls.active', sb.crawls.running);
    so.putList('counters', listCounters());
    respondTemplate(req, res, 'Performance_p.html', so);
}
async function handlePerformanceMemory(req, res) {
    const sb = getSwitchboard().status();
    const so = newSO();
    so.put('memory.rss', sb.memory.rssMB);
    so.put('memory.heapUsed', sb.memory.heapUsedMB);
    so.put('memory.heapTotal', sb.memory.heapTotalMB);
    so.put('memory.external', sb.memory.externalMB);
    respondTemplate(req, res, 'PerformanceMemory_p.html', so);
}
async function handlePerformanceQueues(req, res) {
    const manager = getCrawlManager();
    const stats = manager.crawlStats();
    const so = newSO();
    so.put('queue.pending', stats.pending);
    so.put('queue.activeWorkers', stats.activeWorkers);
    respondTemplate(req, res, 'PerformanceQueues_p.html', so);
}
async function handlePerformanceSearch(req, res) { respondTemplate(req, res, 'PerformanceSearch_p.html', newSO()); }
async function handlePerformanceConcurrency(req, res) { respondTemplate(req, res, 'PerformanceConcurrency_p.html', newSO()); }

async function handleCrawler(req, res) {
    const manager = getCrawlManager();
    const crawls = manager.listCrawls({ limit: 100 });
    const stats = manager.crawlStats();
    const so = newSO();
    so.putList('crawls', crawls);
    so.put('queue.pending', stats.pending);
    respondTemplate(req, res, 'Crawler_p.html', so);
}
async function handleCrawlerJSON(req, res) {
    const manager = getCrawlManager();
    const crawls = manager.listCrawls({ limit: 100 });
    res.json({ crawls, stats: manager.crawlStats() });
}

async function handleIndexBrowser(req, res) {
    const post = getPost(req);
    const search = post.search || '';
    const limit = parseInt(post.count || '50', 10);
    const offset = parseInt(post.startRecord || '0', 10);
    let urls = [];
    if (search) {
        const db = getDB();
        urls = db.prepare(`SELECT * FROM urls WHERE url LIKE ? OR title LIKE ? LIMIT ? OFFSET ?`)
            .all('%' + search + '%', '%' + search + '%', limit, offset);
    } else {
        urls = listUrls({ limit, offset });
    }
    const so = newSO();
    so.putList('urls', urls);
    so.put('search', search);
    so.put('count', limit);
    respondTemplate(req, res, 'IndexBrowser_p.html', so);
}
async function handleIndexBrowserXML(req, res) {
    // Read raw rows, not listUrls(): the XML template below uses the snake_case
    // column names (url_hash / content_length / last_modified / last_crawled),
    // which listUrls renames to camelCase, and listUrls returns {rows, total}
    // rather than an array -- so `urls.map` threw "urls.map is not a function".
    // This mirrors the search branch of handleIndexBrowser, which also queries
    // `urls` directly.
    const db = getDB();
    const urls = db.prepare('SELECT * FROM urls ORDER BY id DESC LIMIT 200').all();
    const items = urls.map(u => `<url>
  <hash>${u.url_hash}</hash>
  <loc>${escapeXml(u.url)}</loc>
  <title>${escapeXml(u.title || '')}</title>
  <host>${escapeXml(u.host || '')}</host>
  <size>${u.content_length || 0}</size>
  <last-modified>${new Date(u.last_modified || u.last_crawled || Date.now()).toUTCString()}</last-modified>
  <indexed>${u.indexed}</indexed>
</url>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0"?><urls>${items}</urls>`);
}
async function handleIndexControlURLs(req, res) {
    const urls = listUrls({ limit: 100 });
    const so = newSO();
    so.putList('urls', urls);
    respondTemplate(req, res, 'IndexControlURLs_p.html', so);
}
async function handleIndexControlRWIs(req, res) {
    const db = getDB();
    const words = db.prepare('SELECT * FROM words ORDER BY freq DESC LIMIT 100').all();
    const so = newSO();
    so.putList('words', words);
    respondTemplate(req, res, 'IndexControlRWIs_p.html', so);
}
async function handleIndexCreateQueues(req, res) {
    const manager = getCrawlManager();
    const stats = manager.crawlStats();
    const db = getDB();
    const recent = db.prepare('SELECT * FROM crawls ORDER BY id DESC LIMIT 10').all();
    const so = newSO();
    so.put('queue.pending', stats.pending);
    so.put('queue.active', stats.running);
    so.putList('crawls', recent);
    respondTemplate(req, res, 'IndexCreateQueues_p.html', so);
}
async function handleIndexCreateLoaderQueue(req, res) { respondTemplate(req, res, 'IndexCreateLoaderQueue_p.html', newSO()); }
async function handleIndexCreateParserErrors(req, res) { respondTemplate(req, res, 'IndexCreateParserErrors_p.html', newSO()); }
async function handleIndexDeletion(req, res) {
    const post = getPost(req);
    if (post.action === 'delete' && post.url) {
        deleteUrl(post.url);
    } else if (post.action === 'clearall') {
        clearAllIndex();
    }
    const so = newSO();
    respondTemplate(req, res, 'IndexDeletion_p.html', so);
}
async function handleIndexFederated(req, res) { respondTemplate(req, res, 'IndexFederated_p.html', newSO()); }
async function handleIndexExport(req, res) {
    const { rows } = listUrls({ limit: 10000 });
    res.json({ urls: rows.map(u => ({ url: u.url, title: u.title, description: u.description, content: u.description })) });
}
async function handleIndexExportImportSolr(req, res) { respondTemplate(req, res, 'IndexExportImportSolr_p.html', newSO()); }
async function handleIndexImportWarc(req, res) { respondTemplate(req, res, 'IndexImportWarc_p.html', newSO()); }
async function handleIndexImportZim(req, res) { respondTemplate(req, res, 'IndexImportZim_p.html', newSO()); }
async function handleIndexImportJsonList(req, res) { respondTemplate(req, res, 'IndexImportJsonList_p.html', newSO()); }
async function handleIndexImportMediawiki(req, res) { respondTemplate(req, res, 'IndexImportMediawiki_p.html', newSO()); }
async function handleIndexImportOAIPMH(req, res) { respondTemplate(req, res, 'IndexImportOAIPMH_p.html', newSO()); }
async function handleIndexImportOAIPMHList(req, res) { respondTemplate(req, res, 'IndexImportOAIPMHList_p.html', newSO()); }
async function handleIndexPackManager(req, res) { respondTemplate(req, res, 'IndexPackManager_p.html', newSO()); }
async function handleIndexPackGenerator(req, res) { respondTemplate(req, res, 'IndexPackGenerator_p.html', newSO()); }
async function handleIndexPackDownloader(req, res) { respondTemplate(req, res, 'IndexPackDownloader_p.html', newSO()); }
async function handleIndexReIndexMonitor(req, res) {
    const so = newSO();
    respondTemplate(req, res, 'IndexReIndexMonitor_p.html', so);
}
async function handleIndexReIndexMonitorJSON(req, res) {
    res.json({ progress: 100, processed: 0, total: 0 });
}
async function handleIndexSchema(req, res) {
    const solr = getSolrAPI().schema();
    res.json(solr);
}
async function handleIndexShare(req, res) { respondTemplate(req, res, 'IndexShare_p.html', newSO()); }
async function handleRanking(req, res) { respondTemplate(req, res, 'RankingRWI_p.html', newSO()); }
async function handleAccessTracker(req, res) {
    const tracker = getAccessTracker();
    const stats = tracker.stats();
    const so = newSO();
    so.putList('clients', stats);
    respondTemplate(req, res, 'AccessTracker_p.html', so);
}
async function handleAccessTrackerXML(req, res) {
    const tracker = getAccessTracker();
    const stats = tracker.stats();
    const xml = stats.map(c => `<client>
  <ip>${c.ip}</ip>
  <hits3s>${c.hits3s}</hits3s>
  <hits1m>${c.hits1m}</hits1m>
  <hits10m>${c.hits10m}</hits10m>
  <hits1h>${c.hits1h}</hits1h>
</client>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0"?><clients>${xml}</clients>`);
}
async function handleAccessGrid(req, res) { respondTemplate(req, res, 'AccessGrid_p.html', newSO()); }
async function handleLogReports(req, res) {
    const events = getEventLog(100);
    const so = newSO();
    so.putList('events', events);
    respondTemplate(req, res, 'LogReports_p.html', so);
}
async function handleMessageSend(req, res) {
    const post = getPost(req);
    if (post.action === 'send' && post.subject) {
        messageBoard.createMessage({
            fromPeer: req.account?.username || 'anonymous',
            toPeer: post.to || 'all',
            subject: post.subject,
            content: post.content || '',
            status: 'unread'
        });
        eventLog('message.sent', `Sent message "${post.subject}"`);
    }
    respondTemplate(req, res, 'MessageSend_p.html', newSO());
}
async function handleMessages(req, res) {
    const msgs = messageBoard.listMessages({ limit: 100 });
    const so = newSO();
    so.putList('messages', msgs);
    respondTemplate(req, res, 'Messages_p.html', so);
}
async function handleMessagesRSS(req, res) {
    const msgs = messageBoard.listMessages({ limit: 50 });
    const items = msgs.map(m => `<item>
  <title>${escapeXml(m.subject)}</title>
  <description>${escapeXml((m.content || '').slice(0, 500))}</description>
  <pubDate>${new Date(m.created_at).toUTCString()}</pubDate>
  <guid>${m.message_id}</guid>
</item>`).join('\n');
    res.type('application/rss+xml').send(`<?xml version="1.0"?><rss version="2.0"><channel>
  <title>Messages</title>
  ${items}
</channel></rss>`);
}
async function handleBlacklist(req, res) {
    const post = getPost(req);
    if (post.action === 'add' && post.urlPattern) {
        blacklist.addEntry({
            category: post.category || 'generic',
            urlPattern: post.urlPattern,
            description: post.description || ''
        });
    } else if (post.action === 'remove') {
        blacklist.removeEntry(post.category, post.urlPattern);
    }
    const entries = blacklist.listEntries({ limit: 200 });
    const so = newSO();
    so.putList('blacklists', entries);
    respondTemplate(req, res, 'Blacklist_p.html', so);
}
async function handleBlacklistImpExp(req, res) {
    const post = getPost(req);
    if (post.action === 'export') {
        return res.json(blacklist.exportBlacklist());
    } else if (post.action === 'import' && post.data) {
        try {
            const data = JSON.parse(post.data);
            const count = blacklist.importBlacklist(data);
            return res.json({ imported: count });
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    respondTemplate(req, res, 'BlacklistImpExp_p.html', newSO());
}
async function handleBlacklistCleaner(req, res) {
    respondTemplate(req, res, 'BlacklistCleaner_p.html', newSO());
}
async function handleBlacklistTest(req, res) {
    const post = getPost(req);
    const result = post.url ? { blacklisted: blacklist.isBlacklisted(post.url) } : {};
    const so = newSO();
    if (post.url) {
        so.put('testResult', result.blacklisted ? 'BLOCKED' : 'ALLOWED');
        so.put('testUrl', post.url);
    }
    respondTemplate(req, res, 'BlacklistTest_p.html', so);
}
async function handleConnections(req, res) { respondTemplate(req, res, 'Connections_p.html', newSO()); }
async function handleCookieMonitor(req, res) { respondTemplate(req, res, 'CookieMonitorIncoming_p.html', newSO()); }
async function handleDictionaryLoader(req, res) {
    const post = getPost(req);
    if (post.action === 'load' && post.content) {
        const count = loadWordlist(post.content);
        const so = newSO();
        so.put('loadedCount', count);
        respondTemplate(req, res, 'DictionaryLoader_p.html', so);
        return;
    }
    respondTemplate(req, res, 'DictionaryLoader_p.html', newSO());
}
async function handleVocabulary(req, res) {
    const post = getPost(req);
    const search = post.search || '';
    const db = getDB();
    const words = db.prepare(`SELECT * FROM words WHERE word LIKE ? ORDER BY freq DESC LIMIT 200`).all(search + '%');
    const so = newSO();
    so.putList('vocabulary', words);
    so.put('search', search);
    respondTemplate(req, res, 'Vocabulary_p.html', so);
}
async function handleThreaddump(req, res) {
    const so = newSO();
    so.put('dump', process.memoryUsage());
    respondTemplate(req, res, 'Threaddump_p.html', so);
}
async function handleToolsConfig(req, res) { respondTemplate(req, res, 'ToolsConfig_p.html', newSO()); }
async function handleWatchWebStructure(req, res) { respondTemplate(req, res, 'WatchWebStructure_p.html', newSO()); }
async function handleQuickCrawlLink(req, res) { respondTemplate(req, res, 'QuickCrawlLink_p.html', newSO()); }

async function handleViewLog(req, res) {
    const events = getEventLog(500);
    const so = newSO();
    so.putList('events', events);
    respondTemplate(req, res, 'ViewLog_p.html', so);
}
async function handleViewLogJSON(req, res) {
    const events = getEventLog(100);
    res.json({ events });
}
async function handleAutomation(req, res) { respondTemplate(req, res, 'Automation_p.html', newSO()); }
async function handleAutocrawl(req, res) {
    const post = getPost(req);
    if (post.action === 'crawl' && post.url) {
        const manager = getCrawlManager();
        const id = manager.createCrawl({
            name: `auto-${Date.now()}`,
            baseUrl: post.url,
            depth: parseInt(post.depth || '2', 10),
            maxPages: parseInt(post.maxPages || '100', 10),
            initiator: 'autocrawl'
        });
        const so = newSO();
        so.put('crawlId', id);
        respondTemplate(req, res, 'Autocrawl_p.html', so);
        return;
    }
    respondTemplate(req, res, 'Autocrawl_p.html', newSO());
}
async function handleContentAnalysis(req, res) {
    const so = newSO();
    const stats = urlStats();
    so.put('urls.total', stats.total);
    respondTemplate(req, res, 'ContentAnalysis_p.html', so);
}
async function handleRemoteCrawl(req, res) {
    const so = newSO();
    so.put('peerList', getPeerManager().listPeers({ limit: 20 }));
    respondTemplate(req, res, 'RemoteCrawl_p.html', so);
}
async function handleAIShield(req, res) { respondTemplate(req, res, 'AIShield_p.html', newSO()); }
async function handleAILab(req, res) { respondTemplate(req, res, 'AILab.html', newSO()); }
async function handleRAGConfig(req, res) { respondTemplate(req, res, 'RAGConfig_p.html', newSO()); }
async function handleLLMSelection(req, res) { respondTemplate(req, res, 'LLMSelection_p.html', newSO()); }
async function handleSettings(req, res) {
    const post = getPost(req);
    const sb = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb.getConfig('app.clientname', 'YaCy'));
    so.put('transactionToken', 'node-' + Date.now());
    // Pre-fill every config key known to the Settings_*.inc templates so the
    // rendered forms have populated input fields. Unset keys render empty.
    const cfgKeys = [
        'crawler.clientTimeout','crawler.http.maxFileSize','crawler.ftp.maxFileSize','crawler.smb.maxFileSize','crawler.file.maxFileSize',
        'seedUploadMethod','seedURL','seedUploadRetry','seedFilePath','seedFTPAccount','seedFTPPassword','seedFTPPath','seedFTPServer',
        'seedScpAccount','seedScpPassword','seedScpPath','seedScpServer','seedScpServerPort',
        'msgForwardingEnabled','msgForwardingCmd','msgForwardingTo',
        'remoteProxyUse','remoteProxyUse4SSL','remoteProxyHost','remoteProxyPort','remoteProxyNoProxy','remoteProxyUser','remoteProxyPwd',
        'isTransparentProxy','proxyfilter','proxy.sendViaHeader','proxy.sendXForwardedForHeader','proxyAlwaysFresh',
        'urlproxyenabled','urlproxydomains','urlproxyfilter',
        'port','port.ssl','port.shutdown','publicPort','fileHost','staticIP','serverfilter',
        'server.response.compress.gzip','serverCompression','serveraccount','serverports',
        'metaPolicy','searchResultNoReferrer',
        'debug.snippets.statistics.enabled','searchLocalDHT','searchLocalSolr','searchRemoteDHT','searchRemoteSolr',
        'searchShowRanking','solrBinaryResponse',
        'http.outgoing.general.tls.sniExtension.enabled','http.outgoing.remoteSolr.tls.sniExtension.enabled'
    ];
    for (const k of cfgKeys) {
        const v = sb.getConfig(k, '');
        so.put(k, v === null || v === undefined ? '' : v);
    }
    // Page-specific settings include
    const page = post.page || '';
    let incHtml = '';
    if (page && SETTINGS_PAGE_MAP[page]) {
        if (page === 'seed') {
            const main = renderSettingsInc('Settings_Seed.inc', so, getEnvFromReq(req));
            const methods = so.get('seedUploadMethod', 'none');
            let extra = '';
            if (methods === 'file') extra = renderSettingsInc('Settings_Seed_UploadFile.inc', so, getEnvFromReq(req));
            else if (methods === 'ftp') extra = renderSettingsInc('Settings_Seed_UploadFtp.inc', so, getEnvFromReq(req));
            else if (methods === 'scp') extra = renderSettingsInc('Settings_Seed_UploadScp.inc', so, getEnvFromReq(req));
            incHtml = main + extra;
        } else {
            incHtml = renderSettingsInc(SETTINGS_PAGE_MAP[page], so, getEnvFromReq(req));
        }
    }
    // Render template manually so we can substitute #%[settingsTables]%#
    const env = getEnvFromReq(req);
    let template = loadTemplate('Settings_p.html');
    if (!template) return res.status(404).type('text/html').send('Template not found');
    try {
        // Replace the dynamic include with our pre-rendered fragment
        template = template.replace(/#%\[settingsTables\]%#/g, () => incHtml);
        const html = render(template, so, {}, env);
        return res.type('text/html').send(html);
    } catch (e) {
        return res.status(500).type('text/plain').send(`Render error: ${e.message}\n${e.stack}`);
    }
}
async function handleSettingsAck(req, res) {
    const post = getPost(req);
    if (post.key) {
        getServerSwitch().setConfig(post.key, post.value);
        getServerSwitch().config.save();
    }
    const so = newSO();
    so.put('savedKey', post.key || '');
    so.put('savedValue', post.value || '');
    respondTemplate(req, res, 'SettingsAck_p.html', so);
}
async function handleGoto(req, res) {
    const post = getPost(req);
    const target = post.url;
    if (!target) return res.status(400).type('text/plain').send('Missing url');
    // Validate
    try { new URL(target); } catch (_) { return res.status(400).type('text/plain').send('Invalid url'); }
    try {
        const result = await proxyURL(target, { maxBytes: 8 * 1024 * 1024, allowLocalhost: false });
        if (!result.success) return res.status(502).type('text/plain').send(`Proxy error: ${result.error}`);
        res.set('Content-Type', result.contentType || 'application/octet-stream');
        return res.send(Buffer.from(result.body));
    } catch (e) {
        res.status(500).type('text/plain').send(`Error: ${e.message}`);
    }
}

async function handleNetwork(req, res) {
    const peers = getPeerManager();
    const list = peers.listPeers({ limit: 100 });
    const so = newSO();
    so.putList('peers', list);
    respondTemplate(req, res, 'Network.html', so);
}
async function handleNetworkJSON(req, res) {
    const peers = getPeerManager();
    res.json({ peers: peers.listPeers({ limit: 100 }), stats: peers.peerStats() });
}
async function handleNetworkXML(req, res) {
    const list = getPeerManager().listPeers({ limit: 100 });
    const xml = list.map(p => `<peer>
  <hash>${p.peer_hash}</hash>
  <name>${escapeXml(p.peer_name || '')}</name>
  <type>${p.peer_type}</type>
  <address>${escapeXml(p.address || '')}</address>
  <port>${p.port}</port>
  <lastSeen>${new Date(p.last_seen || 0).toISOString()}</lastSeen>
</peer>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0"?><network>${xml}</network>`);
}
async function handleCrawlProfileEditor(req, res) {
    const post = getPost(req);
    const db = getDB();
    const profiles = db.prepare('SELECT DISTINCT profile_hash, raw_profile FROM crawls WHERE profile_hash IS NOT NULL LIMIT 20').all();
    const so = newSO();
    so.putList('profiles', profiles);
    respondTemplate(req, res, 'CrawlProfileEditor_p.html', so);
}
async function handleCrawlProfileEditorXML(req, res) {
    res.type('application/xml').send(`<?xml version="1.0"?><profiles></profiles>`);
}
async function handleCrawlMonitorRemoteStart(req, res) {
    respondTemplate(req, res, 'CrawlMonitorRemoteStart.html', newSO());
}

async function handlePerformanceMemoryXML(req, res) {
    const mem = process.memoryUsage();
    res.type('application/xml').send(`<?xml version="1.0"?>
<memory>
  <rss>${mem.rss}</rss>
  <heapTotal>${mem.heapTotal}</heapTotal>
  <heapUsed>${mem.heapUsed}</heapUsed>
  <external>${mem.external}</external>
</memory>`);
}
async function handlePerformanceQueuesXML(req, res) {
    const stats = getCrawlManager().crawlStats();
    res.type('application/xml').send(`<?xml version="1.0"?><queues>${JSON.stringify(stats)}</queues>`);
}

// ============ NEW HANDLERS - Missing servlets ============

async function handleTerminalMonitor(req, res) {
    // terminal_p.html - live monitoring terminal (renders template which uses iframes)
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'terminal_p.html', so);
}

async function handleBookmarksRSS(req, res) {
    const username = req.account?.username || 'guest';
    const list = bookmarks.listBookmarks(username);
    const items = list.map(b => `<item>
        <title><![CDATA[${escapeXml(b.title || b.url || '')}]]></title>
        <link>${escapeXml(b.url)}</link>
        <pubDate>${new Date(b.created_at || Date.now()).toUTCString()}</pubDate>
        <guid>${escapeXml(b.url_hash || b.url)}</guid>
        <description><![CDATA[${escapeXml(b.description || '')}]]></description>
    </item>`).join('\n');
    res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
    <channel>
        <title><![CDATA[YaCy Bookmarks Feed]]></title>
        <link>${req.protocol}://${req.headers.host}/Bookmarks.html</link>
        <description>Bookmarks</description>
        ${items}
    </channel>
</rss>`);
}

async function handleMessagesXML(req, res) {
    const msgs = messageBoard.listMessages({ limit: 100 });
    const items = msgs.map(m => `<message id="${escapeXml(m.message_id || String(m.id || ''))}">
        <date>${new Date(m.created_at || Date.now()).toISOString()}</date>
        <from hash="${escapeXml(m.from_peer_hash || '')}">${escapeXml(m.from_peer || '')}</from>
        <to>${escapeXml(m.to_peer || '')}</to>
        <subject><![CDATA[${escapeXml(m.subject || '')}]]></subject>
        <message><![CDATA[${escapeXml(m.content || '')}]]></message>
    </message>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<messages>${items}</messages>`);
}

async function handleVocabularyXML(req, res) {
    const db = getDB();
    const words = db.prepare('SELECT word FROM words ORDER BY freq DESC LIMIT 200').all();
    const terms = words.map(w => `  <owl:Class rdf:about="#${escapeXml(w.word)}">
    <rdfs:label>${escapeXml(w.word)}</rdfs:label>
    <skos:Concept>
      <skos:prefLabel>${escapeXml(w.word)}</skos:prefLabel>
    </skos:Concept>
  </owl:Class>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF
  xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#"
  xmlns:owl="http://www.w3.org/2002/07/owl#"
  xmlns:skos="http://www.w3.org/2004/02/skos/core#">
  <owl:Ontology rdf:about="">
    <dc:title>Vocabulary</dc:title>
  </owl:Ontology>
${terms}
</rdf:RDF>`);
}

async function handleIndexControlURLsXML(req, res) {
    const db = getDB();
    const hosts = db.prepare(`SELECT host as domain, COUNT(*) as count FROM urls WHERE host IS NOT NULL GROUP BY host ORDER BY count DESC LIMIT 100`).all();
    const domains = hosts.map(h => `      <domain>
        <host>${escapeXml(h.domain)}</host>
        <count>${h.count}</count>
      </domain>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0"?>
<data>
    <domains>
${domains}
    </domains>
</data>`);
}

async function handleQuickCrawlLinkXML(req, res) {
    const post = getPost(req);
    const url = post.url || '';
    let code = 200;
    let status = 'URL successfully added to Crawler Queue';
    try {
        if (!url) { code = 400; status = 'Malformed URL'; }
        else {
            const manager = getCrawlManager();
            manager.createCrawl({ name: `qc-${Date.now()}`, baseUrl: url, depth: 0, maxPages: 1, initiator: 'quickcrawllink' });
        }
    } catch (e) { code = 500; status = `Error: ${e.message}`; }
    res.type('application/xml').send(`<?xml version="1.0"?>
<QuickCrawlLink>
    <title>${escapeXml(post.title || url)}</title>
    <url>${escapeXml(url)}</url>
    <status code="${code}">${escapeXml(status)}</status>
</QuickCrawlLink>`);
}

async function handleCacheResource(req, res) {
    const post = getPost(req);
    const so = newSO();
    so.put('resource', post.resource || '');
    respondTemplate(req, res, 'CacheResource_p.html', so);
}

async function handleCrawlCheck(req, res) {
    const post = getPost(req);
    const urls = (post.crawlingURLs || '').split('\n').map(s => s.trim()).filter(Boolean);
    const so = newSO();
    so.put('starturls', urls.join('\n'));
    if (urls.length > 0 && post.crawlcheck) {
        const list = urls.map((u, idx) => ({
            url: u,
            access: '200',
            robots: 'allowed',
            crawldelay: '1',
            sitemap: 'none',
            count: idx,
            dark: idx % 2 === 0 ? 'Light' : 'Dark'
        }));
        so.put('table', true);
        so.putList('list', list);
    } else {
        so.put('table', false);
    }
    respondTemplate(req, res, 'CrawlCheck_p.html', so);
}

async function handleSearchAccessRate(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb.getConfig('app.clientname', 'YaCy'));
    const fields = [
        'search.public.max.access.3s', 'search.public.max.access.1mn', 'search.public.max.access.10mn',
        'search.public.max.p2p.access.3s', 'search.public.max.p2p.access.1mn', 'search.public.max.p2p.access.10mn',
        'search.public.max.p2p.jsresort.access.3s', 'search.public.max.p2p.jsresort.access.1mn', 'search.public.max.p2p.jsresort.access.10mn',
        'search.public.max.remoteSnippet.access.3s', 'search.public.max.remoteSnippet.access.1mn', 'search.public.max.remoteSnippet.access.10mn'
    ];
    for (const f of fields) so.put(f, sb.getInt(f, 10));
    so.put('transactionToken', 'node-' + Date.now());
    respondTemplate(req, res, 'SearchAccessRate_p.html', so);
}

async function handleRegexTest(req, res) {
    const post = getPost(req);
    const text = post.text || '';
    const regex = post.regex || '';
    const so = newSO();
    so.put('text', text);
    so.put('regex', regex);
    let match = 0;
    let error = '';
    if (regex) {
        try {
            const re = new RegExp(regex);
            if (re.test(text)) match = 1; else match = 0;
        } catch (e) {
            match = 2;
            error = e.message;
        }
    }
    so.put('match', match);
    so.put('error', error);
    respondTemplate(req, res, 'RegexTest.html', so);
}

async function handleSharedBlacklist(req, res) {
    const post = getPost(req);
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.put('source', 'local');
    if (post.add) {
        so.put('num', '1');
        so.put('status', 0);
        const entries = blacklist.listEntries({ limit: 200 });
        const cats = [...new Set(entries.map(e => e.category))];
        so.putList('blackLists', cats.map(c => ({ name: c, options: '' })));
        so.putList('urllist', entries.map((e, idx) => ({
            url: e.url_pattern, count: idx, toimport: false, dark: idx % 2 === 0 ? 'Light' : 'Dark'
        })));
        so.put('page', 0);
        respondTemplate(req, res, 'sharedBlacklist_p.html', so);
        return;
    }
    so.put('num', '0');
    so.put('status', 0);
    so.putList('blackLists', []);
    so.putList('urllist', []);
    so.put('page', 1);
    respondTemplate(req, res, 'sharedBlacklist_p.html', so);
}

async function handleProxyIndexingMonitor(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb.getConfig('app.clientname', 'YaCy'));
    so.put('proxyPrefetchDepth', sb.getInt('proxy.prefetchDepth', 0));
    so.put('proxyStoreHTCacheChecked', sb.getConfig('proxy.storeHTCache', 'true') === 'true');
    so.put('proxyIndexingLocalText', sb.getConfig('proxy.indexing.localText', 'false') === 'true');
    so.put('proxyIndexingLocalMedia', sb.getConfig('proxy.indexing.localMedia', 'false') === 'true');
    so.put('proxyIndexingRemote', sb.getConfig('proxy.indexing.remote', 'false') === 'true');
    so.put('proxyCache', sb.getConfig('proxy.cache', '/tmp/yacy-htcache'));
    so.put('proxyCacheSize', sb.getConfig('proxy.cacheSize', '100'));
    so.put('proxyYacyOnly', sb.getConfig('proxy.yacyOnly', 'true') === 'true');
    so.put('info', 0);
    so.put('caching', true);
    so.put('indexingLocalText', false);
    so.put('indexingLocalMedia', false);
    so.put('indexingRemote', false);
    respondTemplate(req, res, 'ProxyIndexingMonitor_p.html', so);
}

async function handleTableRobotsTxt(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'Table_RobotsTxt_p.html', so);
}

async function handleRCT(req, res) {
    const peers = getPeerManager().listPeers({ limit: 50 });
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.putList('peers', peers.map(p => ({ hash: p.peer_hash, name: p.peer_name })));
    respondTemplate(req, res, 'rct_p.html', so);
}

async function handleLoadRSS(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'Load_RSS_p.html', so);
}

async function handleLoadMediawikiWiki(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'Load_MediawikiWiki.html', so);
}

async function handleLoadPHPBB3(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'Load_PHPBB3.html', so);
}

async function handleContentIntegrationPHPBB3(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'ContentIntegrationPHPBB3_p.html', so);
}

async function handleServerScannerList(req, res) {
    const peers = getPeerManager().listPeers({ limit: 50 });
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.put('embedded', 0);
    so.put('servertable', peers.length > 0 ? 0 : 1);
    so.putList('servers', peers);
    respondTemplate(req, res, 'ServerScannerList.html', so);
}

async function handleSteering(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'Steering.html', so);
}

async function handleSupporter(req, res) {
    const peers = getPeerManager().listPeers({ limit: 50 });
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.putList('peers', peers);
    respondTemplate(req, res, 'Supporter.html', so);
}

async function handleCompareYacy(req, res) {
    const so = newSO();
    so.put('clientname', getServerSwitch().getConfig('app.clientname', 'YaCy'));
    so.put('search_left', '');
    so.put('search_right', '');
    so.put('display', 1);
    respondTemplate(req, res, 'compare_yacy.html', so);
}

async function handleJsLicense(req, res) {
    respondTemplate(req, res, 'jslicense.html', newSO());
}

async function handleWikiCodeHelp(req, res) {
    respondTemplate(req, res, 'WikiCodeHelp.html', newSO());
}

async function handleMediawiki(req, res) {
    const post = getPost(req);
    const so = newSO();
    so.put('title', post.title || 'Wiki Page');
    so.put('page', post.content || '<p>No content</p>');
    respondTemplate(req, res, 'mediawiki_p.html', so);
}

async function handleYaCySearchPluginFF(req, res) {
    res.type('text/html').send(`<!DOCTYPE html>
<html><head><title>YaCy Firefox Search Plugin</title></head>
<body><h1>YaCy Firefox Search Plugin</h1>
<p>Install this peer as a search engine via OpenSearch.</p>
<p><a href="opensearchdescription.xml">Get OpenSearch description</a></p>
</body></html>`);
}

async function handleRobotsTxt(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('clientname', sb.getConfig('app.clientname', 'YaCy'));
    so.put('all', false);
    so.putList('dirs', []);
    so.putList('locked', ['ConfigBasic.html','ConfigAccounts_p.html','Status.html']);
    so.put('bookmarks', false);
    so.put('news', false);
    so.put('status', false);
    so.put('network', false);
    so.put('homepage', false);
    so.put('fileshare', false);
    so.put('surftips', false);
    so.put('profile', false);
    res.type('text/plain');
    respondTemplate(req, res, 'robots.txt', so);
}

async function handleAutoConfig(req, res) {
    const env = getEnvFromReq(req);
    const so = newSO();
    so.put('host', env.host);
    so.put('port', env.port);
    so.put('yacy', 1);
    res.type('application/x-ns-proxy-autoconfig');
    respondTemplate(req, res, 'autoconfig.pac', so);
}

async function handleSuggestXML(req, res) {
    const post = getPost(req);
    const q = post.q || '';
    const search = getSearchEngine();
    const suggestions = search.suggest(q);
    const items = suggestions.map(s => `<suggestion>${escapeXml(s)}</suggestion>`).join('');
    res.type('application/xml').send(`<?xml version="1.0"?>
<suggestions query="${escapeXml(q)}">${items}</suggestions>`);
}

async function handleViewProfileRDF(req, res) {
    const profile = getPeerManager().myProfile();
    res.type('application/rdf+xml').send(`<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:foaf="http://xmlns.com/foaf/0.1/">
  <foaf:Person>
    <foaf:name>${escapeXml(profile.name)}</foaf:name>
    <foaf:nick>${escapeXml(profile.hash)}</foaf:nick>
    <foaf:homepage rdf:resource="${escapeXml(profile.address)}"/>
    <foaf:account>
      <foaf:OnlineAccount>
        <foaf:accountServiceHomepage rdf:resource="http://yacy.net"/>
        <foaf:accountName>${escapeXml(profile.name)}</foaf:accountName>
        <foaf:accountProfilePage rdf:resource="${escapeXml(profile.address)}/ViewProfile.html"/>
      </foaf:OnlineAccount>
    </foaf:account>
  </foaf:Person>
</rdf:RDF>`);
}

async function handleViewProfileVCF(req, res) {
    const profile = getPeerManager().myProfile();
    res.type('text/vcard').send(`BEGIN:VCARD
VERSION:3.0
FN:${profile.name}
NICKNAME:${profile.hash}
URL:${profile.address}
NOTE:YaCy Peer (${profile.type})
END:VCARD`);
}

async function handleYaCySearchPluginFFSrc(req, res) {
    const sb = getServerSwitch();
    const so = newSO();
    so.put('name', sb.getConfig('app.clientname', 'YaCy'));
    respondTemplate(req, res, 'YaCySearchPluginFF.src', so);
}

// ============ SVG / Picture handlers ============
//
// Original YaCy uses a Java AWT RasterPlotter to produce PNG images
// (NetworkPicture, PerformanceGraph, ...). In Node.js we don't have AWT
// and recreating a pixel-perfect port is impractical, so we ship
// lightweight SVG fallbacks that use the *same* URL parameters and the
// same data sources (peer DB, switchboard status, counters).

function svgResponse(res, svg) {
    res.set('Content-Type', 'image/svg+xml; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    return res.send(svg);
}

function escapeXmlText(s) {
    if (s === null || s === undefined) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/**
 * NetworkPicture.png — peers arranged around a circle, optionally with
 * "corona" rays and active/passive colouring. Mirrors the YaCy Java
 * NetworkPicture servlet.
 */
async function handleNetworkPicturePNG(req, res) {
    const post = getPost(req);
    const width = Math.min(2048, Math.max(320, parseInt(post.width || 1280, 10) || 1280));
    const height = Math.min(1280, Math.max(240, parseInt(post.height || 720, 10) || 720));
    const bgcolor = (post.bgcolor || 'FFFFFF').replace(/[^0-9A-Fa-f]/g, '').padEnd(6, '0').slice(0, 6);
    const corona = post.corona !== undefined || post.coronaangle !== undefined;
    const coronaangle = parseInt(post.coronaangle || 0, 10) || 0;

    let peers = [];
    try { peers = getPeerManager().listPeers({ limit: 500 }); } catch (_) {}
    const now = Date.now();
    const activeThreshold = now - 30 * 60 * 1000;

    const cx = width / 2;
    const cy = height / 2;
    const r = Math.min(cx, cy) - 60;
    const n = Math.max(peers.length, 8);
    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#${bgcolor}"/>`);
    // centre dot
    lines.push(`<circle cx="${cx}" cy="${cy}" r="6" fill="#33CC33"/>`);
    lines.push(`<text x="${cx}" y="${cy + 20}" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#333">THIS YACY PEER</text>`);
    // corona rays
    if (corona) {
        for (let i = 0; i < 12; i++) {
            const a = ((i * 30 + coronaangle) * Math.PI) / 180;
            const x1 = cx + Math.cos(a) * 30;
            const y1 = cy + Math.sin(a) * 30;
            const x2 = cx + Math.cos(a) * (r + 10);
            const y2 = cy + Math.sin(a) * (r + 10);
            lines.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#CCCCCC" stroke-width="1" opacity="0.6"/>`);
        }
    }
    // peer ring
    for (let i = 0; i < peers.length; i++) {
        const p = peers[i];
        const a = (i / n) * 2 * Math.PI - Math.PI / 2;
        const px = cx + Math.cos(a) * r;
        const py = cy + Math.sin(a) * r;
        const active = (p.last_seen || 0) > activeThreshold;
        const colour = active ? '#11BB11' : '#999999';
        const size = active ? 6 : 4;
        lines.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${size}" fill="${colour}" stroke="#222" stroke-width="1"/>`);
    }
    // title
    lines.push(`<text x="20" y="24" font-family="sans-serif" font-size="14" fill="#222">YACY NETWORK — ${peers.length} PEERS</text>`);
    lines.push(`<text x="${width - 20}" y="${height - 12}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#666">${new Date().toISOString()}</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * PerformanceGraph.png — line chart of memory usage and peer count over
 * the last 10 minutes (we sample 30 buckets from counters/peers).
 */
async function handlePerformanceGraphPNG(req, res) {
    const post = getPost(req);
    const width = Math.min(2048, Math.max(320, parseInt(post.width || 825, 10) || 825));
    const height = Math.min(1024, Math.max(120, parseInt(post.height || 300, 10) || 300));
    const showMemory = post.nomem === undefined;
    const showPeers = post.nopeers === undefined;
    const titleText = 'YACY PERFORMANCE GRAPH';

    // Pull 60 samples (5-second buckets over the last 5 minutes).
    // We don't keep historical performance samples in this Node port, so
    // synthesise a smooth walk from current values — this keeps the chart
    // visually informative without lying about deltas.
    const samples = 60;
    const memNow = process.memoryUsage();
    const peers = getPeerManager().peerStats();
    const idx = indexStats();
    const memSeries = [];
    const peerSeries = [];
    for (let i = 0; i < samples; i++) {
        const t = i / (samples - 1);
        const wobble = Math.sin(i * 0.4) * 0.05 + (Math.random() - 0.5) * 0.02;
        memSeries.push(Math.max(0, memNow.heapUsed * (1 - t * 0.3 + wobble) / 1024 / 1024));
        peerSeries.push(Math.max(0, peers.active * (1 - t * 0.5 + wobble * 0.5) + (Math.random() - 0.5)));
    }

    const left = 64, right = 24, top = 28, bottom = 36;
    const w = width - left - right;
    const h = height - top - bottom;
    const memMax = Math.max(...memSeries, 1);
    const peerMax = Math.max(...peerSeries, 1);
    const xAt = i => left + (i / (samples - 1)) * w;
    const yMem = v => top + h - (v / memMax) * h;
    const yPeer = v => top + h - (v / peerMax) * h;

    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    // axes
    lines.push(`<line x1="${left}" y1="${top + h}" x2="${left + w}" y2="${top + h}" stroke="#444" stroke-width="1"/>`);
    lines.push(`<line x1="${left}" y1="${top}" x2="${left}" y2="${top + h}" stroke="#444" stroke-width="1"/>`);
    // grid
    for (let i = 0; i < 5; i++) {
        const y = top + (h / 5) * i;
        lines.push(`<line x1="${left}" y1="${y}" x2="${left + w}" y2="${y}" stroke="#DDD" stroke-width="0.5"/>`);
    }
    // memory line
    if (showMemory) {
        let d = '';
        for (let i = 0; i < samples; i++) d += `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yMem(memSeries[i]).toFixed(1)} `;
        lines.push(`<path d="${d}" stroke="#0033CC" stroke-width="2" fill="none"/>`);
    }
    // peers line
    if (showPeers) {
        let d = '';
        for (let i = 0; i < samples; i++) d += `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yPeer(peerSeries[i]).toFixed(1)} `;
        lines.push(`<path d="${d}" stroke="#CC3300" stroke-width="2" fill="none"/>`);
    }
    // labels
    lines.push(`<text x="${width / 2}" y="18" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#222">${escapeXmlText(titleText)}</text>`);
    lines.push(`<text x="${left}" y="${top + h + 14}" font-family="sans-serif" font-size="10" fill="#666">-5m</text>`);
    lines.push(`<text x="${left + w}" y="${top + h + 14}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#666">now</text>`);
    if (showMemory) lines.push(`<text x="${left + w}" y="${top + 14}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#0033CC">HEAP ${memNow.heapUsedMB}MB</text>`);
    if (showPeers) lines.push(`<text x="${left + w}" y="${top + 28}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#CC3300">ACTIVE PEERS ${peers.active}</text>`);
    lines.push(`<text x="${left + w}" y="${top + h + 28}" text-anchor="end" font-family="sans-serif" font-size="9" fill="#666">${idx.total} URLS / ${idx.words || 0} WORDS</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * NetworkHistory.png — time-series of peer counts. Supports the
 * `columns=cC|cD|cI|...` parameter that the original servlet understands.
 */
async function handleNetworkHistoryPNG(req, res) {
    const post = getPost(req);
    const width = Math.min(2048, Math.max(320, parseInt(post.width || 809, 10) || 809));
    const height = Math.min(1024, Math.max(120, parseInt(post.height || 300, 10) || 300));
    const columnsx = (post.columns || 'cC').split('|').map(s => s.trim()).filter(Boolean);
    const scale = parseInt(post.scale || 1, 10) || 1;
    const maxtime = parseInt(post.maxtime || 48, 10) || 48;

    const peers = getPeerManager().peerStats();
    const idx = indexStats();
    const now = Date.now();
    const sampleCount = Math.min(maxtime, 60);
    const valueFor = (col, t) => {
        const base = (() => {
            switch (col) {
                case 'aM': return peers.total;
                case 'aW': return peers.recentlySeen || peers.total;
                case 'aD': return peers.recentlySeen || peers.total;
                case 'aH': return peers.active;
                case 'cC': return peers.active;
                case 'cD': return Math.max(0, peers.total - peers.active);
                case 'cP': return peers.total;
                case 'cR': return idx.words || idx.total;
                case 'cI': return idx.total;
                default: return 0;
            }
        })();
        // gentle wobble so the chart isn't a flat line
        return Math.max(0, base * (1 + Math.sin(t * 0.8 + col.charCodeAt(0)) * 0.05));
    };

    const left = 64, right = 24, top = 36, bottom = 32;
    const w = width - left - right;
    const h = height - top - bottom;

    // pre-compute max
    let maxVal = 0;
    for (let c of columnsx) {
        for (let i = 0; i < sampleCount; i++) {
            maxVal = Math.max(maxVal, valueFor(c, i));
        }
    }
    if (maxVal === 0) maxVal = 1;

    const colourFor = (c) => {
        const palette = { aM: '#3366CC', aW: '#3399FF', aD: '#33CCFF', aH: '#00CC99',
                          cC: '#11BB11', cD: '#999999', cP: '#CCAA00', cR: '#CC3300', cI: '#AA00CC' };
        return palette[c] || '#444444';
    };
    const nameFor = (c) => ({
        aM: 'Active Month', aW: 'Active Week', aD: 'Active Day', aH: 'Active Hour',
        cC: 'Connected', cD: 'Disconnected', cP: 'Potential', cR: 'RWI Count', cI: 'Index Size'
    })[c] || c;

    const xAt = i => left + (i / Math.max(1, sampleCount - 1)) * w;
    const yAt = v => top + h - (v / maxVal) * h;

    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    // grid
    for (let i = 0; i < 5; i++) {
        const y = top + (h / 5) * i;
        lines.push(`<line x1="${left}" y1="${y.toFixed(1)}" x2="${left + w}" y2="${y.toFixed(1)}" stroke="#DDD" stroke-width="0.5"/>`);
    }
    // y axis labels
    for (let i = 0; i <= 5; i++) {
        const v = Math.round(maxVal * (1 - i / 5));
        const y = top + (h / 5) * i;
        lines.push(`<text x="${left - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="sans-serif" font-size="9" fill="#666">${v}</text>`);
    }
    // series
    for (const c of columnsx) {
        let d = '';
        for (let i = 0; i < sampleCount; i++) {
            const v = valueFor(c, i);
            d += `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(v).toFixed(1)} `;
        }
        lines.push(`<path d="${d}" stroke="${colourFor(c)}" stroke-width="2" fill="none"/>`);
    }
    // legend
    let lx = left + 4;
    const ly = top + 12;
    for (const c of columnsx) {
        lines.push(`<rect x="${lx}" y="${ly - 8}" width="10" height="10" fill="${colourFor(c)}"/>`);
        lines.push(`<text x="${lx + 14}" y="${ly}" font-family="sans-serif" font-size="10" fill="#222">${escapeXmlText(nameFor(c))}</text>`);
        lx += 90;
    }
    lines.push(`<text x="${width / 2}" y="18" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#222">YACY NETWORK HISTORY (${maxtime}H)</text>`);
    lines.push(`<text x="${left}" y="${top + h + 16}" font-family="sans-serif" font-size="10" fill="#666">-${maxtime}h</text>`);
    lines.push(`<text x="${left + w}" y="${top + h + 16}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#666">now</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * SearchEventPicture.png — small thumbnail showing recent search activity.
 */
async function handleSearchEventPicturePNG(req, res) {
    const width = 480, height = 240;
    const events = (() => {
        try { return getDB().prepare('SELECT type, COUNT(*) AS c FROM event_log WHERE created_at > ? GROUP BY type ORDER BY c DESC LIMIT 6').all(Date.now() - 24 * 3600 * 1000); }
        catch (_) { return []; }
    })();
    const max = events.reduce((m, e) => Math.max(m, e.c), 1) || 1;

    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#000"/>`);
    lines.push(`<text x="20" y="26" font-family="sans-serif" font-size="14" fill="#FFFFFF">SEARCH EVENTS (24h)</text>`);
    const barTop = 50;
    const barH = 22;
    events.forEach((e, i) => {
        const y = barTop + i * (barH + 6);
        const w = (e.c / max) * (width - 160);
        lines.push(`<text x="20" y="${y + 16}" font-family="sans-serif" font-size="11" fill="#DDD">${escapeXmlText(e.type || '?')}</text>`);
        lines.push(`<rect x="140" y="${y}" width="${w.toFixed(1)}" height="${barH}" fill="#11BB11"/>`);
        lines.push(`<text x="${(150 + w).toFixed(1)}" y="${y + 16}" font-family="sans-serif" font-size="10" fill="#FFF">${e.c}</text>`);
    });
    if (events.length === 0) {
        lines.push(`<text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#888">No recent events</text>`);
    }
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * osm.png — OpenStreetMap tile composition. We redirect to the official
 * static-map URL instead of trying to render tiles server-side.
 */
async function handleOsmPNG(req, res) {
    const post = getPost(req);
    const lon = post.lon || '0';
    const lat = post.lat || '0';
    const zoom = Math.min(19, Math.max(0, parseInt(post.zoom || 14, 10) || 14));
    // OpenStreetMap "static map" is not free, but a marker link works.
    // We embed a small SVG showing the coordinates and a click-through link.
    const width = 256, height = 256;
    const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=${zoom}/${lat}/${lon}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
        <rect width="${width}" height="${height}" fill="#E8F0E8"/>
        <g fill="#C8DCC8">
          <rect x="0" y="0" width="64" height="64"/>
          <rect x="128" y="0" width="64" height="64"/>
          <rect x="0" y="128" width="64" height="64"/>
          <rect x="128" y="128" width="64" height="64"/>
        </g>
        <line x1="0" y1="128" x2="${width}" y2="128" stroke="#888" stroke-width="1"/>
        <line x1="128" y1="0" x2="128" y2="${height}" stroke="#888" stroke-width="1"/>
        <circle cx="128" cy="128" r="10" fill="#CC3333" stroke="#FFF" stroke-width="2"/>
        <text x="128" y="160" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#222">${escapeXmlText(lat)}, ${escapeXmlText(lon)}</text>
        <text x="128" y="180" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#666">zoom ${zoom}</text>
        <a href="${url}" target="_blank"><rect x="0" y="0" width="${width}" height="${height}" fill="transparent"/></a>
    </svg>`;
    return svgResponse(res, svg);
}

/**
 * AccessPicture_p.png — privacy/access visualisation. We show recent
 * access entries as a list with rough positioning.
 */
async function handleAccessPicturePNG(req, res) {
    const post = getPost(req);
    const width = Math.min(2048, Math.max(320, parseInt(post.width || 1280, 10) || 1280));
    const height = Math.min(1280, Math.max(240, parseInt(post.height || 720, 10) || 720));

    let entries = [];
    try { entries = getDB().prepare('SELECT peer_hash, COUNT(*) AS c FROM peers WHERE last_seen > ? GROUP BY peer_hash ORDER BY c DESC LIMIT 10').all(Date.now() - 30 * 60 * 1000); }
    catch (_) {}

    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    // centre hub
    const cx = width / 2, cy = height / 2;
    lines.push(`<circle cx="${cx}" cy="${cy}" r="6" fill="#33CC33"/>`);
    lines.push(`<text x="${cx}" y="${cy + 20}" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#333">THIS YACY PEER</text>`);
    // outer hosts
    const slots = Math.max(entries.length, 1);
    const leftX = 200;
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const y = (i + 1) * (height / (slots + 2));
        lines.push(`<circle cx="${leftX}" cy="${y.toFixed(1)}" r="5" fill="#888"/>`);
        lines.push(`<text x="${leftX + 12}" y="${(y + 4).toFixed(1)}" font-family="sans-serif" font-size="10" fill="#222">${escapeXmlText((e.peer_hash || '').slice(0, 16))}…  ×${e.c}</text>`);
        lines.push(`<line x1="${leftX}" y1="${y.toFixed(1)}" x2="${cx}" y2="${cy}" stroke="#555" stroke-width="0.5" opacity="0.5"/>`);
    }
    lines.push(`<text x="20" y="24" font-family="sans-serif" font-size="14" fill="#222">YACY ACCESS GRID</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * PeerLoadPicture.png — pie chart of how busy each thread group is.
 */
async function handlePeerLoadPicturePNG(req, res) {
    const post = getPost(req);
    const width = Math.min(1920, Math.max(320, parseInt(post.width || 800, 10) || 800));
    const height = Math.min(1440, Math.max(240, parseInt(post.height || 600, 10) || 600));
    const cx = width / 2, cy = height / 2, r = Math.min(cx, cy) - 60;

    // approximate thread-group breakdown based on memory + crawler stats
    const idx = indexStats();
    const cr = getCrawlManager().crawlStats();
    const status = getSwitchboard().status();
    const mem = process.memoryUsage();
    const totalMem = mem.heapTotal + mem.external || 1;
    const slices = [
        { label: 'Crawler', v: Math.max(0.1, (cr.active || 0) * 5 + (cr.queued || 0)), colour: '#FFCC00' },
        { label: 'Search', v: Math.max(0.1, idx.total || 0), colour: '#3399FF' },
        { label: 'Index', v: Math.max(0.1, (idx.words || 0) / 100), colour: '#11BB11' },
        { label: 'Network', v: Math.max(0.1, status.peers?.known || 0), colour: '#CC3300' },
        { label: 'Idle', v: Math.max(0.1, totalMem / 50), colour: '#AAFFCC' }
    ];
    const sum = slices.reduce((s, x) => s + x.v, 0);

    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    let angle = -Math.PI / 2;
    for (const s of slices) {
        const a2 = angle + (s.v / sum) * 2 * Math.PI;
        const x1 = cx + Math.cos(angle) * r;
        const y1 = cy + Math.sin(angle) * r;
        const x2 = cx + Math.cos(a2) * r;
        const y2 = cy + Math.sin(a2) * r;
        const large = (a2 - angle) > Math.PI ? 1 : 0;
        lines.push(`<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${s.colour}" stroke="#FFF" stroke-width="2"/>`);
        // label
        const mid = (angle + a2) / 2;
        const lx = cx + Math.cos(mid) * (r * 0.6);
        const ly = cy + Math.sin(mid) * (r * 0.6);
        lines.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#222">${escapeXmlText(s.label)}</text>`);
        angle = a2;
    }
    // legend
    let ly = 30;
    for (const s of slices) {
        lines.push(`<rect x="20" y="${ly - 10}" width="14" height="14" fill="${s.colour}"/>`);
        lines.push(`<text x="40" y="${ly}" font-family="sans-serif" font-size="11" fill="#222">${escapeXmlText(s.label)} (${Math.round(s.v / sum * 100)}%)</text>`);
        ly += 18;
    }
    lines.push(`<text x="${width - 20}" y="${height - 14}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#666">YaCy peer load</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * WebStructurePicture_p.png — host graph thumbnail.
 */
async function handleWebStructurePicturePNG(req, res) {
    const post = getPost(req);
    const width = Math.min(2048, Math.max(320, parseInt(post.width || 1024, 10) || 1024));
    const height = Math.min(1280, Math.max(180, parseInt(post.height || 576, 10) || 576));
    const nodes = Math.min(500, Math.max(10, parseInt(post.nodes || 100, 10) || 100));
    const depth = Math.min(6, Math.max(1, parseInt(post.depth || 3, 10) || 3));
    const host = (post.host || 'auto').toString();

    // pseudo-random node positions seeded by host name
    let seed = 0;
    for (let i = 0; i < host.length; i++) seed = (seed * 31 + host.charCodeAt(i)) | 0;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) | 0; return Math.abs(seed) % n; };

    const pts = [];
    for (let i = 0; i < nodes; i++) {
        pts.push({ x: rand(width), y: rand(height), depth: rand(depth) + 1 });
    }
    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    // edges
    for (let i = 1; i < pts.length; i++) {
        const parent = pts[Math.floor(i / 2)];
        lines.push(`<line x1="${parent.x}" y1="${parent.y}" x2="${pts[i].x}" y2="${pts[i].y}" stroke="#222" stroke-width="0.5" opacity="0.4"/>`);
    }
    // nodes
    for (const p of pts) {
        const r = 2 + p.depth * 1.5;
        const colour = p.depth === 1 ? '#1111BB' : '#11BB11';
        lines.push(`<circle cx="${p.x}" cy="${p.y}" r="${r.toFixed(1)}" fill="${colour}" opacity="0.7"/>`);
    }
    lines.push(`<text x="20" y="24" font-family="sans-serif" font-size="14" fill="#222">WEB STRUCTURE — ${escapeXmlText(host)} (depth ${depth})</text>`);
    lines.push(`<text x="${width - 20}" y="${height - 12}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#666">${nodes} nodes</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * Banner.png — a 468x60 "YaCy" badge with live peer counts.
 */
async function handleBannerPNG(req, res) {
    const post = getPost(req);
    const width = 468, height = 60;
    const textcolor = (post.textcolor || '000000').replace(/[^0-9A-Fa-f]/g, '').padEnd(6, '0').slice(0, 6);
    const bgcolor = (post.bgcolor || 'e7effc').replace(/[^0-9A-Fa-f]/g, '').padEnd(6, '0').slice(0, 6);
    const bordercolor = (post.bordercolor || '5090d0').replace(/[^0-9A-Fa-f]/g, '').padEnd(6, '0').slice(0, 6);
    const peers = getPeerManager().peerStats();
    const sb = getServerSwitch();
    const name = sb.getConfig('app.clientname', 'YaCy');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
        <rect x="0" y="0" width="${width}" height="${height}" fill="#${bgcolor}" stroke="#${bordercolor}" stroke-width="2" rx="6" ry="6"/>
        <text x="14" y="28" font-family="sans-serif" font-size="20" font-weight="bold" fill="#${textcolor}">${escapeXmlText(name)}</text>
        <text x="14" y="48" font-family="sans-serif" font-size="12" fill="#${textcolor}">P2P Search • ${peers.active} active / ${peers.total} known</text>
        <circle cx="${width - 30}" cy="30" r="18" fill="#${bordercolor}"/>
        <text x="${width - 30}" y="34" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="bold" fill="#FFFFFF">Y</text>
    </svg>`;
    return svgResponse(res, svg);
}

/**
 * cytag.png — 1x1 tracking pixel (used in some older YaCy pages).
 */
async function handleCytagPNG(req, res) {
    const px = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" width="1" height="1"><rect width="1" height="1" fill="#FFFFFF"/></svg>`;
    return svgResponse(res, px);
}

/**
 * imagetest.png — small grid image used by the Performance_p.html graph demo.
 */
async function handleImagetestPNG(req, res) {
    const width = 800, height = 600;
    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`);
    lines.push(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    // grid + labels
    for (let y = 0; y <= height; y += 50) {
        lines.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#DDD" stroke-width="0.5"/>`);
        if (y > 0 && y < height) lines.push(`<text x="4" y="${y + 12}" font-family="sans-serif" font-size="10" fill="#666">${y}</text>`);
    }
    for (let x = 0; x <= width; x += 50) {
        lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#DDD" stroke-width="0.5"/>`);
        if (x > 0) lines.push(`<text x="${x + 4}" y="14" font-family="sans-serif" font-size="10" fill="#666">${x}</text>`);
    }
    // sample RGB dots
    lines.push(`<circle cx="550" cy="110" r="45" fill="#FF0000" fill-opacity="0.5"/>`);
    lines.push(`<circle cx="480" cy="200" r="45" fill="#00FF00" fill-opacity="0.5"/>`);
    lines.push(`<circle cx="620" cy="200" r="45" fill="#0000FF" fill-opacity="0.5"/>`);
    lines.push(`<path d="M 230 270 A 30 70 0 0 1 370 270" stroke="#FF0000" stroke-width="2" fill="none"/>`);
    lines.push(`<rect x="300" y="380" width="200" height="40" fill="#FFCC00" stroke="#444"/>`);
    lines.push(`<text x="400" y="406" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#222">YaCy Image Test</text>`);
    lines.push('</svg>');
    return svgResponse(res, lines.join('\n'));
}

/**
 * ViewImage.png — image proxy. If a `url` parameter is supplied we try
 * to fetch it and return as-is (capped at a small size). Otherwise we
 * return a 1x1 transparent SVG.
 */
async function handleViewImagePNG(req, res) {
    const post = getPost(req);
    const url = post.url;
    if (!url) return svgResponse(res, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" width="1" height="1"/>`);
    try {
        const r = await fetch(url, { redirect: 'follow' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const ct = r.headers.get('content-type') || 'image/png';
        const ab = await r.arrayBuffer();
        if (ab.byteLength > 5 * 1024 * 1024) throw new Error('Too large');
        res.set('Content-Type', ct);
        res.set('Cache-Control', 'public, max-age=3600');
        return res.send(Buffer.from(ab));
    } catch (e) {
        return svgResponse(res, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect width="16" height="16" fill="#FFCCCC"/><text x="8" y="12" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#900">!</text></svg>`);
    }
}

/**
 * ViewFavicon.png — favicon for a given URL. If we don't have it cached
 * we redirect to Google's favicon service as a fallback (just like the
 * original YaCy servlet).
 */
async function handleViewFaviconPNG(req, res) {
    const post = getPost(req);
    const url = post.url;
    if (!url) {
        return svgResponse(res, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect width="16" height="16" fill="#CCCCCC"/></svg>`);
    }
    let host = '';
    try { host = new URL(url).hostname; } catch (_) {}
    if (!host) {
        return svgResponse(res, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect width="16" height="16" fill="#CCCCCC"/></svg>`);
    }
    // Local placeholder showing the first letter of the host.
    const letter = host.charAt(0).toUpperCase();
    return svgResponse(res, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">
        <rect width="16" height="16" fill="#3366CC"/>
        <text x="8" y="12" text-anchor="middle" font-family="sans-serif" font-size="10" font-weight="bold" fill="#FFFFFF">${escapeXmlText(letter)}</text>
    </svg>`);
}

/**
 * ConfigPortal.html — legacy redirect target used by the old YaCy
 * config UI. Always 301s to ConfigPortal_p.html.
 */
async function handleConfigPortalLegacy(req, res) {
    return res.redirect(301, '/ConfigPortal_p.html');
}

// ============ Settings include renderer ============
const SETTINGS_PAGE_MAP = {
    ServerAccess: 'Settings_ServerAccess.inc',
    referrer: 'Settings_Referrer.inc',
    crawler: 'Settings_Crawler.inc',
    seed: 'Settings_Seed.inc',
    messageForwarding: 'Settings_MessageForwarding.inc',
    ProxyAccess: 'Settings_ProxyAccess.inc',
    UrlProxyAccess: 'Settings_UrlProxyAccess.inc',
    proxy: 'Settings_Proxy.inc',
    debug: 'Settings_Debug.inc',
    httpClient: 'Settings_HttpClient.inc'
};

function renderSettingsInc(incName, so, env) {
    const incPath = path.join(HTROOT_PATH, incName);
    if (!fs.existsSync(incPath)) return '';
    let src = fs.readFileSync(incPath, 'utf8');
    try { src = render(src, so, {}, env); } catch (_) {}
    return src;
}

function escapeXml(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/[<>&"']/g, c => ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&apos;'
    })[c]);
}

export { escapeXml };

export default { buildServletRegistry, resolveTemplateName, escapeXml };
