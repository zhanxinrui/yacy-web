#!/bin/bash
# Comprehensive E2E test against yacy-web
set +e
BASE=http://localhost:8091
PASS=0
FAIL=0
SKIP=0
ERRORS=()

check() {
    local desc="$1"
    local expected="$2"
    local actual="$3"
    if [[ "$actual" == "$expected" ]]; then
        PASS=$((PASS+1))
        printf "  \033[32mPASS\033[0m %s\n" "$desc"
    elif [[ "$actual" == "SKIP" ]]; then
        SKIP=$((SKIP+1))
        printf "  \033[33mSKIP\033[0m %s\n" "$desc"
    else
        FAIL=$((FAIL+1))
        ERRORS+=("$desc - expected: $expected, got: $actual")
        printf "  \033[31mFAIL\033[0m %s (got: %s)\n" "$desc" "$actual"
    fi
}

req() {
    local method="$1"
    local path="$2"
    local data="$3"
    local auth="$4"
    if [[ -n "$auth" ]]; then
        if [[ -n "$data" ]]; then
            curl -s -o /tmp/resp.body -w "%{http_code}" -X "$method" -H "Authorization: Bearer $auth" -H "Content-Type: application/json" -d "$data" "$BASE$path"
        else
            curl -s -o /tmp/resp.body -w "%{http_code}" -X "$method" -H "Authorization: Bearer $auth" "$BASE$path"
        fi
    else
        if [[ -n "$data" ]]; then
            curl -s -o /tmp/resp.body -w "%{http_code}" -X "$method" -H "Content-Type: application/json" -d "$data" "$BASE$path"
        else
            curl -s -o /tmp/resp.body -w "%{http_code}" -X "$method" "$BASE$path"
        fi
    fi
}

echo "================ AUTH ================"
code=$(req POST /api/auth/login '{"username":"admin","password":"yacy"}')
TOKEN=$(node -e "let d=require('fs').readFileSync('/tmp/resp.body','utf8');try{console.log(JSON.parse(d).token||'')}catch{console.log('')}")
check "POST /api/auth/login (admin/yacy)" "200" "$code"
[[ -z "$TOKEN" ]] && { echo "FATAL: no token"; exit 1; }

code=$(req POST /api/auth/login '{"username":"admin","password":"wrong"}')
check "POST /api/auth/login (wrong password)" "401" "$code"

code=$(req GET /api/auth/me "" "$TOKEN")
check "GET /api/auth/me" "200" "$code"

code=$(req POST /api/auth/logout "" "$TOKEN")
check "POST /api/auth/logout" "200" "$code"
req POST /api/auth/login '{"username":"admin","password":"yacy"}' > /dev/null
TOKEN=$(node -e "let d=require('fs').readFileSync('/tmp/resp.body','utf8');try{console.log(JSON.parse(d).token||'')}catch{console.log('')}")

echo ""
echo "================ INDEX ================"
code=$(req GET /api/index/stats)
check "GET /api/index/stats" "200" "$code"

code=$(req GET /api/index/urls)
check "GET /api/index/urls" "200" "$code"

code=$(req GET "/solr/select?q=example")
check "GET /solr/select?q=example" "200" "$code"

code=$(req GET "/solr/suggest?prefix=exa")
check "GET /solr/suggest?prefix=exa" "200" "$code"

code=$(req GET /solr/schema)
check "GET /solr/schema" "200" "$code"

echo ""
echo "================ SEARCH ================"
code=$(req POST /api/search '{"query":"example"}')
check "POST /api/search (single word)" "200" "$code"

code=$(req POST /api/search '{"query":"example domain"}')
check "POST /api/search (multi-word AND)" "200" "$code"

code=$(req POST /api/search '{"query":"nonexistentwordxyz"}')
check "POST /api/search (no match)" "200" "$code"

code=$(req GET "/yacysearch.json?query=example")
check "GET /yacysearch.json" "200" "$code"

code=$(req GET "/yacysearch.rss?query=example")
check "GET /yacysearch.rss" "200" "$code"

code=$(req GET "/yacysearch.atom?query=example")
check "GET /yacysearch.atom" "200" "$code"

code=$(req GET "/yacysearch.html?query=example")
check "GET /yacysearch.html" "200" "$code"

code=$(req GET "/suggest.json?query=exa")
check "GET /suggest.json" "200" "$code"

