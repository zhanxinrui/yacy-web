// src/ai/llmTools.js
// LLM-based RAG (retrieval augmented generation) helpers.
// Mirrors net.yacy.ai.LLM / RAGAugmentor
import { getSearchEngine } from '../search/SearchEngine.js';

/**
 * Build a RAG context from a query: search the index and return top-k snippets
 * formatted for LLM consumption.
 */
export function buildRAGContext(query, options = {}) {
    const { limit = 5, maxSnippetChars = 400 } = options;
    const search = getSearchEngine();
    const event = search.search(query, { limit, offset: 0 });
    const context = event.results.items.map((item, i) => {
        return `[${i + 1}] ${item.title}\nURL: ${item.url}\nSnippet: ${(item.snippet || '').slice(0, maxSnippetChars)}`;
    }).join('\n\n');
    return {
        query,
        totalResults: event.results.totalCount,
        context,
        sources: event.results.items.map(item => ({
            title: item.title,
            url: item.url,
            host: item.host,
            score: item.score
        }))
    };
}

/**
 * Format a prompt that includes retrieved context.
 */
export function buildPrompt(query, options = {}) {
    const { systemPrompt = 'You are a helpful assistant that uses the provided search results to answer questions accurately.', limit = 5 } = options;
    const ctx = buildRAGContext(query, { limit });
    const prompt = `Search results for: ${query}\n\n${ctx.context}\n\nBased on the above sources, please answer: ${query}`;
    return {
        system: systemPrompt,
        user: prompt,
        prompt, // alias for clarity
        context: ctx.context,
        sources: ctx.sources,
        totalResults: ctx.totalResults
    };
}

/**
 * Direct LLM-style response (no actual LLM call, but returns structured answer).
 * This can be integrated with OpenAI / Claude / Ollama by replacing the stub.
 */
export async function answerWithRAG(query, llmCall = null, options = {}) {
    const prompt = buildPrompt(query, options);
    let answer = null;
    if (llmCall && typeof llmCall === 'function') {
        try {
            answer = await llmCall({ system: prompt.system, user: prompt.user });
        } catch (e) {
            answer = null;
        }
    }
    if (!answer) {
        // Stub answer
        if (prompt.sources.length === 0) {
            answer = `I couldn't find any relevant information about "${query}" in the local index.`;
        } else {
            const top = prompt.sources[0];
            answer = `Based on the local index, the most relevant result is "${top.title}" from ${top.url}. ` +
                `There are ${prompt.totalResults} matching documents.`;
        }
    }
    return { answer, sources: prompt.sources, prompt: prompt.user };
}
