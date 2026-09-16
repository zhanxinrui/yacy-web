// electron/preload.js
// Tiny IPC bridge. Exposes only the surface the renderer needs:
//   - getBackendUrl()   where the in-process backend is listening
//   - getVersion()      app version from package.json
//   - openExternal(url) hand a URL off to the OS browser
//   - onQuitRequest(cb) main-process-driven "exit the app" signal
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('yacy', {
    // Synchronous info — main sets these before the renderer loads.
    getBackendUrl: () => process.env.YACY_BACKEND_URL || '',
    getVersion: () => process.env.YACY_VERSION || '2.0.0',

    // Hand a URL to the OS default browser. Used when the user clicks
    // a search result that points at an external site.
    openExternal: (url) => ipcRenderer.invoke('yacy:open-external', url),

    // Subscribe to "main wants you to quit" (e.g. install-on-quit prompt
    // dismiss). The renderer just shows a toast and exits.
    onQuitRequest: (cb) => {
        const listener = (_e, payload) => cb(payload);
        ipcRenderer.on('yacy:quit-request', listener);
        return () => ipcRenderer.removeListener('yacy:quit-request', listener);
    }
});