// 仅用于在普通浏览器里预览界面（没有 Electron 时）。打包后的软件不会走到这里。
export function mockApi() {
  const ls = { item: [], remove: [], state: [], dl: [], theme: [] };
  const on = (k) => (fn) => { ls[k].push(fn); return () => {}; };
  const emit = (k, v) => ls[k].forEach((fn) => fn(v));
  const MB = 1024 * 1024;
  const P = (...names) => names.map((n, i) => ({ seq: Number(n.split('|')[0]), name: n.split('|')[1] }));
  const base = { referer: '', note: '', disabled: false, duration: 0, quality: '', recommended: true };
  const sample = [
    { id: 'm1', kind: 'file', mediaType: 'video', ext: '.mp4', name: '第一讲 运动学基础', size: 486 * MB, path: P('2|第一讲 运动学基础'), subPath: [] },
    { id: 'm2', kind: 'file', mediaType: 'video', ext: '.mp4', name: '第二讲 动力学', size: 512 * MB, path: P('3|第二讲 动力学'), subPath: [] },
    { id: 'm3', kind: 'hls', mediaType: 'video', ext: '.ts', name: '第三讲 控制 1080p', size: 1840 * MB, sizeEstimated: true, quality: '1080p', duration: 5460, path: P('4|第三讲 控制'), subPath: [] },
    { id: 'm4', kind: 'file', mediaType: 'video', ext: '.mp4', name: '第三讲 控制 02', size: 620 * MB, recommended: false, path: P('4|第三讲 控制'), subPath: [] },
    { id: 'm5', kind: 'file', mediaType: 'video', ext: '.mp4', name: '实验一 步态', size: 262 * MB, path: P('5|第四章 实验', '6|实验一 步态'), subPath: ['第四章 实验'] },
    { id: 'm6', kind: 'file', mediaType: 'audio', ext: '.mp3', name: '实验二 平衡', size: 8.4 * MB, path: P('5|第四章 实验', '7|实验二 平衡'), subPath: ['第四章 实验'] },
    { id: 'm7', kind: 'hls', mediaType: 'video', ext: '.ts', name: '实验三 抗扰', size: 0, recommended: false, note: '不支持的加密方式 SAMPLE-AES（受版权保护的内容无法下载）', disabled: true, path: P('5|第四章 实验', '8|实验三 抗扰'), subPath: ['第四章 实验'] },
  ].map((s, i) => ({ ...base, ...s, order: i + 1, key: `k${i}`, url: `https://example.com/${i}` }));
  const tasks = [
    { id: 'm3', kind: 'hls', status: 'downloading', progress: 0.37, received: 680 * MB, total: 1840 * MB, speed: 11.6 * MB, usedSegments: 1365 },
    { id: 'm5', kind: 'file', status: 'downloading', progress: 0.72, received: 190 * MB, total: 262 * MB, speed: 9.2 * MB, usedSegments: 8 },
  ];
  const q = new URLSearchParams(location.search);
  return {
    getSettings: async () => ({ dir: 'D:\\Videos', threads: 8, segments: 'auto', depth: 2, maxPages: 500, dark: q.has('dark') }),
    setSettings: async () => ({}),
    pickDir: async () => null,
    findExisting: async () => ({ m1: 'D:\\Videos\\机器人公开课\\第一讲 运动学基础.mp4', m2: 'D:\\Videos\\机器人公开课\\第二讲 动力学.mp4' }),
    sniff: async () => {
      emit('state', { running: true, title: '', message: '正在打开页面…' });
      setTimeout(() => {
        sample.forEach((s) => emit('item', s));
        emit('state', { running: false, title: '机器人公开课', folder: '机器人公开课', message: '' });
        if (q.has('dl')) emit('dl', tasks);
      }, 300);
      return { ok: true };
    },
    stopSniff: async () => {}, download: async () => ({ ok: true }), cancel: async () => {}, cancelAll: async () => {},
    openDir: async () => {}, showItem: async () => {}, newWindow: async () => {}, onSettings: on('theme'),
    onItem: on('item'), onRemove: on('remove'), onState: on('state'), onDownloads: on('dl'), onTheme: on('theme'),
  };
}
