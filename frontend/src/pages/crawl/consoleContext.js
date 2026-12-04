// src/pages/crawl/consoleContext.js
// The crawl console keeps one copy of every loader, poll timer and form
// value: the hook runs at console level and the panels read it through
// context. That is what makes it possible to split a 3700-line component
// without splitting its state, which would have meant re-fetching per
// panel and losing the cross-panel refresh that the header button drives.
import { createContext, useContext } from 'react';

export const CrawlConsoleContext = createContext(null);

export function useCrawlConsoleState() {
    const ctx = useContext(CrawlConsoleContext);
    // Fail loudly: a panel rendered outside the provider would otherwise
    // throw on the first destructured name, far from the cause.
    if (!ctx) {
        throw new Error('useCrawlConsoleState() must be used inside <CrawlConsoleContext.Provider>');
    }
    return ctx;
}