code=$(req GET "/suggest.xml?query=exa")
check "GET /suggest.xml" "200" "$code"

echo ""
echo "================ CRAWLER ================"
code=$(req GET /api/crawl)
check "GET /api/crawl" "200" "$code"

code=$(req GET /api/crawl/stats)
check "GET /api/crawl/stats" "200" "$code"

RESP=$(req POST /api/crawl/create '{"url":"https://example.com/","depth":0,"maxPages":1}' "$TOKEN")
CRAWL_ID=$(node -e "let d=require('fs').readFileSync('/tmp/resp.body','utf8');try{console.log(JSON.parse(d).crawlId||'')}catch{console.log('')}")
check "POST /api/crawl/create" "200" "$RESP"
[[ -n "$CRAWL_ID" ]] && check "crawl id assigned" "1" "1" || check "crawl id assigned" "1" "0"

if [[ -n "$CRAWL_ID" ]]; then
    code=$(req GET "/api/crawl/$CRAWL_ID")
    check "GET /api/crawl/:id" "200" "$code"

    code=$(req POST "/api/crawl/$CRAWL_ID/pause" "" "$TOKEN")
    check "POST /api/crawl/:id/pause" "200" "$code"

    code=$(req POST "/api/crawl/$CRAWL_ID/resume" "" "$TOKEN")
    check "POST /api/crawl/:id/resume" "200" "$code"
fi

echo ""
echo "================ PEERS / NETWORK ================"
code=$(req GET /api/peers)
check "GET /api/peers" "200" "$code"

code=$(req GET /api/network/stats)
check "GET /api/network/stats" "200" "$code"

code=$(req GET /Network.json)
check "GET /Network.json" "200" "$code"

code=$(req GET /Network.xml)
check "GET /Network.xml" "200" "$code"

code=$(req GET /Network.html)
check "GET /Network.html" "200" "$code"

echo ""
echo "================ BOOKMARKS ================"
code=$(req GET /api/bookmarks)
check "GET /api/bookmarks" "200" "$code"

code=$(req POST /api/bookmarks '{"url":"https://example.com/","title":"Test"}' "$TOKEN")
check "POST /api/bookmarks" "200" "$code"

code=$(req DELETE "/api/bookmarks?clear=true" "" "$TOKEN")
check "DELETE /api/bookmarks?clear=true" "200" "$code"

code=$(req GET /Bookmarks.html)
check "GET /Bookmarks.html" "200" "$code"

code=$(req GET /Bookmarks.rss)
check "GET /Bookmarks.rss" "200" "$code"

# Bookmark sub-API (YaCy-compatible)
code=$(req GET /api/bookmarks/posts/all)
check "GET /api/bookmarks/posts/all" "200" "$code"

code=$(req POST /api/bookmarks/posts/add_p '{"url":"https://example.com/e2e","title":"E2E Test"}')
check "POST /api/bookmarks/posts/add_p" "200" "$code"

code=$(req POST /api/bookmarks/posts/delete_p '{"url":"https://example.com/e2e"}')
check "POST /api/bookmarks/posts/delete_p" "200" "$code"

code=$(req GET "/api/bookmarks/posts/get?url=https://example.com")
check "GET /api/bookmarks/posts/get" "200" "$code"

code=$(req GET /api/bookmarks/tags/getTag)
check "GET /api/bookmarks/tags/getTag" "200" "$code"

code=$(req POST /api/bookmarks/tags/addTag_p '{"url":"https://example.com","tag":"e2e"}')
check "POST /api/bookmarks/tags/addTag_p" "200" "$code"

code=$(req GET /api/bookmarks/xbel/xbel)
check "GET /api/bookmarks/xbel/xbel (XBEL export)" "200" "$code"

echo ""
echo "================ MESSAGES ================"
code=$(req GET /api/messages)
check "GET /api/messages" "200" "$code"

code=$(req POST /api/messages '{"subject":"Test","body":"Hello"}' "$TOKEN")
check "POST /api/messages" "200" "$code"

code=$(req GET /Messages_p.html)
check "GET /Messages_p.html" "200" "$code"

code=$(req GET /Messages_p.rss)
check "GET /Messages_p.rss" "200" "$code"

code=$(req GET /Messages_p.xml)
check "GET /Messages_p.xml" "200" "$code"

