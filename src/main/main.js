'use strict';
// 一个程序、多个窗口：每个窗口有自己的页面分析和下载任务，互不影响；
// 所有窗口共用同一个浏览会话（登录状态共享）和同一份设置。

const { app, BrowserWindow, ipcMain, dialog, shell, session, nativeTheme, Menu, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { DownloadManager } = require('../core/downloader');
const { Sniffer, REFERER_HEADER } = require('./sniffer');
const library = require('../core/library');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.env.MG_SELFTEST) app.commandLine.appendSwitch('no-sandbox');

const ACTIVE = ['queued', 'downloading', 'merging'];
const contexts = new Map(); // 主窗口的 webContents id -> 该窗口的上下文
let ses = null;
let settings = null;

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  const def = { dir: app.getPath('downloads'), threads: 8, segments: 'auto', depth: 2, maxPages: 500 };
  try { return { ...def, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { return def; }
}

function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* 忽略 */ }
}

function overlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: dark ? '#202020' : '#f3f3f3', symbolColor: dark ? '#ffffff' : '#1b1b1b', height: 40 };
}

/** 每个窗口一套独立的分析器和下载器 */
function createContext(win) {
  const ctx = { win, sniffer: new Sniffer(ses), manager: null, taskMeta: new Map() };
  const send = (channel, payload) => { if (ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send(channel, payload); };
  ctx.send = send;

  ctx.sniffer.on('item', (item) => send('sniff:item', item));
  ctx.sniffer.on('remove', (id) => send('sniff:remove', id));
  ctx.sniffer.on('state', (state) => {
    send('sniff:state', state);
    // 任务栏上用页面标题区分各个窗口
    if (ctx.win && !ctx.win.isDestroyed()) ctx.win.setTitle(state.folder ? `${state.folder} - MediaGrab` : 'MediaGrab');
  });

  ctx.manager = new DownloadManager({
    threads: settings.threads,
    // 用浏览会话下载，自动带上登录 Cookie 和系统代理
    fetchImpl: (url, init = {}) => {
      const headers = {};
      for (const [k, v] of Object.entries(init.headers || {})) {
        const key = k.toLowerCase();
        if (key === 'referer') headers[REFERER_HEADER] = v;
        else if (key !== 'user-agent' && key !== 'cookie') headers[k] = v;
      }
      return ses.fetch(url, { ...init, headers });
    },
  });
  ctx.manager.on('update', (list) => {
    for (const t of list) {
      const meta = ctx.taskMeta.get(t.id);
      if (meta && t.status === 'done') { library.recordDownload(meta.rootDir, meta.key, t.dest); ctx.taskMeta.delete(t.id); }
    }
    send('dl:update', list);
    if (ctx.win && !ctx.win.isDestroyed()) {
      const active = list.filter((t) => ACTIVE.includes(t.status));
      const p = active.length ? active.reduce((s, t) => s + t.progress, 0) / active.length : -1;
      ctx.win.setProgressBar(p); // 任务栏图标上的进度
    }
  });
  return ctx;
}

/** 按“保存位置/页面标题/中间各级页面”建文件夹并开始下载 */
function startTask(ctx, it, folder) {
  ctx.manager.cancel(it.id);
  ctx.manager.tasks.delete(it.id);
  ctx.taskMeta.set(it.id, { rootDir: library.rootDirFor(settings.dir, folder), key: it.key });
  ctx.manager.add({
    id: it.id, kind: it.kind, url: it.url, referer: it.referer,
    dir: library.dirFor(settings.dir, folder, it.subPath), name: it.name, ext: it.ext, segments: settings.segments,
  });
}

function activeCount(ctx) {
  return ctx.manager.snapshot().filter((t) => ACTIVE.includes(t.status)).length;
}

function createWindow() {
  // 新窗口相对当前窗口错开一点，避免完全重叠
  const from = BrowserWindow.getFocusedWindow() || [...contexts.values()].map((c) => c.win).filter(Boolean).pop();
  const pos = {};
  if (from && !from.isDestroyed()) {
    const b = from.getBounds();
    const area = screen.getDisplayMatching(b).workArea;
    pos.x = b.x + 32 + 1200 > area.x + area.width ? area.x + 20 : b.x + 32;
    pos.y = b.y + 32 + 780 > area.y + area.height ? area.y + 20 : b.y + 32;
  }
  const win = new BrowserWindow({
    width: 1200, height: 780, minWidth: 940, minHeight: 600, ...pos,
    title: 'MediaGrab',
    titleBarStyle: 'hidden',
    titleBarOverlay: overlay(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#202020' : '#f3f3f3',
    // 直接显示窗口。早先等 ready-to-show 事件再显示，在部分 Windows 电脑上该事件不触发，
    // 结果程序在后台运行却没有界面。
    show: true,
    center: !from,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  const ctx = createContext(win);
  const wcId = win.webContents.id;
  contexts.set(wcId, ctx);

  win.loadFile(path.join(__dirname, '../../dist/index.html'));
  win.webContents.on('did-finish-load', () => { if (!win.isDestroyed() && !win.isVisible()) win.show(); });
  win.webContents.on('did-fail-load', (e, code, desc) => {
    dialog.showErrorBox('MediaGrab 无法启动', `界面加载失败：${desc} (${code})`);
  });
  win.on('page-title-updated', (e) => e.preventDefault()); // 标题由主进程按页面内容设置
  win.on('close', (e) => {
    const n = activeCount(ctx);
    if (!n || process.env.MG_SMOKE) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['继续下载', '停止并关闭'], defaultId: 0, cancelId: 0,
      title: 'MediaGrab', message: `这个窗口还有 ${n} 项正在下载`,
      detail: '关闭窗口会停止这些下载。其他窗口不受影响。',
    });
    if (choice === 0) e.preventDefault();
  });
  win.on('closed', () => {
    ctx.win = null;
    ctx.sniffer.stop();
    ctx.manager.cancelAll();
    contexts.delete(wcId);
  });
  return ctx;
}

function ctxOf(e) { return contexts.get(e.sender.id); }

function setupIpc() {
  ipcMain.handle('settings:get', () => ({ ...settings, dark: nativeTheme.shouldUseDarkColors, cpus: os.cpus().length }));
  ipcMain.handle('settings:set', (e, patch) => {
    settings = { ...settings, ...patch };
    saveSettings();
    // 设置是所有窗口共用的：同步到每个窗口的下载器和界面
    for (const c of contexts.values()) {
      if (patch.threads) c.manager.setThreads(settings.threads);
      if (c.win && !c.win.isDestroyed() && c.win.webContents.id !== e.sender.id) c.send('settings', settings);
    }
    return settings;
  });
  ipcMain.handle('dialog:pickDir', async (e) => {
    const ctx = ctxOf(e);
    const r = await dialog.showOpenDialog(ctx && ctx.win, { title: '选择保存位置', defaultPath: settings.dir, properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    settings.dir = r.filePaths[0];
    saveSettings();
    for (const c of contexts.values()) if (c !== ctx) c.send('settings', settings);
    return settings.dir;
  });
  ipcMain.handle('window:new', () => { createWindow(); });
  ipcMain.handle('sniff:start', (e, url, visible) => {
    const ctx = ctxOf(e);
    if (!ctx) return { error: '窗口已关闭' };
    let u = String(url || '').trim();
    if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
    try { new URL(u); } catch { return { error: '请输入有效的网页链接' }; }
    ctx.sniffer.start(u, { visible: Boolean(visible), depth: settings.depth, maxPages: settings.maxPages });
    return { ok: true };
  });
  ipcMain.handle('sniff:stop', (e) => { const ctx = ctxOf(e); if (ctx) ctx.sniffer.stop(); });
  ipcMain.handle('dl:start', (e, items, folder) => {
    const ctx = ctxOf(e);
    if (!ctx) return { error: '窗口已关闭' };
    try { fs.mkdirSync(library.rootDirFor(settings.dir, folder), { recursive: true }); } catch { return { error: '无法创建保存位置，请更换文件夹' }; }
    for (const it of items) startTask(ctx, it, folder);
    return { ok: true };
  });
  ipcMain.handle('fs:existing', (e, folder, items) => library.findExisting(settings.dir, folder, items));
  ipcMain.handle('dl:cancel', (e, id) => { const ctx = ctxOf(e); if (ctx) ctx.manager.cancel(id); });
  ipcMain.handle('dl:cancelAll', (e) => { const ctx = ctxOf(e); if (ctx) ctx.manager.cancelAll(); });
  ipcMain.handle('shell:openDir', (e, folder) => {
    const dir = library.rootDirFor(settings.dir, folder || '');
    return shell.openPath(fs.existsSync(dir) ? dir : settings.dir);
  });
  ipcMain.handle('shell:showItem', (e, p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); else shell.openPath(settings.dir); });

  nativeTheme.on('updated', () => {
    for (const c of contexts.values()) {
      if (!c.win || c.win.isDestroyed()) continue;
      try { c.win.setTitleBarOverlay(overlay()); } catch { /* 非 Windows */ }
      c.send('theme', nativeTheme.shouldUseDarkColors);
    }
  });
}

function setup() {
  settings = loadSettings();
  ses = session.fromPartition('persist:mediagrab');
  // 去掉 UA 里的 Electron 标记，避免网站返回不同的页面
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|media-grab|MediaGrab)\/\S+/g, ''));
  setupIpc();
}

