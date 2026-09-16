import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
    // base: './' makes the production bundle use relative paths for
    // CSS/JS chunks so it can be served from either an http origin (vite
    // dev server, electron-internal express) or directly from
    // file:// when the user opens the dist/ folder standalone.
    base: './',
    plugins: [react()],
    server: {
        // Use a dedicated port that does not collide with other local dev
        // servers (e.g. InkRipple dev server may already occupy 5173).
        port: 5180,
        strictPort: false,
        proxy: {
            // The /api prefix is intentionally bypassed for SPA routes such
            // as /api-explorer so the dev server's history fallback can
            // serve the React index.html instead of forwarding to the
            // backend (which would otherwise try to serve dist/index.html
            // and fail with ENOENT).
            '/api': {
                target: 'http://localhost:8091',
                bypass: (req) => {
                    if (req.url === '/api-explorer' || req.url.startsWith('/api-explorer/')) {
                        return req.url;
                    }
                    return null;
                }
            },
            '/solr': 'http://localhost:8091',
            '/mcp': 'http://localhost:8091',
            '/htroot': 'http://localhost:8091',
            '/ws': { target: 'ws://localhost:8091', ws: true },
            '/goto_p.html': 'http://localhost:8091'
        }
    },
    build: {
        outDir: 'dist',
        sourcemap: false,
        rollupOptions: {
            output: {
                manualChunks: {
                    react: ['react', 'react-dom', 'react-router-dom'],
                    antd: ['antd'],
                    charts: ['echarts', 'echarts-for-react']
                }
            }
        }
    },
    resolve: {
        alias: { '@': path.resolve(__dirname, 'src') }
    }
});
