'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, session, nativeTheme, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { DownloadManager } = require('../core/downloader');
const { Sniffer, REFERER_HEADER } = require('./sniffer');
const library = require('../core/library');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.env.MG_SELFTEST) app.commandLine.appendSwitch('no-sandbox');

let win = null;
let sniffer = null;
let manager = null;
let settings = null;
const taskMeta = new Map(); // 任务 id -> { rootDir, key }，用于下载完成后登记

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  const def = { dir: app.getPath('downloads'), threads: 8, segments: 'auto', depth: 2, maxPages: 500 };
  try { return { ...def, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { return def; }
}

function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* 忽略 */ }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function overlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: dark ? '#202020' : '#f3f3f3', symbolColor: dark ? '#ffffff' : '#1b1b1b', height: 40 };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200, height: 780, minWidth: 940, minHeight: 600,
    title: 'MediaGrab',
    titleBarStyle: 'hidden',
    titleBarOverlay: overlay(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#202020' : '#f3f3f3',
    // 直接显示窗口。之前等 ready-to-show 事件再显示，在部分 Windows 电脑上该事件不触发，
    // 结果程序在后台运行却没有界面。
    show: true,
    center: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '../../dist/index.html'));
  win.webContents.on('did-finish-load', () => { if (win && !win.isVisible()) win.show(); });
  win.webContents.on('did-fail-load', (e, code, desc) => {
    dialog.showErrorBox('MediaGrab 无法启动', `界面加载失败：${desc} (${code})`);
  });
  win.on('closed', () => { win = null; });
  nativeTheme.on('updated', () => {
    if (!win || win.isDestroyed()) return;
    try { win.setTitleBarOverlay(overlay()); } catch { /* 非 Windows */ }
    send('theme', nativeTheme.shouldUseDarkColors);
  });
}

/** 按“保存位置/页面标题/中间各级页面”建文件夹并开始下载 */
function startTask(it, folder) {
  manager.cancel(it.id);
  manager.tasks.delete(it.id);
  taskMeta.set(it.id, { rootDir: library.rootDirFor(settings.dir, folder), key: it.key });
  manager.add({
    id: it.id, kind: it.kind, url: it.url, referer: it.referer,
    dir: library.dirFor(settings.dir, folder, it.subPath), name: it.name, ext: it.ext, segments: settings.segments,
  });
}