async function selfTest(url) {
  // 无界面自检：分析一个页面并下载推荐项，结果以 JSON 打印。用于自动化测试。
  settings.dir = process.env.MG_SELFTEST_DIR || app.getPath('temp');
  const ctx = createContext(null);
  const found = new Map();
  let folder = '';
  let lastMessage = '';
  ctx.sniffer.on('item', (i) => found.set(i.id, i));
  ctx.sniffer.on('remove', (id) => found.delete(id));
  await new Promise((resolve) => {
    ctx.sniffer.on('state', (st) => { folder = st.folder || folder; lastMessage = st.message; if (!st.running) resolve(); });
    ctx.sniffer.start(url, { visible: false, depth: Number(process.env.MG_SELFTEST_DEPTH || 2), maxPages: Number(process.env.MG_SELFTEST_MAXPAGES || 500) });
  });
  await new Promise((r) => setTimeout(r, 1500)); // 等播放列表信息补全
  const all = [...found.values()];
  const existing = library.findExisting(settings.dir, folder, all);
  const items = all.filter((i) => i.recommended && !i.disabled && !existing[i.id]);
  const done = new Promise((resolve) => {
    if (!items.length) { resolve([]); return; }
    ctx.manager.on('update', (list) => {
      if (list.length === items.length && list.every((t) => ['done', 'error'].includes(t.status))) resolve(list);
    });
  });
  for (const it of items) startTask(ctx, it, folder);
  const result = await done;
  await new Promise((r) => setTimeout(r, 300));
  console.log(`SELFTEST ${JSON.stringify({ folder, message: lastMessage, found: all, existing, result })}`);
  app.quit();
}