echo ""
echo "================ BLACKLIST ================"
code=$(req GET /api/blacklist)
check "GET /api/blacklist" "200" "$code"

code=$(req POST /api/blacklist '{"urlPattern":"*spam*"}' "$TOKEN")
check "POST /api/blacklist" "200" "$code"

code=$(req DELETE /api/blacklist "" "$TOKEN")
check "DELETE /api/blacklist" "200" "$code"

code=$(req GET /Blacklist_p.html)
check "GET /Blacklist_p.html" "200" "$code"

echo ""
echo "================ CONFIG ================"
code=$(req GET /api/config)
check "GET /api/config" "200" "$code"

code=$(req POST /api/config/test.key '{"value":"42"}' "$TOKEN")
check "POST /api/config/:key" "200" "$code"

code=$(req DELETE /api/config/test.key "" "$TOKEN")
check "DELETE /api/config/:key" "200" "$code"

code=$(req GET /ConfigBasic.html)
check "GET /ConfigBasic.html" "200" "$code"

code=$(req GET /ConfigAccounts_p.html)
check "GET /ConfigAccounts_p.html" "200" "$code"

code=$(req GET /ConfigNetwork_p.html)
check "GET /ConfigNetwork_p.html" "200" "$code"

echo ""
echo "================ AI / RAG ================"
code=$(req POST /api/ai/rag '{"query":"test"}' "$TOKEN")
check "POST /api/ai/rag" "200" "$code"

code=$(req POST /api/ai/prompt '{"prompt":"hello"}' "$TOKEN")
check "POST /api/ai/prompt" "200" "$code"

code=$(req POST /api/ai/answer '{"query":"what is example?"}' "$TOKEN")
check "POST /api/ai/answer" "200" "$code"

code=$(req GET /api/ai/tools)
check "GET /api/ai/tools" "200" "$code"

code=$(req GET /AILab.html)
check "GET /AILab.html" "200" "$code"

code=$(req GET /RAGConfig_p.html)
check "GET /RAGConfig_p.html" "200" "$code"

code=$(req GET /LLMSelection_p.html)
check "GET /LLMSelection_p.html" "200" "$code"

echo ""
echo "================ MCP ================"
code=$(req POST /mcp '{"jsonrpc":"2.0","method":"tools/list","id":1}')
check "POST /mcp tools/list" "200" "$code"

code=$(req POST /mcp '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search","arguments":{"query":"example"}},"id":1}')
check "POST /mcp tools/call search" "200" "$code"

code=$(req GET /mcp/tools)
check "GET /mcp/tools" "200" "$code"

echo ""
echo "================ PERFORMANCE ================"
code=$(req GET /Performance_p.html)
check "GET /Performance_p.html" "200" "$code"

code=$(req GET /PerformanceMemory_p.html)
check "GET /PerformanceMemory_p.html" "200" "$code"

code=$(req GET /PerformanceQueues_p.html)
check "GET /PerformanceQueues_p.html" "200" "$code"

code=$(req GET /PerformanceSearch_p.html)
check "GET /PerformanceSearch_p.html" "200" "$code"

echo ""
echo "================ INDEX PAGES ================"
code=$(req GET /IndexBrowser_p.html)
check "GET /IndexBrowser_p.html" "200" "$code"

code=$(req GET /IndexBrowser_p.xml)
check "GET /IndexBrowser_p.xml" "200" "$code"

code=$(req GET /IndexControlURLs_p.html)
check "GET /IndexControlURLs_p.html" "200" "$code"

code=$(req GET /IndexControlURLs_p.xml)
check "GET /IndexControlURLs_p.xml" "200" "$code"

code=$(req GET /IndexControlRWIs_p.html)
check "GET /IndexControlRWIs_p.html" "200" "$code"

code=$(req GET /IndexReIndexMonitor_p.html)
check "GET /IndexReIndexMonitor_p.html" "200" "$code"

code=$(req GET /IndexReIndexMonitor_p.json)
check "GET /IndexReIndexMonitor_p.json" "200" "$code"

code=$(req GET /IndexSchema_p.html)
check "GET /IndexSchema_p.html" "200" "$code"

echo ""
echo "================ PROXY ================"
code=$(req GET "/proxy/https://example.com/")
check "GET /proxy/<url>" "200" "$code"

echo ""
echo "================ STATIC / HTROOT ASSETS ================"
code=$(req GET /robots.txt)
check "GET /robots.txt" "200" "$code"

