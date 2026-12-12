'use strict';
// 页面嗅探：在一个浏览窗口里打开链接，监听它发出的所有网络请求，
// 把其中的音视频（直链文件和 HLS 流）识别出来。

const { EventEmitter } = require('events');
const { BrowserWindow } = require('electron');
const path = require('path');
const naming = require('../core/naming');
const { parseM3U8, qualityLabel } = require('../core/hls');

const REFERER_HEADER = 'x-mg-referer';
const IGNORE_EXT = new Set(['.ts', '.m4s', '.m4f', '.mpd', '.vtt', '.srt', '.key']);
const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mov|flv|mkv|mp3|m4a|aac|wav|flac|ogg|opus|m3u8)$/i;
const MIN_BYTES = 48 * 1024;      // 更小的多半是提示音
const SETTLE_MS = 6000;           // 自动模式：这么久没有新发现就结束
const MAX_MS = 40000;

const DOM_SCAN = `(() => {
  const media = [];
  document.querySelectorAll('video,audio').forEach((el) => {
    const srcs = [el.currentSrc, el.src];
    el.querySelectorAll('source').forEach((s) => srcs.push(s.src));
    srcs.forEach((s) => { if (s && /^https?:/.test(s)) media.push(s); });
    try { el.muted = true; const p = el.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  });
  document.querySelectorAll('a[href]').forEach((a) => {
    if (/\\.(mp4|m4v|webm|mov|mp3|m4a|flac|wav|m3u8)(\\?|#|$)/i.test(a.href)) media.push(a.href);
  });
  const og = document.querySelector('meta[property="og:title"]');
  return { title: (og && og.content) || document.title || '', media };
})()`;

function header(headers, name) {
  if (!headers) return '';
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name) return Array.isArray(headers[k]) ? headers[k][0] : headers[k];
  }
  return '';
}

function extOf(url) {
  try { return path.posix.extname(new URL(url).pathname).toLowerCase(); } catch { return ''; }
}