// 自动化冒烟测试：启动真实窗口，确认界面可见且已渲染，把结果写到 MG_SMOKE 指向的文件后退出
function smokeTest(file, win) {
  const finish = (result, code) => {
    try { fs.writeFileSync(file, JSON.stringify(result)); } catch { /* 忽略 */ }
    app.exit(code);
  };
  const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', visible: Boolean(win && win.isVisible()) }, 2), 30000);
  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      clearTimeout(timer);
      let rendered = false;
      try { rendered = await win.webContents.executeJavaScript('Boolean(document.querySelector(".ribbon") && document.querySelector(".statusbar"))'); } catch { /* 忽略 */ }
      // 再开一个窗口，确认多窗口可用
      const second = createWindow().win;
      await new Promise((r) => setTimeout(r, 1500));
      const windows = BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length;
      const result = {
        ok: win.isVisible() && rendered && !win.isMinimized() && second.isVisible() && windows >= 2,
        visible: win.isVisible(), rendered, minimized: win.isMinimized(), windows,
        bounds: win.getBounds(), platform: process.platform, arch: process.arch,
      };
      finish(result, result.ok ? 0 : 1);
    }, 1500);
  });
}

process.on('uncaughtException', (err) => {
  try { dialog.showErrorBox('MediaGrab 出错了', String((err && err.stack) || err)); } catch { /* 忽略 */ }
});

// 只运行一个进程；再次双击图标时，在已有进程里开一个新窗口
const single = process.env.MG_SELFTEST || process.env.MG_SMOKE ? true : app.requestSingleInstanceLock();
if (!single) app.quit();
app.on('second-instance', () => { if (app.isReady()) createWindow(); });

app.whenReady().then(() => {
  if (!single) return;
  Menu.setApplicationMenu(null);
  setup();
  if (process.env.MG_SELFTEST) { selfTest(process.env.MG_SELFTEST); return; }
  const first = createWindow();
  if (process.env.MG_SMOKE) smokeTest(process.env.MG_SMOKE, first.win);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.env.MG_SELFTEST) return;
  app.quit();
});