function setup() {
  settings = loadSettings();
  const ses = session.fromPartition('persist:mediagrab');
  // 去掉 UA 里的 Electron 标记，避免网站返回不同的页面
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|media-grab|MediaGrab)\/\S+/g, ''));

  sniffer = new Sniffer(ses);
  sniffer.on('item', (item) => send('sniff:item', item));
  sniffer.on('remove', (id) => send('sniff:remove', id));
  sniffer.on('state', (state) => send('sniff:state', state));

  manager = new DownloadManager({
    threads: settings.threads,
    // 用嗅探窗口的同一个会话下载，自动带上登录 Cookie 和系统代理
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
  manager.on('update', (list) => {
    for (const t of list) {
      const meta = taskMeta.get(t.id);
      if (meta && t.status === 'done') { library.recordDownload(meta.rootDir, meta.key, t.dest); taskMeta.delete(t.id); }
    }
    send('dl:update', list);
    if (win && !win.isDestroyed()) {
      const active = list.filter((t) => ['queued', 'downloading', 'merging'].includes(t.status));
      const p = active.length ? active.reduce((s, t) => s + t.progress, 0) / active.length : -1;
      win.setProgressBar(p); // 任务栏图标上的进度
    }
  });

  ipcMain.handle('settings:get', () => ({ ...settings, dark: nativeTheme.shouldUseDarkColors, cpus: require('os').cpus().length }));
  ipcMain.handle('settings:set', (e, patch) => {
    settings = { ...settings, ...patch };
    if (patch.threads) manager.setThreads(patch.threads);
    saveSettings();
    return settings;
  });
  ipcMain.handle('dialog:pickDir', async () => {
    const r = await dialog.showOpenDialog(win, { title: '选择保存位置', defaultPath: settings.dir, properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    settings.dir = r.filePaths[0];
    saveSettings();
    return settings.dir;
  });
  ipcMain.handle('sniff:start', (e, url, visible) => {
    let u = String(url || '').trim();
    if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
    try { new URL(u); } catch { return { error: '请输入有效的网页链接' }; }
    sniffer.start(u, { visible: Boolean(visible), depth: settings.depth, maxPages: settings.maxPages });
    return { ok: true };
  });
  ipcMain.handle('sniff:stop', () => sniffer.stop());
  ipcMain.handle('dl:start', (e, items, folder) => {
    try { fs.mkdirSync(library.rootDirFor(settings.dir, folder), { recursive: true }); } catch { return { error: '无法创建保存位置，请更换文件夹' }; }
    for (const it of items) startTask(it, folder);
    return { ok: true };
  });
  ipcMain.handle('fs:existing', (e, folder, items) => library.findExisting(settings.dir, folder, items));
  ipcMain.handle('dl:cancel', (e, id) => manager.cancel(id));
  ipcMain.handle('dl:cancelAll', () => manager.cancelAll());
  ipcMain.handle('shell:openDir', (e, folder) => {
    const dir = library.rootDirFor(settings.dir, folder || '');
    return shell.openPath(fs.existsSync(dir) ? dir : settings.dir);
  });
  ipcMain.handle('shell:showItem', (e, p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); else shell.openPath(settings.dir); });
}

async function selfTest(url) {
  // 无界面自检：分析一个页面并下载推荐项，结果以 JSON 打印。用于自动化测试。
  settings.dir = process.env.MG_SELFTEST_DIR || app.getPath('temp');
  const found = new Map();
  let folder = '';
  let lastMessage = '';
  sniffer.on('item', (i) => found.set(i.id, i));
  sniffer.on('remove', (id) => found.delete(id));
  await new Promise((resolve) => {
    sniffer.on('state', (st) => { folder = st.folder || folder; lastMessage = st.message; if (!st.running) resolve(); });
    sniffer.start(url, { visible: false, depth: Number(process.env.MG_SELFTEST_DEPTH || 2), maxPages: Number(process.env.MG_SELFTEST_MAXPAGES || 500) });
  });
  await new Promise((r) => setTimeout(r, 1500)); // 等播放列表信息补全
  const all = [...found.values()];
  const existing = library.findExisting(settings.dir, folder, all);
  const items = all.filter((i) => i.recommended && !i.disabled && !existing[i.id]);
  const done = new Promise((resolve) => {
    if (!items.length) { resolve([]); return; }
    manager.on('update', (list) => {
      if (list.length === items.length && list.every((t) => ['done', 'error'].includes(t.status))) resolve(list);
    });
  });
  for (const it of items) startTask(it, folder);
  const result = await done;
  await new Promise((r) => setTimeout(r, 300));
  console.log(`SELFTEST ${JSON.stringify({ folder, message: lastMessage, found: all, existing, result })}`);
  app.quit();
}

// 自动化冒烟测试：启动真实窗口，确认界面可见且已渲染，把结果写到 MG_SMOKE 指向的文件后退出
function smokeTest(file) {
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
      const b = win.getBounds();
      const result = { ok: win.isVisible() && rendered && !win.isMinimized(), visible: win.isVisible(), rendered, minimized: win.isMinimized(), bounds: b, platform: process.platform, arch: process.arch };
      finish(result, result.ok ? 0 : 1);
    }, 1500);
  });
}

process.on('uncaughtException', (err) => {
  try { dialog.showErrorBox('MediaGrab 出错了', String((err && err.stack) || err)); } catch { /* 忽略 */ }
});

// 只允许运行一个实例；再次启动时把已有窗口调到前台
const single = process.env.MG_SELFTEST || process.env.MG_SMOKE ? true : app.requestSingleInstanceLock();
if (!single) app.quit();
app.on('second-instance', () => {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

app.whenReady().then(() => {
  if (!single) return;
  Menu.setApplicationMenu(null);
  setup();
  if (process.env.MG_SELFTEST) { selfTest(process.env.MG_SELFTEST); return; }
  createWindow();
  if (process.env.MG_SMOKE) smokeTest(process.env.MG_SMOKE);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.env.MG_SELFTEST) return;
  if (manager) manager.cancelAll();
  app.quit();
});
