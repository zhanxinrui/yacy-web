// src/components/ErrorBoundary.jsx
// Top-level React error boundary so an uncaught render error in any
// page component shows the actual stack trace instead of taking the
// whole Electron BrowserWindow down to a blank white page.
//
// Without this guard, the SPA went fully white the moment any page
// (e.g. CrawlPage with its big advanced-lan-crawler panel) threw a
// runtime exception during mount — leaving the user with no UI to
// even click "back to home". Showing the error gives them at least
// a button to recover.
import React from 'react';

export default class ErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { error: null, info: null };
    }

    static getDerivedStateFromError(error) {
        // Update state so the next render shows the fallback UI.
        return { error };
    }

    componentDidCatch(error, info) {
        // Log to the browser console too so Electron's devtools view
        // picks it up. The state already holds `error`; we stash the
        // React component stack separately so the user can copy it.
        // eslint-disable-next-line no-console
        console.error('[ErrorBoundary] uncaught render error:', error, info);
        this.setState({ info });
    }

    handleReload = () => {
        // SPA-side reset: clear the URL bar back to "/" via the
        // history API, then soft-reload by mutating window.location.
        // This avoids a hard reload loop if the crash is route-specific.
        try { window.history.replaceState({}, '', '/'); } catch (_) { /* ignore */ }
        window.location.reload();
    };

    render() {
        if (!this.state.error) return this.props.children;
        const { error, info } = this.state;
        const stack = (error && error.stack) || '';
        const componentStack = (info && info.componentStack) || '';
        return (
            <div
                role="alert"
                style={{
                    minHeight: '100vh',
                    padding: 32,
                    background: '#fafafa',
                    color: '#222',
                    fontFamily: 'Menlo, Consolas, "Courier New", monospace',
                    overflow: 'auto'
                }}
            >
                <div style={{ maxWidth: 960, margin: '0 auto' }}>
                    <h1 style={{ color: '#c0392b', marginTop: 0 }}>
                        界面渲染失败 / UI render failed
                    </h1>
                    <p style={{ fontSize: 14, color: '#555' }}>
                        某个页面组件在挂载或更新时抛了异常，已经被 ErrorBoundary 拦截。
                        点击下方按钮回到首页，或者把下面的堆栈信息贴给我们排查。
                    </p>
                    <p style={{ fontSize: 13, color: '#555' }}>
                        A page component threw an uncaught exception while mounting or
                        updating. Click below to recover, or copy the stack and file a
                        bug report.
                    </p>
                    <div style={{ margin: '20px 0' }}>
                        <button
                            type="button"
                            onClick={this.handleReload}
                            style={{
                                padding: '8px 16px',
                                marginRight: 12,
                                background: '#5090d0',
                                color: '#fff',
                                border: 'none',
                                borderRadius: 4,
                                cursor: 'pointer',
                                fontSize: 14
                            }}
                        >
                            回到首页 / Reload home
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                const text =
                                    `${error && error.name ? error.name + ': ' : ''}${error && error.message ? error.message : String(error)}\n\n` +
                                    `Stack:\n${stack}\n\n` +
                                    `Component stack:\n${componentStack}`;
                                if (navigator.clipboard && navigator.clipboard.writeText) {
                                    navigator.clipboard.writeText(text).then(
                                        () => alert('已复制堆栈到剪贴板 / Stack copied'),
                                        () => alert(text)
                                    );
                                } else {
                                    alert(text);
                                }
                            }}
                            style={{
                                padding: '8px 16px',
                                background: '#fff',
                                color: '#5090d0',
                                border: '1px solid #5090d0',
                                borderRadius: 4,
                                cursor: 'pointer',
                                fontSize: 14
                            }}
                        >
                            复制堆栈 / Copy stack
                        </button>
                    </div>
                    <details open style={{ marginBottom: 16 }}>
                        <summary style={{ cursor: 'pointer', fontWeight: 'bold' }}>
                            Error: {error && error.message ? error.message : String(error)}
                        </summary>
                        <pre style={{
                            background: '#fff',
                            padding: 12,
                            border: '1px solid #ddd',
                            borderRadius: 4,
                            fontSize: 12,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            marginTop: 8
                        }}>{stack}</pre>
                    </details>
                    <details>
                        <summary style={{ cursor: 'pointer', fontWeight: 'bold' }}>
                            Component stack
                        </summary>
                        <pre style={{
                            background: '#fff',
                            padding: 12,
                            border: '1px solid #ddd',
                            borderRadius: 4,
                            fontSize: 12,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            marginTop: 8
                        }}>{componentStack}</pre>
                    </details>
                </div>
            </div>
        );
    }
}
