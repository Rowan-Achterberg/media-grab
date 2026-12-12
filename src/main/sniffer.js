'use strict';
// 页面嗅探：在隐藏的浏览窗口里打开链接，监听它发出的网络请求，识别其中的音视频。
// 列表页会自动跟进：找出页面上成组的条目链接，逐个打开子页面嗅探；
// 子页面里没有音视频时，把它当作下一级列表再深入一层（层数可设置）。

const { EventEmitter } = require('events');
const { BrowserWindow } = require('electron');
const path = require('path');
const naming = require('../core/naming');
const { parseM3U8, qualityLabel } = require('../core/hls');
const { pickLinks, goodLinkText } = require('../core/links');

const REFERER_HEADER = 'x-mg-referer';
const IGNORE_EXT = new Set(['.ts', '.m4s', '.m4f', '.mpd', '.vtt', '.srt', '.key']);
const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mov|flv|mkv|mp3|m4a|aac|wav|flac|ogg|opus|m3u8)$/i;
const MIN_BYTES = 48 * 1024;      // 更小的多半是提示音

const ROOT = { settle: 5000, afterFound: 3000, max: 40000 };
const SUB = { settle: 3500, afterFound: 2000, max: 20000 };
const CONCURRENCY = 5;            // 同时打开的子页面数
const DEFAULT_MAX_PAGES = 500;    // 一次分析最多打开的页面数（可在设置里改）