function classify(url, contentType) {
  const ext = extOf(url);
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (ext === '.m3u8' || ct.includes('mpegurl')) return 'hls';
  if (IGNORE_EXT.has(ext) || ct === 'video/mp2t' || ct === 'application/dash+xml') return null;
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return 'file';
  if (MEDIA_EXT_RE.test(ext) && (!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream')) return 'file';
  return null;
}

class Sniffer extends EventEmitter {
  constructor(ses) {
    super();
    this.ses = ses;
    this.win = null;
    this.items = new Map();     // key -> item
    this.suppressed = new Set();// 属于某个主播放列表的子播放列表，不单独列出
    this.referers = new Map();  // requestId -> referer
    this.pageTitle = '';
    this.counter = 0;
    this.running = false;
    this._timers = [];
    this._hook();
  }

  _hook() {
    const wr = this.ses.webRequest;
    wr.onBeforeSendHeaders((details, cb) => {
      const h = details.requestHeaders;
      // 下载内核通过这个自定义头传 Referer（fetch 不允许直接设置 Referer）
      for (const k of Object.keys(h)) {
        if (k.toLowerCase() === REFERER_HEADER) { h.Referer = h[k]; delete h[k]; }
      }
      if (this.running) {
        this.referers.set(details.id, header(h, 'referer'));
        if (this.referers.size > 4000) this.referers.delete(this.referers.keys().next().value);
      }
      cb({ requestHeaders: h });
    });
    wr.onHeadersReceived((details, cb) => {
      cb({});
      try { this._onResponse(details); } catch { /* 单个请求出错不影响其它 */ }
    });
  }

  _onResponse(d) {
    if (!this.running || !this.win || this.win.isDestroyed()) return;
    if (d.webContentsId !== this.win.webContents.id) return;
    if (d.statusCode < 200 || d.statusCode >= 300) return;
    const ct = header(d.responseHeaders, 'content-type');
    const kind = classify(d.url, ct);
    if (!kind) return;
    let size = 0;
    const cr = /\/(\d+)\s*$/.exec(header(d.responseHeaders, 'content-range'));
    if (cr) size = Number(cr[1]);
    else if (d.statusCode === 200) size = Number(header(d.responseHeaders, 'content-length')) || 0;
    if (kind === 'file' && size && size < MIN_BYTES) return;
    this._add({
      url: d.url, kind, contentType: ct, size,
      referer: this.referers.get(d.id) || this.win.webContents.getURL(),
      disposition: header(d.responseHeaders, 'content-disposition'),
    });
  }

  _key(url) {
    try { const u = new URL(url); return u.host + u.pathname; } catch { return url; }
  }

  _add(raw, { needProbe = false } = {}) {
    const key = this._key(raw.url);
    if (this.suppressed.has(key)) return;
    const old = this.items.get(key);
    if (old) {
      if (!old.size && raw.size) { old.size = raw.size; this.emit('item', this._public(old)); }
      return;
    }
    const mediaType = naming.mediaTypeOf(raw);
    const item = {
      id: `m${(this.counter += 1)}`, key, ...raw, mediaType,
      ext: naming.extFor(raw), quality: '', duration: 0, note: '', disabled: false,
      index: [...this.items.values()].filter((x) => x.mediaType === mediaType).length + 1,
    };
    this.items.set(key, item);
    this._name(item);
    this._lastFound = Date.now();
    this.emit('item', this._public(item));
    if (item.kind === 'hls') this._enrichHls(item);
    else if (needProbe) this._probe(item);
  }

  _name(item) {
    item.name = naming.suggestName({
      url: item.url, pageTitle: this.pageTitle, disposition: item.disposition,
      index: item.index, quality: item.quality,
    });
  }

  _public(i) {
    return {
      id: i.id, url: i.url, kind: i.kind, mediaType: i.mediaType, ext: i.ext, name: i.name,
      size: i.size, sizeEstimated: Boolean(i.sizeEstimated), quality: i.quality, duration: i.duration,
      referer: i.referer, note: i.note, disabled: i.disabled,
    };
  }

  _fetch(url, referer, extra = {}) {
    return this.ses.fetch(url, { headers: { ...(referer ? { [REFERER_HEADER]: referer } : {}), ...extra } });
  }

  async _probe(item) {
    try {
      const res = await this._fetch(item.url, item.referer, { range: 'bytes=0-0' });
      const cr = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
      const size = cr ? Number(cr[1]) : Number(res.headers.get('content-length')) || 0;
      if (res.body) res.body.cancel().catch(() => {});
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || /text\/html/i.test(ct)) { this._remove(item); return; }
      item.size = size;
      if (ct) { item.contentType = ct; item.ext = naming.extFor(item); item.mediaType = naming.mediaTypeOf(item); }
      this.emit('item', this._public(item));
    } catch { /* 探测失败就保留为未知大小 */ }
  }

  async _enrichHls(item) {
    try {
      let res = await this._fetch(item.url, item.referer);
      let pl = parseM3U8(await res.text(), item.url);
      let bandwidth = 0;
      if (pl.type === 'master') {
        const top = pl.variants[0];
        if (!top) throw new Error('没有可用的清晰度');
        for (const v of pl.variants) {
          const k = this._key(v.url);
          this.suppressed.add(k);
          const dup = this.items.get(k);
          if (dup) this._remove(dup);
        }
        item.quality = qualityLabel(top);
        bandwidth = top.bandwidth;
        if (top.separateAudio) item.note = '该流的音轨是分离的，下载结果可能没有声音';
        res = await this._fetch(top.url, item.referer);
        pl = parseM3U8(await res.text(), top.url);
      }
      item.duration = Math.round(pl.duration || 0);
      if (bandwidth && pl.duration) { item.size = Math.round((bandwidth / 8) * pl.duration); item.sizeEstimated = true; }
      if (pl.map) item.ext = '.mp4';
      if (pl.unsupported) { item.note = pl.unsupported; item.disabled = true; }
      else if (pl.live) { item.note = '直播流，无法作为文件下载'; item.disabled = true; }
      else if (!pl.segments.length) { this._remove(item); return; }
      this._name(item);
      this.emit('item', this._public(item));
    } catch {
      item.note = '无法读取播放列表';
      item.disabled = true;
      this.emit('item', this._public(item));
    }
  }

  _remove(item) {
    if (this.items.delete(item.key)) this.emit('remove', item.id);
  }

  async _scanDom() {
    if (!this.running || !this.win || this.win.isDestroyed()) return;
    const wc = this.win.webContents;
    let frames = [];
    try { frames = wc.mainFrame.framesInSubtree; } catch { return; }
    for (const frame of frames) {
      try {
        const r = await frame.executeJavaScript(DOM_SCAN, true);
        if (frame === wc.mainFrame && r.title && r.title !== this.pageTitle) this._setTitle(r.title);
        for (const url of r.media || []) {
          const kind = classify(url, '');
          if (kind) this._add({ url, kind, contentType: '', size: 0, referer: frame.url, disposition: '' }, { needProbe: kind === 'file' });
        }
      } catch { /* 跨域或已销毁的 frame */ }
    }
  }

  _setTitle(title) {
    this.pageTitle = title;
    for (const item of this.items.values()) { this._name(item); this.emit('item', this._public(item)); }
    this._state();
  }

  _state(message) {
    this.emit('state', { running: this.running, title: this.pageTitle, visible: this.visible, message: message || '' });
  }

  /** 开始分析。visible=true 时显示浏览窗口，供登录或手动点播放，直到用户关闭它 */
  async start(url, { visible = false } = {}) {
    this.stop();
    this.items.clear();
    this.suppressed.clear();
    this.referers.clear();
    this.pageTitle = '';
    this.visible = visible; // 计数器不清零：条目 id 在整个运行期间唯一
    this.running = true;
    this._lastFound = Date.now();

    const win = new BrowserWindow({
      width: 1180, height: 780, show: visible, autoHideMenuBar: true,
      title: 'MediaGrab 浏览窗口 — 登录或点击播放，完成后关闭本窗口',
      webPreferences: { session: this.ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    this.win = win;
    const wc = win.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) wc.loadURL(u); return { action: 'deny' }; });
    wc.on('page-title-updated', (e, title) => { if (visible) e.preventDefault(); if (!this.pageTitle) this._setTitle(title); });
    wc.on('did-finish-load', () => this._scanDom());
    win.on('closed', () => { if (this.win === win) { this.win = null; this._finish(); } });

    this._state('正在打开页面…');
    const started = Date.now();
    this._timers.push(setInterval(() => {
      this._scanDom();
      if (visible) return;
      const idle = Date.now() - this._lastFound;
      if (Date.now() - started > MAX_MS || (this._loaded && idle > SETTLE_MS)) this.stop();
    }, 1500));

    try {
      await wc.loadURL(url);
    } catch (e) {
      // 页面主体是媒体文件本身时会被当作下载而“加载失败”，此时已经嗅探到了，不算错
      if (this.running && !this.items.size && !/ERR_ABORTED/.test(String(e))) {
        this._state(`页面打不开：${String(e.message || e).replace(/^.*?ERR_/, 'ERR_').split(' ')[0]}`);
      }
    }
    this._loaded = true;
    this._lastFound = Date.now();
    if (this.running) this._state(visible ? '请在浏览窗口中登录或点击播放，完成后关闭该窗口' : '正在识别音视频…');
  }

  stop() {
    const win = this.win;
    this.win = null;
    if (win && !win.isDestroyed()) win.destroy();
    this._finish();
  }

  _finish() {
    this._timers.forEach(clearInterval);
    this._timers = [];
    this._loaded = false;
    if (!this.running) return;
    this.running = false;
    this._state(this.items.size ? '' : '没有在这个页面发现可下载的音视频。如果需要登录或手动点击播放，请使用“手动浏览”。');
  }
}

module.exports = { Sniffer, REFERER_HEADER };