code=$(req GET /autoconfig.pac)
check "GET /autoconfig.pac" "200" "$code"

code=$(req GET /ViewProfile.rdf)
check "GET /ViewProfile.rdf" "200" "$code"

code=$(req GET /ViewProfile.vcf)
check "GET /ViewProfile.vcf" "200" "$code"

echo ""
echo "================ TERMINAL / MONITORING ================"
code=$(req GET /terminal_p.html)
check "GET /terminal_p.html" "200" "$code"

code=$(req GET /rssTerminal.html)
check "GET /rssTerminal.html" "200" "$code"

code=$(req GET /ProxyIndexingMonitor_p.html)
check "GET /ProxyIndexingMonitor_p.html" "200" "$code"

code=$(req GET /ServerScannerList.html)
check "GET /ServerScannerList.html" "200" "$code"

echo ""
echo "================ FEEDS / XML / RDF ================"
code=$(req GET /Bookmarks.rss)
check "GET /Bookmarks.rss" "200" "$code"

code=$(req GET /Messages_p.xml)
check "GET /Messages_p.xml" "200" "$code"

code=$(req GET /Vocabulary_p.xml)
check "GET /Vocabulary_p.xml" "200" "$code"

code=$(req GET /QuickCrawlLink_p.xml)
check "GET /QuickCrawlLink_p.xml" "200" "$code"

code=$(req GET "/suggest.xml?query=test")
check "GET /suggest.xml" "200" "$code"

echo ""
echo "================ INTEGRATION / LOAD HELPERS ================"
code=$(req GET /Load_RSS_p.html)
check "GET /Load_RSS_p.html" "200" "$code"

code=$(req GET /Load_MediawikiWiki.html)
check "GET /Load_MediawikiWiki.html" "200" "$code"

code=$(req GET /Load_PHPBB3.html)
check "GET /Load_PHPBB3.html" "200" "$code"

code=$(req GET /ContentIntegrationPHPBB3_p.html)
check "GET /ContentIntegrationPHPBB3_p.html" "200" "$code"

code=$(req GET /mediawiki_p.html)
check "GET /mediawiki_p.html" "200" "$code"

echo ""
echo "================ SETTINGS PANELS ================"
for page in ServerAccess referrer crawler seed messageForwarding ProxyAccess UrlProxyAccess proxy debug httpClient; do
    code=$(req GET "/Settings_p.html?page=$page")
    check "GET /Settings_p.html?page=$page" "200" "$code"
done

code=$(req GET /SettingsAck_p.html)
check "GET /SettingsAck_p.html" "200" "$code"

echo ""
echo "================ TOOLS / UTILITIES ================"
code=$(req GET /RegexTest.html)
check "GET /RegexTest.html" "200" "$code"

code=$(req GET "/RegexTest.html?text=hello&regex=he")
check "GET /RegexTest.html (with input)" "200" "$code"

code=$(req GET /CrawlCheck_p.html)
check "GET /CrawlCheck_p.html" "200" "$code"

code=$(req GET /SearchAccessRate_p.html)
check "GET /SearchAccessRate_p.html" "200" "$code"

code=$(req GET /Table_RobotsTxt_p.html)
check "GET /Table_RobotsTxt_p.html" "200" "$code"

code=$(req GET /CacheResource_p.html)
check "GET /CacheResource_p.html" "200" "$code"

code=$(req GET /rct_p.html)
check "GET /rct_p.html" "200" "$code"

echo ""
echo "================ MISC PAGES ================"
for path in /Steering.html /Supporter.html /compare_yacy.html /jslicense.html /WikiCodeHelp.html /YaCySearchPluginFF.html /sharedBlacklist_p.html; do
    code=$(req GET "$path")
    check "GET $path" "200" "$code"
done

echo ""
echo "================ MISC ================"
code=$(req GET /api/health)
check "GET /api/health" "200" "$code"

code=$(req GET /api/version)
check "GET /api/version" "200" "$code"

code=$(req GET /opensearchdescription.xml)
check "GET /opensearchdescription.xml" "200" "$code"

echo ""
echo "================ LLM ADMIN PROXY (Ollama-compatible) ================"
# Public mode: returns the local YaCy model list
code=$(req GET /api/tags)
check "GET /api/tags (public, local model list)" "200" "$code"