// 把页面滑到底，触发“滑动加载”的内容；遇到“加载更多”按钮就点。直到页面不再变长为止。
const SCROLL_ALL = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const more = /^(加载更多|查看更多|展开更多|显示更多|更多内容|点击加载更多|load more|show more|view more)$/i;
  const scrollers = () => [document.scrollingElement || document.documentElement,
    ...[...document.querySelectorAll('*')].filter((el) => el.scrollHeight > el.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)).slice(0, 5)];
  const measure = () => document.querySelectorAll('a[href]').length + ':' + scrollers().map((el) => el.scrollHeight).join(',');
  const started = Date.now();
  let last = '';
  let still = 0;
  while (Date.now() - started < 60000 && still < 4) {
    // 先往回滑一点再到底，确保“到底了”的监听每一轮都能重新触发
    for (const el of scrollers()) { el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 400); }
    await sleep(120);
    for (const el of scrollers()) el.scrollTop = el.scrollHeight;
    window.scrollTo(0, document.documentElement.scrollHeight);
    for (const b of document.querySelectorAll('button, [role=button], a:not([href]), a[href^="javascript"], div, span')) {
      if (b.children.length === 0 && more.test((b.innerText || '').trim()) && b.offsetParent) { try { b.click(); } catch (e) {} }
    }
    await sleep(700);
    const now = measure();
    if (now === last) still += 1; else { still = 0; last = now; }
  }
  window.scrollTo(0, 0);
  return document.querySelectorAll('a[href]').length;
})()`;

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

// 收集页面上的站内链接，连同它在页面结构里的“签名”，供主进程判断哪些是列表条目
const LINK_SCAN = `(() => {
  const here = location.href.split('#')[0];
  const site = location.hostname.split('.').slice(-2).join('.');
  const map = new Map();
  for (const a of document.querySelectorAll('a[href]')) {
    let u; try { u = new URL(a.href, location.href); } catch (e) { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    u.hash = '';
    const href = u.href;
    if (href === here || !u.hostname.endsWith(site)) continue;
    const inChrome = Boolean(a.closest('nav, header, footer, aside, [role=navigation], [role=banner], [role=contentinfo], .nav, .navbar, .menu, .footer, .header, .breadcrumb, .pagination, .pager, .sidebar'));
    const img = a.querySelector('img');
    const text = (a.getAttribute('title') || a.innerText || (img && img.alt) || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    let sig = ''; let el = a;
    for (let i = 0; i < 4 && el && el !== document.body; i += 1) {
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
      sig += '/' + el.tagName + (cls ? '.' + cls : '');
      el = el.parentElement;
    }
    const old = map.get(href);
    if (!old) map.set(href, { href, text, sig, inChrome });
    else if (text.length > old.text.length) { old.text = text; }
  }
  return [...map.values()];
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

const urlKey = (url) => { try { const u = new URL(url); return u.host + u.pathname; } catch { return url; } };
const pageKey = (url) => { try { const u = new URL(url); u.hash = ''; return u.href.replace(/\/$/, ''); } catch { return url; } };

// 多个窗口各有一个 Sniffer，但共用同一个浏览会话；一个会话的网络监听只能装一次，
// 所以监听装在模块级，再按“请求来自哪个页面”分发给对应的 Sniffer。
const owners = new Map();   // webContentsId -> Sniffer
const referers = new Map(); // requestId -> referer
const hooked = new WeakSet();

function installHooks(ses) {
  if (hooked.has(ses)) return;
  hooked.add(ses);
  const wr = ses.webRequest;
  wr.onBeforeSendHeaders((details, cb) => {
    const h = details.requestHeaders;
    // 下载内核通过这个自定义头传 Referer（fetch 不允许直接设置 Referer）
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === REFERER_HEADER) { h.Referer = h[k]; delete h[k]; }
    }
    if (owners.has(details.webContentsId)) {
      referers.set(details.id, header(h, 'referer'));
      if (referers.size > 8000) referers.delete(referers.keys().next().value);
    }
    cb({ requestHeaders: h });
  });
  wr.onHeadersReceived((details, cb) => {
    cb({});
    const sniffer = owners.get(details.webContentsId);
    if (!sniffer) return;
    try { sniffer._onResponse(details); } catch { /* 单个请求出错不影响其它 */ }
  });
}

class Sniffer extends EventEmitter {
  constructor(ses) {
    super();
    this.ses = ses;
    this.items = new Map();      // urlKey -> item
    this.suppressed = new Set(); // 属于某个主播放列表的子播放列表，不单独列出
    this.byWc = new Map();       // webContentsId -> page
    this.pages = [];
    this.queue = [];
    this.visited = new Set();
    this.active = 0;
    this.donePages = 0;
    this.counter = 0;            // 不清零：条目 id 在整个运行期间唯一
    this.pageSeq = 0;
    this.running = false;
    this.runId = 0;
    installHooks(ses);
  }

  _onResponse(d) {
    if (!this.running) return;
    const page = this.byWc.get(d.webContentsId);
    if (!page || page.closed) return;
    if (d.statusCode < 200 || d.statusCode >= 300) return;
    const ct = header(d.responseHeaders, 'content-type');
    const kind = classify(d.url, ct);
    if (!kind) return;
    let size = 0;
    const cr = /\/(\d+)\s*$/.exec(header(d.responseHeaders, 'content-range'));
    if (cr) size = Number(cr[1]);
    else if (d.statusCode === 200) size = Number(header(d.responseHeaders, 'content-length')) || 0;
    if (kind === 'file' && size && size < MIN_BYTES) return;
    this._add(page, {
      url: d.url, kind, contentType: ct, size,
      referer: referers.get(d.id) || page.url,
      disposition: header(d.responseHeaders, 'content-disposition'),
    });
  }

  // ───────────────────────── 条目 ─────────────────────────

  _add(page, raw, { needProbe = false } = {}) {
    const key = urlKey(raw.url);
    if (this.suppressed.has(key)) return;
    const old = this.items.get(key);
    if (old) { // 同一个资源在多个页面出现时，归第一个发现它的页面
      if (!old.size && raw.size) { old.size = raw.size; this._emitItem(old); }
      return;
    }
    const mediaType = naming.mediaTypeOf(raw);
    const item = {
      id: `m${(this.counter += 1)}`, key, ...raw, mediaType, page,
      ext: naming.extFor(raw), quality: '', duration: 0, note: '', disabled: false,
      recommended: page.depth === 0, // 起始页上的默认全选；子页面等分析完再挑一个主资源
    };
    this.items.set(key, item);
    page.items.push(item);
    page.lastFound = Date.now();
    this._namePage(page);
    item.announced = true;
    this._emitItem(item);
    if (item.kind === 'hls') this._enrichHls(item);
    else if (needProbe) this._probe(item);
  }

  /**
   * 给一个页面上的全部条目命名。名字只取决于内容（页面名 + 清晰度），与发现的先后无关，
   * 这样重复分析同一个页面会得到相同的名字，才能认出哪些已经下载过。
   * 同页同名的（少见）按资源地址排序后加序号。
   */
  _namePage(page) {
    const pageTitle = this._pageName(page);
    const groups = new Map();
    for (const item of page.items) {
      item.baseName = naming.suggestName({ url: item.url, pageTitle, disposition: item.disposition, index: 1, quality: item.quality });
      const k = `${item.baseName}|${item.kind === 'hls' ? '.mp4' : item.ext}`.toLowerCase();
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(item);
    }
    for (const list of groups.values()) {
      list.sort((x, y) => (x.key < y.key ? -1 : 1));
      list.forEach((item, i) => {
        const name = i === 0 ? item.baseName : `${item.baseName} ${String(i + 1).padStart(2, '0')}`;
        if (name !== item.name) { item.name = name; if (item.announced) this._emitItem(item); }
      });
    }
  }

  /** 页面的显示名：子页面优先用列表里的链接文字（通常就是条目标题），否则用页面自己的标题 */
  _pageName(page) {
    const own = naming.cleanTitle(page.title);
    if (page.depth === 0) return own;
    const rootName = naming.cleanTitle(this.pages[0] ? this.pages[0].title : '');
    if (goodLinkText(page.linkText)) return naming.sanitize(page.linkText);
    if (own && own !== rootName) return own;
    return naming.sanitize(page.linkText) || own || naming.meaningfulBase(page.url) || `页面 ${page.seq}`;
  }

  _public(i) {
    const chain = [];
    for (let x = i.page; x && x.depth > 0; x = x.parent) chain.unshift({ seq: x.seq, name: this._pageName(x) });
    return {
      id: i.id, url: i.url, key: i.key, kind: i.kind, mediaType: i.mediaType, ext: i.ext, name: i.name,
      size: i.size, sizeEstimated: Boolean(i.sizeEstimated), quality: i.quality, duration: i.duration,
      referer: i.referer, note: i.note, disabled: i.disabled, recommended: i.recommended && !i.disabled,
      order: Number(i.id.slice(1)),
      path: chain,                                      // 从起始页到所在页面的各级页面
      subPath: chain.slice(0, -1).map((p) => p.name),   // 中间各级页面，用作子文件夹
    };
  }

  _emitItem(item) { this.emit('item', this._public(item)); }

  _remove(item) {
    if (!this.items.delete(item.key)) return;
    const list = item.page.items;
    const i = list.indexOf(item);
    if (i >= 0) list.splice(i, 1);
    this.emit('remove', item.id);
    this._namePage(item.page);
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
      this._namePage(item.page);
      this._emitItem(item);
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
          const k = urlKey(v.url);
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
      this._namePage(item.page);
      this._emitItem(item);
    } catch {
      item.note = '无法读取播放列表';
      item.disabled = true;
      this._emitItem(item);
    }
  }

  // ───────────────────────── 页面 ─────────────────────────

  async _scan(page) {
    if (page.closed || !page.win || page.win.isDestroyed()) return;
    const wc = page.win.webContents;
    let frames = [];
    try { frames = wc.mainFrame.framesInSubtree; } catch { return; }
    for (const frame of frames) {
      try {
        const r = await frame.executeJavaScript(DOM_SCAN, true);
        if (page.closed) return;
        if (frame === wc.mainFrame && r.title && r.title !== page.title) this._setTitle(page, r.title);
        for (const url of r.media || []) {
          const kind = classify(url, '');
          if (kind) this._add(page, { url, kind, contentType: '', size: 0, referer: frame.url, disposition: '' }, { needProbe: kind === 'file' });
        }
      } catch { /* 跨域或已销毁的 frame */ }
    }
  }

  _setTitle(page, title) {
    page.title = title;
    // 标题会影响本页以及（作为上级时）下级页面的命名和分组
    for (const p of this.pages) this._namePage(p);
    for (const item of this.items.values()) this._emitItem(item);
    if (page.depth === 0) this._state();
  }

  /** 给子页面挑出默认勾选的资源：每种类型（视频/音频）只选最大的一个，避免同一内容的多个版本都被下载 */
  _recommend(page) {
    if (page.depth === 0) return;
    for (const type of ['video', 'audio']) {
      const list = page.items.filter((x) => x.mediaType === type && !x.disabled);
      if (!list.length) continue;
      const best = list.reduce((a, b) => ((b.size || 0) > (a.size || 0) ? b : a));
      best.recommended = true;
      this._emitItem(best);
    }
  }

  /** 打开一个页面并等它安静下来。返回页面上的链接（供继续深入）。 */
  _visit(page, visible) {
    const runId = this.runId;
    const t = page.depth === 0 ? ROOT : SUB;
    return new Promise((resolve) => {
      const win = new BrowserWindow({
        width: 1180, height: 780, show: visible, autoHideMenuBar: true,
        title: 'MediaGrab 浏览窗口 — 登录或点击播放，完成后关闭本窗口',
        // 后台分析用离屏渲染：页面认为自己是可见的，会正常出帧。否则隐藏窗口里
        // “滑动加载”和不少播放器的自动播放都不会触发。
        webPreferences: { session: this.ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: !visible },
      });
      if (!visible) { try { win.webContents.setFrameRate(10); } catch { /* 忽略 */ } }
      page.win = win;
      const wc = win.webContents;
      const wcId = wc.id;
      this.byWc.set(wcId, page);
      owners.set(wcId, this);
      wc.setAudioMuted(true);
      wc.setWindowOpenHandler(({ url: u }) => { if (visible && /^https?:/.test(u)) wc.loadURL(u); return { action: 'deny' }; });
      wc.on('page-title-updated', (e, title) => { if (visible) e.preventDefault(); if (!page.title) this._setTitle(page, title); });
      wc.on('did-finish-load', () => this._scan(page));
      if (!visible) wc.on('will-prevent-unload', (e) => e.preventDefault());

      const started = Date.now();
      let loaded = false;
      let finished = false;
      let timer = null;
      const finish = async () => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        let links = [];
        if (this.running && this.runId === runId && !win.isDestroyed()) {
          await this._scan(page);
          // 没有音视频的页面可能是列表：先滑到底把条目全部加载出来，再收集链接
          if (!visible && !page.items.length && page.depth < this.maxDepth) {
            try { await wc.mainFrame.executeJavaScript(SCROLL_ALL, true); } catch { /* 忽略 */ }
            await this._scan(page);
          }
          try { links = await wc.mainFrame.executeJavaScript(LINK_SCAN, true); } catch { links = []; }
        }
        page.closed = true;
        this.byWc.delete(wcId); owners.delete(wcId);
        page.win = null;
        if (!win.isDestroyed()) win.destroy();
        resolve(links);
      };
      timer = setInterval(() => {
        if (!this.running || this.runId !== runId) { finish(); return; }
        this._scan(page);
        if (visible) return; // 手动浏览：一直等到用户关闭窗口
        const now = Date.now();
        const idle = now - Math.max(page.lastFound || 0, page.loadedAt || 0);
        if (now - started > t.max) finish();
        else if (loaded && (page.items.length ? idle > t.afterFound : idle > t.settle)) finish();
      }, 700);
      win.on('closed', () => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        page.closed = true;
        this.byWc.delete(wcId); owners.delete(wcId);
        page.win = null;
        resolve([]);
      });

      wc.loadURL(page.url).catch((e) => {
        // 链接本身就是媒体文件时会被当作下载而“加载失败”，此时已经嗅探到了，不算错
        if (page.depth === 0 && !page.items.length && !/ERR_ABORTED/.test(String(e))) {
          page.error = String(e.message || e).replace(/^.*?ERR_/, 'ERR_').split(/[\s(]/)[0];
        }
      }).finally(() => { loaded = true; page.loadedAt = Date.now(); });
    });
  }

  _newPage(url, depth, parent, linkText) {
    const page = {
      seq: (this.pageSeq += 1), url, depth, parent: parent || null, linkText: linkText || '',
      title: '', items: [], closed: false, win: null, lastFound: 0, loadedAt: 0, error: '',
    };
    this.pages.push(page);
    return page;
  }

  _enqueue(parent, links) {
    for (const l of links) {
      const key = pageKey(l.href);
      if (this.visited.has(key)) continue;
      if (this.pages.length - 1 >= this.maxPages) { this.skipped += 1; continue; } // 超出上限的记下来，结束时告诉用户
      this.visited.add(key);
      this.queue.push(this._newPage(l.href, parent.depth + 1, parent, l.text));
    }
  }

  _pump() {
    if (!this.running) return;
    while (this.active < CONCURRENCY && this.queue.length) {
      const page = this.queue.shift();
      const runId = this.runId;
      this.active += 1;
      this._visit(page, false).then((links) => {
        if (this.runId !== runId || !this.running) return;
        this.active -= 1;
        this.donePages += 1;
        this._recommend(page);
        // 页面逻辑：有音视频的是内容页，到此为止；没有的当作下一级列表，继续深入
        if (!page.items.length && page.depth < this.maxDepth) this._enqueue(page, pickLinks(links, page.url, { max: Infinity }));
        this._state();
        if (!this.queue.length && this.active === 0) this._finish();
        else this._pump();
      });
    }
  }

  _state(message) {
    const root = this.pages[0];
    const total = Math.max(0, this.pages.length - 1);
    let msg = message || '';
    if (!msg && this.running) {
      if (this.visible) msg = '请在浏览窗口中登录或点击播放，完成后关闭该窗口';
      else if (total > 0) msg = `正在分析子页面 ${Math.min(this.donePages, total)} / ${total}…`;
      else msg = '正在识别音视频…';
    }
    this.emit('state', {
      running: this.running, visible: Boolean(this.visible), message: msg,
      title: root ? root.title : '',
      folder: root ? (naming.cleanTitle(root.title) || hostOf(root.url)) : '',
      pages: total, pagesDone: this.donePages,
    });
  }

  /**
   * 开始分析。
   * visible=true：显示浏览窗口，供登录或手动点播放，直到用户关闭它（不自动跟进链接）。
   * depth：自动跟进的层数，0 表示只分析当前页面。
   */
  async start(url, { visible = false, depth = 2, maxPages = DEFAULT_MAX_PAGES } = {}) {
    this.stop();
    this.runId += 1;
    const runId = this.runId;
    this.items.clear();
    this.suppressed.clear();
    for (const id of this.byWc.keys()) owners.delete(id);
    this.byWc.clear();
    this.pages = [];
    this.queue = [];
    this.visited = new Set([pageKey(url)]);
    this.active = 0;
    this.donePages = 0;
    this.pageSeq = 0;
    this.visible = visible;
    this.maxDepth = visible ? 0 : Math.max(0, Math.min(3, Number(depth) || 0));
    this.maxPages = Math.max(1, Number(maxPages) || DEFAULT_MAX_PAGES);
    this.skipped = 0;
    this.running = true;

    const root = this._newPage(url, 0, null, '');
    this._state('正在打开页面…');
    const links = await this._visit(root, visible);
    if (this.runId !== runId || !this.running) return;
    if (root.error && !root.items.length) { this._finish(`页面打不开：${root.error}`); return; }
    if (this.maxDepth > 0) this._enqueue(root, pickLinks(links, root.url, { max: Infinity }));
    if (!this.queue.length) { this._finish(); return; }
    this._state();
    this._pump();
  }

  stop() {
    if (!this.running) return;
    this._finish();
  }

  _finish(message) {
    if (!this.running) return;
    this.running = false;
    this.queue = [];
    for (const page of this.pages) {
      if (page.win && !page.win.isDestroyed()) page.win.destroy();
    }
    let msg = message || '';
    if (!msg && this.skipped) {
      msg = `已达到页面上限 ${this.maxPages}，还有 ${this.skipped} 个条目没有分析。可在“设置”里调高“最多页面”后重新分析。`;
    }
    if (!msg && !this.items.size) {
      msg = '没有发现可下载的音视频。如果页面需要登录或手动点击播放，请使用“手动浏览”。';
    }
    this._state(msg);
  }
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return '下载'; }
}

module.exports = { Sniffer, REFERER_HEADER, urlKey };
