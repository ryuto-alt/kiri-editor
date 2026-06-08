// ============================================================================
// preload.js — レンダラに安全な API だけを公開する (contextIsolation:true)
// ============================================================================
const { contextBridge, ipcRenderer } = require('electron');

function toFileUrl(p) {
  // 各セグメントを encodeURIComponent し、スラッシュは保持する
  return 'file://' + p.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

contextBridge.exposeInMainWorld('api', {
  openVideo:     () => ipcRenderer.invoke('open-video'),
  probe:         (file) => ipcRenderer.invoke('probe', file),
  listFonts:     () => ipcRenderer.invoke('list-fonts'),
  saveDialog:    (name) => ipcRenderer.invoke('save-dialog', name),

  exportBegin:   (jobId, opts) => ipcRenderer.invoke('export-begin', jobId, opts),
  exportFrame:   (jobId, index, buf) => ipcRenderer.invoke('export-frame', jobId, index, buf),
  exportFinish:  (jobId, plan) => ipcRenderer.invoke('export-finish', jobId, plan),
  exportCancel:  (jobId) => ipcRenderer.invoke('export-cancel', jobId),

  onExportProgress: (cb) => {
    const h = (_e, d) => cb(d);
    ipcRenderer.on('export-progress', h);
    return () => ipcRenderer.removeListener('export-progress', h);
  },

  fileUrl: toFileUrl,
});