code=$(req GET /api/tags "" "$TOKEN")
check "GET /api/tags (admin, local list)" "200" "$code"

code=$(req GET /api/tags)
# Response must contain a models array
models_ok=$(node -e "let d=require('fs').readFileSync('/tmp/resp.body','utf8');try{let j=JSON.parse(d);console.log(j.models && Array.isArray(j.models) ? '1' : '0')}catch{console.log('0')}")
check "GET /api/tags body has models array" "1" "$models_ok"

# Admin passthrough with bad hoststub should fail with 502 (upstream not reachable)
code=$(req GET "/api/tags?hoststub=http://localhost:9" "" "$TOKEN")
check "GET /api/tags (admin, bad hoststub -> 502)" "502" "$code"

# POST /api/pull (no hoststub) should return 200 with local model list
code=$(req POST /api/pull '{"model":"llama3"}')
check "POST /api/pull (public)" "200" "$code"

# POST /api/show (no hoststub) should return 200
code=$(req POST /api/show '{"name":"search"}')
check "POST /api/show (public)" "200" "$code"

# DELETE /api/delete (no hoststub) should return 200
code=$(req DELETE /api/delete)
check "DELETE /api/delete (public)" "200" "$code"

echo ""
echo "================ PICTURES / IMAGES (SVG) ================"
# Image endpoints were originally PNG via Java RasterPlotter. We serve
# SVG fallbacks so that pages embedding them still render correctly.
for path in \
    "/NetworkPicture.png?width=1280&height=720&bgcolor=FFFFFF" \
    "/NetworkPicture.png?width=640&height=480" \
    "/PerformanceGraph.png?width=825&height=300" \
    "/PerformanceGraph.png?width=825&height=300&nomem=" \
    "/PerformanceGraph.png?width=825&height=300&nopeers=" \
    "/NetworkHistory.png?columns=cC&scale=1&maxtime=48&width=809" \
    "/NetworkHistory.png?columns=aD&scale=24&maxtime=168" \
    "/NetworkHistory.png?columns=aM&scale=720&maxtime=8760" \
    "/SearchEventPicture.png" \
    "/osm.png?lon=10.5&lat=53.5&zoom=14" \
    "/AccessPicture_p.png?width=1280&height=720" \
    "/PeerLoadPicture.png?width=800&height=600" \
    "/WebStructurePicture_p.png?host=auto&depth=2&width=825&height=300&nodes=100" \
    "/Banner.png?textcolor=000000&bgcolor=e7effc&bordercolor=5090d0" \
    "/cytag.png" \
    "/imagetest.png" \
    "/ViewImage.png" \
    "/ViewFavicon.png" \
    "/ViewFavicon.png?url=https%3A%2F%2Fexample.com%2F"; do
    code=$(req GET "$path")
    check "GET $path" "200" "$code"
done

# ConfigPortal.html is the deprecated legacy alias — must redirect to ConfigPortal_p.html
code=$(req GET /ConfigPortal.html)
check "GET /ConfigPortal.html (legacy redirect)" "301" "$code"

# Verify a couple of SVGs actually contain <svg> root
code=$(req GET "/NetworkPicture.png?width=640&height=480")
check "NetworkPicture returns SVG body" "1" "$([ -s /tmp/resp.body ] && grep -q '<svg' /tmp/resp.body && echo 1 || echo 0)"
code=$(req GET "/PerformanceGraph.png?width=825&height=300")
check "PerformanceGraph returns SVG body" "1" "$([ -s /tmp/resp.body ] && grep -q '<svg' /tmp/resp.body && echo 1 || echo 0)"
code=$(req GET "/Banner.png")
check "Banner returns SVG body" "1" "$([ -s /tmp/resp.body ] && grep -q '<svg' /tmp/resp.body && echo 1 || echo 0)"

code=$(req GET /Crawler_p.html)
check "GET /Crawler_p.html" "200" "$code"

code=$(req GET /Crawler_p.json)
check "GET /Crawler_p.json" "200" "$code"

echo ""
echo "================================================================"
echo "RESULTS: PASS=$PASS  FAIL=$FAIL  SKIP=$SKIP"
if [[ $FAIL -gt 0 ]]; then
    echo ""
    echo "FAILURES:"
    for e in "${ERRORS[@]}"; do
        echo "  - $e"
    done
fi
exit $FAIL