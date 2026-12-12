'use strict';
// 下载内核（纯 Node，不依赖 Electron）：
//  - 全局线程池：所有文件的分段共用 N 条并发连接
//  - 大文件按 Range 切成若干段，从不同位置同时下载，直接写入文件的对应偏移（即“拼接”）
//  - HLS：分片并行下载，必要时 AES-128 解密，最后按顺序合并

const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { recommendSegments } = require('./advice');
const { parseM3U8, ivFor } = require('./hls');
const { uniquePath } = require('./naming');

const MAX_RETRY = 4;
const MIN_PART_BYTES = 1024 * 1024;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DownloadManager extends EventEmitter {
  /**
   * @param {object} opt
   * @param {number} opt.threads     并发连接数
   * @param {Function} opt.fetchImpl 默认用 Node 自带 fetch；Electron 里注入 session.fetch 以携带登录状态
   * @param {Function} opt.cookieFor async (url) => 'a=1; b=2'，可选
   * @param {string} opt.ffmpegPath  可选；找得到 ffmpeg 时，HLS 合并后会转封装为 mp4
   */
  constructor(opt = {}) {
    super();
    this.threads = Math.max(1, opt.threads || 8);
    this.fetchImpl = opt.fetchImpl || ((...a) => fetch(...a));
    this.cookieFor = opt.cookieFor || (async () => '');
    this.userAgent = opt.userAgent || DEFAULT_UA;
    this.ffmpegPath = opt.ffmpegPath === undefined ? 'ffmpeg' : opt.ffmpegPath;
    this.tasks = new Map();
    this.active = 0;
    this.takenPaths = new Set();
    this._timer = null;
    this._seq = 0;
  }

  setThreads(n) {
    this.threads = Math.max(1, Math.min(64, Number(n) || 1));
    this._pump();
  }

  /**
   * @param {object} spec {kind:'file'|'hls', url, referer, dir, name, ext, segments:'auto'|number, id?}
   * @returns {string} 任务 id
   */
  add(spec) {
    const id = spec.id || `t${Date.now().toString(36)}${(this._seq += 1)}`;
    const dest = uniquePath(spec.dir, spec.name, spec.ext, this.takenPaths);
    const task = {
      id, kind: spec.kind || 'file', url: spec.url, referer: spec.referer || '',
      segments: spec.segments === undefined ? 'auto' : spec.segments,
      dest, tmp: `${dest}.part`,
      status: 'queued', error: '', received: 0, total: 0, speed: 0, usedSegments: 0,
      doneUnits: 0, totalUnits: 0,
      abort: new AbortController(), queue: [], running: 0, pending: 0,
      fh: null, lastBytes: 0, lastTime: Date.now(),
    };
    this.tasks.set(id, task);
    this._enqueue(task, () => (task.kind === 'hls' ? this._prepHls(task) : this._prepFile(task)));
    this._ensureTimer();
    this._emit();
    this._pump();
    return id;
  }

  cancel(id) {
    const t = this.tasks.get(id);
    if (!t || ['done', 'error', 'canceled'].includes(t.status)) return;
    t.status = 'canceled';
    this._teardown(t);
    this._emit();
  }

  cancelAll() { for (const id of this.tasks.keys()) this.cancel(id); }

  /** 清掉已结束的任务记录 */
  clearFinished() {
    for (const [id, t] of this.tasks) {
      if (['done', 'error', 'canceled'].includes(t.status)) this.tasks.delete(id);
    }
    this._emit();
  }

  snapshot() {
    return [...this.tasks.values()].map((t) => ({
      id: t.id, status: t.status, error: t.error, dest: t.dest, kind: t.kind,
      received: t.received, total: t.total, speed: t.speed, usedSegments: t.usedSegments,
      progress: t.status === 'done' ? 1
        : t.kind === 'hls' ? (t.totalUnits ? t.doneUnits / t.totalUnits : 0)
          : (t.total ? Math.min(1, t.received / t.total) : 0),
    }));
  }

  // ───────────────────────── 调度 ─────────────────────────

  _enqueue(task, run) {
    task.queue.push(run);
    task.pending += 1;
  }

  _pump() {
    while (this.active < this.threads) {
      // 在有排队任务的文件里，挑当前占用连接最少的，避免一个大文件占满所有线程
      let pick = null;
      for (const t of this.tasks.values()) {
        if (!t.queue.length || !['queued', 'downloading'].includes(t.status)) continue;
        if (!pick || t.running < pick.running) pick = t;
      }
      if (!pick) break;
      const run = pick.queue.shift();
      const task = pick;
      this.active += 1;
      task.running += 1;
      if (task.status === 'queued') task.status = 'downloading';
      Promise.resolve()
        .then(run)
        .catch((e) => this._fail(task, e))
        .finally(() => {
          this.active -= 1;
          task.running -= 1;
          task.pending -= 1;
          this._maybeFinish(task);
          this._pump();
        });
    }
  }

  _maybeFinish(task) {
    if (task.status !== 'downloading' || task.pending > 0) return;
    task.status = 'merging';
    this._emit();
    const fin = task.kind === 'hls' ? this._finishHls(task) : this._finishFile(task);
    fin.then(() => {
      task.status = 'done';
      task.speed = 0;
      this._emit();
    }).catch((e) => this._fail(task, e));
  }

  _fail(task, err) {
    if (['error', 'canceled', 'done'].includes(task.status)) return;
    task.status = 'error';
    task.error = friendlyError(err);
    this._teardown(task);
    this._emit();
  }

  _teardown(task) {
    task.abort.abort();
    task.pending -= task.queue.length;
    task.queue.length = 0;
    task.speed = 0;
    const fh = task.fh;
    task.fh = null;
    Promise.resolve(fh && fh.close().catch(() => {}))
      .then(() => fsp.rm(task.tmp, { force: true }))
      .then(() => task.partsDir && fsp.rm(task.partsDir, { recursive: true, force: true }))
      .catch(() => {});
    this.takenPaths.delete(task.dest.toLowerCase());
  }

  _ensureTimer() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      const now = Date.now();
      let busy = false;
      for (const t of this.tasks.values()) {
        if (['queued', 'downloading', 'merging'].includes(t.status)) busy = true;
        const dt = (now - t.lastTime) / 1000;
        if (dt > 0) {
          const inst = (t.received - t.lastBytes) / dt;
          t.speed = t.status === 'downloading' ? Math.round(t.speed * 0.5 + inst * 0.5) : 0;
        }
        t.lastBytes = t.received;
        t.lastTime = now;
      }
      this._emit();
      if (!busy) { clearInterval(this._timer); this._timer = null; }
    }, 500);
    if (this._timer.unref) this._timer.unref();
  }

  _emit() { this.emit('update', this.snapshot()); }

  async _fetch(task, url, extra = {}) {
    const headers = { 'user-agent': this.userAgent, accept: '*/*', ...extra };
    if (task.referer) headers.referer = task.referer;
    const cookie = await this.cookieFor(url);
    if (cookie) headers.cookie = cookie;
    return this.fetchImpl(url, { headers, signal: task.abort.signal, redirect: 'follow' });
  }

  // ───────────────────────── 普通文件 ─────────────────────────

  async _prepFile(task) {
    // 用 Range: bytes=0-0 探测：返回 206 说明服务器支持从任意位置下载
    const probe = await this._fetch(task, task.url, { range: 'bytes=0-0' });
    let total = 0;
    let rangeable = false;
    if (probe.status === 206) {
      const m = /\/(\d+)\s*$/.exec(probe.headers.get('content-range') || '');
      if (m) { total = Number(m[1]); rangeable = total > 0; }
    } else if (probe.ok) {
      total = Number(probe.headers.get('content-length')) || 0;
    } else {
      throw new Error(`HTTP ${probe.status}`);
    }
    if (probe.body) await probe.body.cancel().catch(() => {});

    let segs = 1;
    if (rangeable) {
      segs = task.segments === 'auto' ? recommendSegments(total) : Math.max(1, Number(task.segments) || 1);
      segs = Math.max(1, Math.min(segs, Math.floor(total / MIN_PART_BYTES) || 1));
    }
    task.total = total;
    task.usedSegments = segs;
    task.rangeable = rangeable;

    await fsp.mkdir(path.dirname(task.dest), { recursive: true });
    task.fh = await fsp.open(task.tmp, 'w');
    if (rangeable) await task.fh.truncate(total); // 预分配，各段直接写到自己的位置

    const size = rangeable ? Math.ceil(total / segs) : 0;
    for (let i = 0; i < segs; i += 1) {
      const part = rangeable
        ? { start: i * size, end: Math.min(total, (i + 1) * size) - 1 }
        : { start: 0, end: Infinity };
      part.pos = part.start;
      this._enqueue(task, () => this._runPart(task, part));
    }
  }

  async _runPart(task, part) {
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRY; attempt += 1) {
      if (task.status !== 'downloading') return;
      try {
        if (!task.rangeable && part.pos > 0) { // 不支持续传，只能从头再来
          task.received -= part.pos;
          part.pos = 0;
        }
        const res = await this._fetch(task, task.url,
          task.rangeable ? { range: `bytes=${part.pos}-${part.end}` } : {});
        if (task.rangeable ? res.status !== 206 : !res.ok) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          let buf = value;
          const room = part.end - part.pos + 1;
          if (buf.length > room) buf = buf.subarray(0, room);
          if (buf.length) {
            await task.fh.write(buf, 0, buf.length, part.pos);
            part.pos += buf.length;
            task.received += buf.length;
          }
          if (part.pos > part.end) { reader.cancel().catch(() => {}); break; }
        }
        if (task.rangeable && part.pos <= part.end) throw new Error('连接提前中断');
        return;
      } catch (e) {
        if (task.status !== 'downloading') return;
        lastErr = e;
        await sleep(400 * 2 ** attempt);
      }
    }
    throw lastErr || new Error('下载失败');
  }

  async _finishFile(task) {
    const fh = task.fh;
    task.fh = null;
    if (fh) await fh.close();
    if (task.total && task.received < task.total) throw new Error('文件不完整');
    await fsp.rename(task.tmp, task.dest);
  }

  // ───────────────────────── HLS ─────────────────────────

  async _text(task, url) {
    const res = await this._fetch(task, url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  async _bytes(task, url) {
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRY; attempt += 1) {
      if (task.status !== 'downloading') return null;
      try {
        const res = await this._fetch(task, url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
      } catch (e) {
        if (task.status !== 'downloading') return null;
        lastErr = e;
        await sleep(400 * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  async _prepHls(task) {
    let url = task.url;
    let pl = parseM3U8(await this._text(task, url), url);
    if (pl.type === 'master') {
      if (!pl.variants.length) throw new Error('播放列表里没有可用的清晰度');
      url = pl.variants[0].url; // 已按清晰度从高到低排序
      pl = parseM3U8(await this._text(task, url), url);
    }
    if (pl.type !== 'media' || !pl.segments.length) throw new Error('播放列表里没有分片');
    if (pl.unsupported) throw new Error(pl.unsupported);
    if (pl.live) throw new Error('这是直播流，无法作为文件下载');

    task.partsDir = `${task.dest}.parts`;
    await fsp.mkdir(task.partsDir, { recursive: true });
    task.hls = pl;
    task.totalUnits = pl.segments.length;
    task.usedSegments = pl.segments.length;
    const keys = new Map();
    const keyFor = (k) => {
      if (!keys.has(k.url)) keys.set(k.url, this._bytes(task, k.url));
      return keys.get(k.url);
    };

    if (pl.map) {
      this._enqueue(task, async () => {
        const buf = await this._bytes(task, pl.map);
        if (buf) await fsp.writeFile(path.join(task.partsDir, 'init'), buf);
      });
    }
    pl.segments.forEach((seg, i) => {
      this._enqueue(task, async () => {
        let buf = await this._bytes(task, seg.url);
        if (!buf) return;
        if (seg.key) {
          const key = await keyFor(seg.key);
          if (!key || key.length !== 16) throw new Error('无法获取解密密钥');
          const d = crypto.createDecipheriv('aes-128-cbc', key, ivFor(seg));
          buf = Buffer.concat([d.update(buf), d.final()]);
        }
        await fsp.writeFile(path.join(task.partsDir, String(i).padStart(6, '0')), buf);
        task.received += buf.length;
        task.doneUnits += 1;
        task.total = Math.round((task.received / task.doneUnits) * task.totalUnits); // 估算总大小
      });
    });
  }

  async _finishHls(task) {
    const pl = task.hls;
    const isFmp4 = Boolean(pl.map);
    const out = fs.createWriteStream(task.tmp);
    const append = (file) => new Promise((resolve, reject) => {
      const rs = fs.createReadStream(file);
      rs.on('error', reject);
      rs.on('end', resolve);
      rs.pipe(out, { end: false });
    });
    if (isFmp4) await append(path.join(task.partsDir, 'init'));
    for (let i = 0; i < pl.segments.length; i += 1) {
      await append(path.join(task.partsDir, String(i).padStart(6, '0')));
    }
    await new Promise((resolve, reject) => { out.on('error', reject); out.end(resolve); });
    await fsp.rm(task.partsDir, { recursive: true, force: true });
    task.total = task.received;

    const dir = path.dirname(task.dest);
    const stem = path.basename(task.dest, path.extname(task.dest));
    this.takenPaths.delete(task.dest.toLowerCase());
    if (isFmp4) {
      task.dest = uniquePath(dir, stem, '.mp4', this.takenPaths);
      await fsp.rename(task.tmp, task.dest);
      return;
    }
    // TS 流：有 ffmpeg 就无损转封装成 mp4，没有就保留 .ts（主流播放器都能播）
    const tsPath = uniquePath(dir, stem, '.ts', this.takenPaths);
    await fsp.rename(task.tmp, tsPath);
    task.dest = tsPath;
    if (this.ffmpegPath) {
      const mp4 = uniquePath(dir, stem, '.mp4', this.takenPaths);
      const ok = await remux(this.ffmpegPath, tsPath, mp4);
      if (ok) {
        await fsp.rm(tsPath, { force: true });
        this.takenPaths.delete(tsPath.toLowerCase());
        task.dest = mp4;
      } else {
        await fsp.rm(mp4, { force: true });
        this.takenPaths.delete(mp4.toLowerCase());
      }
    }
  }
}

function remux(ffmpeg, input, output) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(ffmpeg, ['-y', '-loglevel', 'error', '-i', input, '-c', 'copy', '-movflags', '+faststart', output],
        { stdio: 'ignore', windowsHide: true });
    } catch { resolve(false); return; }
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
}

function friendlyError(err) {
  const msg = String((err && err.message) || err || '未知错误');
  if (/HTTP 40[13]/.test(msg)) return `服务器拒绝访问（${msg}）：可能需要登录，或链接已过期，请重新分析页面`;
  if (/HTTP 404/.test(msg)) return '资源不存在（HTTP 404）';
  if (/HTTP 416/.test(msg)) return '服务器不接受分段请求，请把分段数设为 1 后重试';
  if (/HTTP 429/.test(msg)) return '请求过于频繁（HTTP 429）：请调低线程数后重试';
  if (/ENOSPC/.test(msg)) return '磁盘空间不足';
  if (/EACCES|EPERM/.test(msg)) return '没有写入权限，请更换保存位置';
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network/i.test(msg)) return '网络连接失败，请检查网络后重试';
  return msg;
}

module.exports = { DownloadManager, friendlyError };
