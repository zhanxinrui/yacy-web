// src/ai/llmTools.js
// LLM-based RAG (retrieval augmented generation) helpers.
// Mirrors net.yacy.ai.LLM / RAGAugmentor
//
// The server is LLM-agnostic: it reads baseUrl / apiKey / model from the
// server-side switchboard config (see llm.* keys) and forwards requests to
// any OpenAI-compatible /v1/chat/completions endpoint. That covers the
// YaCy "LLMAdminProxyServlet" use cases for Ollama (which speaks the
// OpenAI-compatible API), OpenAI, DeepSeek, Together, vLLM, LM Studio, etc.
import { getServerSwitch } from '../core/serverSwitch.js';
import { getSearchEngine } from '../search/SearchEngine.js';

/**
 * Read the active LLM config. Returns { baseUrl, apiKey, model, timeoutMs }
 * with safe fallbacks (Ollama's default local URL + a small chat model).
 */
export function getLLMConfig() {
    const sb = getServerSwitch();
    return {
        baseUrl: (sb.getConfig('llm.baseUrl', 'http://127.0.0.1:11434') || '').replace(/\/+$/, ''),
        apiKey: sb.getConfig('llm.apiKey', '') || '',
        model: sb.getConfig('llm.model', 'llama3.2') || 'llama3.2',
        timeoutMs: parseInt(sb.getConfig('llm.timeoutMs', '60000') || '60000', 10),
        enabled: sb.getConfig('llm.enabled', 'true') !== 'false'
    };
}

/**
 * Build a RAG context from a query: search the index and return top-k snippets
 * formatted for LLM consumption.
 *
 * Returns both an array form (for the React UI to iterate over) and a string
 * form (concatenated for inclusion in the prompt). Older callers that only
 * read `.context` as a string still work; the new `.documents` field is the
 * preferred structured form.
 */
export function buildRAGContext(query, options = {}) {
    const { limit = 5, maxSnippetChars = 400 } = options;
    const search = getSearchEngine();
    const event = search.search(query, { limit, offset: 0 });
    const items = event.results.items || [];
    const documents = items.map((item, i) => ({
        index: i + 1,
        title: item.title || item.url || '',
        url: item.url || '',
        host: item.host || '',
        snippet: (item.snippet || item.description || '').slice(0, maxSnippetChars),
        score: item.score,
        language: item.language || null,
        source: item.source || 'local',
        peer: item.peer || null
    }));
    const context = documents
        .map(d => `[${d.index}] ${d.title}\nURL: ${d.url}\nSnippet: ${d.snippet}`)
        .join('\n\n');
    return {
        query,
        totalResults: event.results.totalCount,
        context,
        documents,
        sources: documents.map(d => ({
            title: d.title,
            url: d.url,
            host: d.host,
            score: d.score
        }))
    };
}

/**
 * Format a prompt that includes retrieved context.
 */
export function buildPrompt(query, options = {}) {
    const { systemPrompt = 'You are a helpful assistant that uses the provided search results to answer questions accurately. Cite sources by their [index] in the snippet list and do not invent URLs.', limit = 5 } = options;
    const ctx = buildRAGContext(query, { limit });
    const prompt = `Search results for: ${query}\n\n${ctx.context}\n\nBased on the above sources, please answer: ${query}`;
    return {
        system: systemPrompt,
        user: prompt,
        prompt, // alias for clarity
        context: ctx.context,
        documents: ctx.documents,
        sources: ctx.sources,
        totalResults: ctx.totalResults
    };
}

/**
 * Talk to an OpenAI-compatible /v1/chat/completions endpoint. Returns the
 * raw text content on success or throws on transport / non-2xx errors.
 */
async function callChatCompletions({ baseUrl, apiKey, model, messages, timeoutMs }) {
    const url = `${baseUrl}/v1/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const r = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model,
                messages,
                temperature: 0.3,
                stream: false
            }),
            signal: controller.signal
        });
        if (!r.ok) {
            const body = await r.text().catch(() => '');
            throw new Error(`LLM ${r.status}: ${body.slice(0, 300)}`);
        }
        const data = await r.json();
        const text = data?.choices?.[0]?.message?.content;
        if (!text) throw new Error('LLM returned empty content');
        return text;
    } finally {
        clearTimeout(t);
    }
}

/**
 * Probe /v1/models so the UI can populate the model dropdown after the user
 * types a base URL. We deliberately use /v1/models (not Ollama's
 * /api/tags) so the same code works for Ollama-OpenAI-compat, OpenAI,
 * Together, vLLM, etc.
 */
export async function listLLMModels({ baseUrl, apiKey, timeoutMs = 8000 } = {}) {
    const cfg = { baseUrl, apiKey, timeoutMs, model: 'unused' };
    if (!cfg.baseUrl) throw new Error('baseUrl required');
    const url = `${cfg.baseUrl}/v1/models`;
    const headers = {};
    if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const r = await fetch(url, { method: 'GET', headers, signal: controller.signal });
        if (!r.ok) {
            const body = await r.text().catch(() => '');
            throw new Error(`HTTP ${r.status}: ${body.slice(0, 200)}`);
        }
        const data = await r.json();
        // Ollama's OpenAI-compat shim returns `data: null` when no models
        // are loaded; standard providers return `data: []`. Normalise.
        const list = Array.isArray(data.data) ? data.data : [];
        const ids = list.map(m => m.id || m.name).filter(Boolean);
        return ids;
    } finally {
        clearTimeout(t);
    }
}

/**
 * Real RAG answer. Reads LLM config from the switchboard and forwards to
 * the OpenAI-compatible /v1/chat/completions endpoint. Falls back to a
 * local stub only if `llm.enabled = false` or the call fails (the failure
 * is included in the response so the caller can decide what to show).
 */
export async function answerWithRAG(query, llmCall = null, options = {}) {
    const prompt = buildPrompt(query, options);
    const cfg = getLLMConfig();
    let answer = null;
    let error = null;
    let usedProvider = 'stub';

    if (typeof llmCall === 'function') {
        try {
            answer = await llmCall({ system: prompt.system, user: prompt.user });
            usedProvider = 'caller';
        } catch (e) {
            error = e.message;
        }
    }

    if (!answer && cfg.enabled && cfg.baseUrl) {
        try {
            answer = await callChatCompletions({
                baseUrl: cfg.baseUrl,
                apiKey: cfg.apiKey,
                model: cfg.model,
                timeoutMs: cfg.timeoutMs,
                messages: [
                    { role: 'system', content: prompt.system },
                    { role: 'user', content: prompt.user }
                ]
            });
            usedProvider = cfg.baseUrl.includes('127.0.0.1') || cfg.baseUrl.includes('localhost') ? 'local' : 'remote';
        } catch (e) {
            error = e.message;
        }
    }

    if (!answer) {
        // Local stub fallback so the page never looks broken even when
        // the user hasn't configured an LLM yet.
        if (prompt.sources.length === 0) {
            answer = `I couldn't find any relevant information about "${query}" in the local index.`;
        } else {
            const top = prompt.sources[0];
            answer = `Based on the local index, the most relevant result is "${top.title}" from ${top.url}. ` +
                `There are ${prompt.totalResults} matching documents.`;
        }
        if (error) answer += `\n\n(LLM unavailable: ${error})`;
    }

    return {
        answer,
        sources: prompt.sources,
        prompt: prompt.user,
        provider: usedProvider,
        model: usedProvider === 'stub' ? null : cfg.model,
        error: error || null
    };
}