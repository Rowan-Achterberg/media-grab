// 仅用于在普通浏览器里预览界面（没有 Electron 时）。打包后的软件不会走到这里。
export function mockApi() {
  const ls = { item: [], remove: [], state: [], dl: [], theme: [] };
  const on = (k) => (fn) => { ls[k].push(fn); return () => {}; };
  const emit = (k, v) => ls[k].forEach((fn) => fn(v));
  const MB = 1024 * 1024;
  const sample = [
    { id: 'm1', url: 'https://example.com/a.m3u8', kind: 'hls', mediaType: 'video', ext: '.ts', name: '2026 新品发布会 完整回放 1080p', size: 1840 * MB, sizeEstimated: true, quality: '1080p', duration: 5460 },
    { id: 'm2', url: 'https://example.com/b.mp4', kind: 'file', mediaType: 'video', ext: '.mp4', name: '2026 新品发布会 完整回放 02', size: 486 * MB, quality: '', duration: 0 },
    { id: 'm3', url: 'https://example.com/c.mp4', kind: 'file', mediaType: 'video', ext: '.mp4', name: '2026 新品发布会 完整回放 03', size: 62 * MB },
    { id: 'm4', url: 'https://example.com/d.mp3', kind: 'file', mediaType: 'audio', ext: '.mp3', name: '2026 新品发布会 完整回放', size: 8.4 * MB },
    { id: 'm5', url: 'https://example.com/e.m4a', kind: 'file', mediaType: 'audio', ext: '.m4a', name: '2026 新品发布会 完整回放 02', size: 0 },
    { id: 'm6', url: 'https://example.com/f.m3u8', kind: 'hls', mediaType: 'video', ext: '.ts', name: '2026 新品发布会 完整回放 720p 04', size: 0, note: '不支持的加密方式 SAMPLE-AES（受版权保护的内容无法下载）', disabled: true },
  ];
  const tasks = [
    { id: 'm1', kind: 'hls', status: 'downloading', progress: 0.37, received: 680 * MB, total: 1840 * MB, speed: 11.6 * MB, usedSegments: 1365 },
    { id: 'm2', kind: 'file', status: 'downloading', progress: 0.72, received: 350 * MB, total: 486 * MB, speed: 9.2 * MB, usedSegments: 8 },
    { id: 'm3', kind: 'file', status: 'done', progress: 1, received: 62 * MB, total: 62 * MB, speed: 0, dest: 'D:\\Videos\\x.mp4' },
    { id: 'm4', kind: 'file', status: 'error', progress: 0, error: '服务器拒绝访问（HTTP 403）：可能需要登录，或链接已过期，请重新分析页面' },
  ];
  const q = new URLSearchParams(location.search);
  return {
    getSettings: async () => ({ dir: 'D:\\Videos\\发布会', threads: 8, segments: 'auto', dark: q.has('dark') }),
    setSettings: async () => ({}),
    pickDir: async () => null,
    sniff: async () => {
      emit('state', { running: true, title: '', message: '正在打开页面…' });
      setTimeout(() => {
        sample.forEach((s) => emit('item', { referer: '', note: '', disabled: false, duration: 0, quality: '', ...s }));
        emit('state', { running: false, title: '2026 新品发布会 完整回放', message: '' });
        if (q.has('dl')) emit('dl', tasks);
      }, 300);
      return { ok: true };
    },
    stopSniff: async () => {}, download: async () => ({ ok: true }), cancel: async () => {}, cancelAll: async () => {},
    openDir: async () => {}, showItem: async () => {},
    onItem: on('item'), onRemove: on('remove'), onState: on('state'), onDownloads: on('dl'), onTheme: on('theme'),
  };
}
