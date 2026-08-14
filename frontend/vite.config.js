import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
    plugins: [react()],
    server: {
        port: 5173,
        proxy: {
            '/api': 'http://localhost:8091',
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
