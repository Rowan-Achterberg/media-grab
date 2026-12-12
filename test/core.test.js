'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DownloadManager } = require('../src/core/downloader');
const { parseM3U8 } = require('../src/core/hls');
const naming = require('../src/core/naming');
const advice = require('../src/core/advice');

const BIG = crypto.randomBytes(24 * 1024 * 1024 + 12345);
const SMALL = crypto.randomBytes(300 * 1024);
const KEY = crypto.randomBytes(16);
const SEGS = Array.from({ length: 12 }, () => crypto.randomBytes(64 * 1024 + 7));
const stats = { ranges: [], maxConcurrent: 0, concurrent: 0, flakyHits: 0, referers: new Set() };

function enc(buf, seq) {
  const iv = Buffer.alloc(16); iv.writeUInt32BE(seq, 12);
  const c = crypto.createCipheriv('aes-128-cbc', KEY, iv);
  return Buffer.concat([c.update(buf), c.final()]);
}

function serveRange(req, res, data, { flaky } = {}) {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (!m) { res.writeHead(200, { 'content-length': data.length, 'content-type': 'video/mp4' }); res.end(data); return; }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
  if (end > start) stats.ranges.push([start, end]);
  res.writeHead(206, {
    'content-range': `bytes ${start}-${end}/${data.length}`,
    'content-length': end - start + 1, 'content-type': 'video/mp4',
  });
  const body = data.subarray(start, end + 1);
  if (flaky && end > start && (stats.flakyHits += 1) <= 3) { // 前 3 次传一半就断线
    res.write(body.subarray(0, Math.floor(body.length / 2)), () => res.destroy());
    return;
  }
  stats.concurrent += 1;
  stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.concurrent);
  setTimeout(() => { res.end(body); stats.concurrent -= 1; }, 30);
}

const server = http.createServer((req, res) => {
  if (req.headers.referer) stats.referers.add(req.headers.referer);
  const u = req.url.split('?')[0];
  if (u === '/big.mp4') return serveRange(req, res, BIG);
  if (u === '/flaky.mp4') return serveRange(req, res, BIG, { flaky: true });
  if (u === '/norange.mp3') { res.writeHead(200, { 'content-type': 'audio/mpeg' }); return res.end(SMALL); }
  if (u === '/gone.mp4') { res.writeHead(403); return res.end(); }
  if (u === '/master.m3u8') {
    return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow/index.m3u8\n'
      + '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1920x1080\nhd/index.m3u8\n');
  }
  if (u === '/hd/index.m3u8') {
    let s = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-KEY:METHOD=AES-128,URI="/key"\n';
    SEGS.forEach((_, i) => { s += `#EXTINF:4.0,\nseg${i}.ts\n`; });
    return res.end(`${s}#EXT-X-ENDLIST\n`);
  }
  if (u === '/key') return res.end(KEY);
  const m = /^\/hd\/seg(\d+)\.ts$/.exec(u);
  if (m) return res.end(enc(SEGS[Number(m[1])], 5 + Number(m[1])));
  res.writeHead(404); return res.end();
});

let base;
let dir;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-'));
});
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function run(mgr, spec) {
  const id = mgr.add({ dir, ...spec });
  return new Promise((resolve) => {
    const on = (list) => {
      const t = list.find((x) => x.id === id);
      if (t && ['done', 'error', 'canceled'].includes(t.status)) { mgr.off('update', on); resolve(t); }
    };
    mgr.on('update', on);
  });
}

test('大文件分 8 段并行下载并正确拼接', async () => {
  stats.ranges = []; stats.maxConcurrent = 0;
  const mgr = new DownloadManager({ threads: 8 });
  const t = await run(mgr, { url: `${base}/big.mp4`, name: '大文件', ext: '.mp4', segments: 8, referer: 'https://page.example/x' });
  assert.equal(t.status, 'done', t.error);
  assert.equal(t.usedSegments, 8);
  assert.ok(fs.readFileSync(t.dest).equals(BIG), '内容应与源文件完全一致');
  assert.equal(stats.ranges.length, 8);
  assert.ok(stats.maxConcurrent > 1, '应当并行');
  assert.ok(stats.referers.has('https://page.example/x'), '应带上 Referer');
  assert.ok(!fs.existsSync(`${t.dest}.part`));
});

test('线程数限制并发连接', async () => {
  stats.maxConcurrent = 0;
  const mgr = new DownloadManager({ threads: 3 });
  const t = await run(mgr, { url: `${base}/big.mp4`, name: '限流', ext: '.mp4', segments: 16 });
  assert.equal(t.status, 'done', t.error);
  assert.ok(stats.maxConcurrent <= 3, `并发 ${stats.maxConcurrent} 不应超过 3`);
  assert.ok(fs.readFileSync(t.dest).equals(BIG));
});

test('自动分段：24 MB 文件用 4 段', async () => {
  const mgr = new DownloadManager({ threads: 8 });
  const t = await run(mgr, { url: `${base}/big.mp4`, name: '自动', ext: '.mp4', segments: 'auto' });
  assert.equal(t.usedSegments, 4);
  assert.ok(fs.readFileSync(t.dest).equals(BIG));
});

test('中途断线后从断点续传', async () => {
  stats.flakyHits = 0;
  const mgr = new DownloadManager({ threads: 4 });
  const t = await run(mgr, { url: `${base}/flaky.mp4`, name: '断线', ext: '.mp4', segments: 4 });
  assert.equal(t.status, 'done', t.error);
  assert.ok(fs.readFileSync(t.dest).equals(BIG));
});

test('服务器不支持 Range 时退回单连接', async () => {
  const mgr = new DownloadManager({ threads: 8 });
  const t = await run(mgr, { url: `${base}/norange.mp3`, name: '音频', ext: '.mp3', segments: 8 });
  assert.equal(t.status, 'done', t.error);
  assert.equal(t.usedSegments, 1);
  assert.ok(fs.readFileSync(t.dest).equals(SMALL));
});

test('HLS：选最高清晰度、AES-128 解密、按序合并', async () => {
  const mgr = new DownloadManager({ threads: 6, ffmpegPath: null });
  const t = await run(mgr, { kind: 'hls', url: `${base}/master.m3u8`, name: '课程', ext: '.ts' });
  assert.equal(t.status, 'done', t.error);
  assert.ok(t.dest.endsWith('.ts'));
  assert.ok(fs.readFileSync(t.dest).equals(Buffer.concat(SEGS)));
  assert.ok(!fs.existsSync(`${t.dest}.parts`));
});

test('403 给出可读的错误，且不留下残余文件', async () => {
  const mgr = new DownloadManager({ threads: 2 });
  const t = await run(mgr, { url: `${base}/gone.mp4`, name: '失败', ext: '.mp4' });
  assert.equal(t.status, 'error');
  assert.match(t.error, /拒绝访问/);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(`${t.dest}.part`));
});

test('同名文件自动加序号', async () => {
  const mgr = new DownloadManager({ threads: 4 });
  const [a, b] = await Promise.all([
    run(mgr, { url: `${base}/norange.mp3`, name: '同名', ext: '.mp3' }),
    run(mgr, { url: `${base}/norange.mp3`, name: '同名', ext: '.mp3' }),
  ]);
  assert.notEqual(a.dest, b.dest);
  assert.match(path.basename(b.dest), /同名 \(1\)\.mp3/);
});

test('取消任务', async () => {
  const mgr = new DownloadManager({ threads: 1 });
  const p = run(mgr, { url: `${base}/big.mp4`, name: '取消', ext: '.mp4', segments: 16 });
  setTimeout(() => mgr.cancelAll(), 60);
  const t = await p;
  assert.equal(t.status, 'canceled');
});

test('m3u8 解析', () => {
  const master = parseM3U8('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720\nb.m3u8', 'https://x.com/v/m.m3u8');
  assert.equal(master.variants[0].url, 'https://x.com/v/b.m3u8');
  const drm = parseM3U8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST', 'https://x.com/');
  assert.match(drm.unsupported, /加密/);
  const live = parseM3U8('#EXTM3U\n#EXTINF:2,\na.ts', 'https://x.com/');
  assert.equal(live.live, true);
});

test('自然命名', () => {
  assert.equal(naming.cleanTitle('第三讲：机器人动力学 - 某某课堂'), '第三讲：机器人动力学');
  assert.equal(naming.suggestName({ url: 'https://cdn.x.com/a1b2c3d4e5f6a7b8c9.mp4', pageTitle: '产品发布会 | 官网', index: 1 }), '产品发布会');
  assert.equal(naming.suggestName({ url: 'https://cdn.x.com/v.mp4', pageTitle: '产品发布会', index: 2, quality: '1080p' }), '产品发布会 1080p 02');
  assert.equal(naming.suggestName({ url: 'https://x.com/a.mp4', pageTitle: 'T', disposition: "attachment; filename*=UTF-8''%E6%BC%94%E8%AE%B2.mp4" }), '演讲');
  assert.equal(naming.suggestName({ url: 'https://x.com/files/annual-report-2026.mp3', pageTitle: '' }), 'annual-report-2026');
  assert.equal(naming.sanitize('a/b:c*d?"e<f>g|h'), 'a b c d e f g h');
  assert.equal(naming.extFor({ url: 'https://x.com/play?id=1', contentType: 'audio/mpeg' }), '.mp3');
  assert.equal(naming.mediaTypeOf({ url: 'https://x.com/a.m4a', contentType: 'application/octet-stream' }), 'audio');
});

test('推荐值', () => {
  const MB = 1024 * 1024;
  assert.deepEqual([1, 30, 200, 2000, 8000].map((m) => advice.recommendSegments(m * MB)), [1, 4, 8, 16, 32]);
  assert.match(advice.threadHint(8), /推荐/);
});

const { pickLinks, goodLinkText } = require('../src/core/links');
const library = require('../src/core/library');

test('列表识别：挑出成组的条目链接，忽略导航和登录', () => {
  const li = '/A/LI.item/UL.list';
  const links = [
    { href: 'https://x.com/about', text: '关于我们', sig: '/A/NAV', inChrome: true },
    { href: 'https://x.com/lesson/1', text: '第一讲 运动学', sig: li, inChrome: false },
    { href: 'https://x.com/lesson/2', text: '第二讲 动力学', sig: li, inChrome: false },
    { href: 'https://x.com/chapter/4', text: '第四章 实验', sig: li, inChrome: false }, // 网址形态不同但同属一个列表
    { href: 'https://x.com/login', text: '登录后观看', sig: li, inChrome: false },
    { href: 'https://x.com/files/a.pdf', text: '讲义下载', sig: li, inChrome: false },
    { href: 'https://x.com/help', text: '帮助', sig: '/A/P', inChrome: false },
  ];
  assert.deepEqual(pickLinks(links, 'https://x.com/').map((l) => l.href),
    ['https://x.com/lesson/1', 'https://x.com/lesson/2', 'https://x.com/chapter/4']);
  assert.deepEqual(pickLinks([links[0], links[6]], 'https://x.com/'), []);
  assert.equal(goodLinkText('第一讲'), true);
  assert.equal(goodLinkText('查看详情'), false);
  assert.equal(goodLinkText('12:30'), false);
});

test('已下载识别：按下载记录和同名文件', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-lib-'));
  const root = library.rootDirFor(base, '公开课: 第一季');
  assert.equal(path.basename(root), '公开课 第一季');
  const sub = library.dirFor(base, '公开课: 第一季', ['第四章']);
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(root, '第一讲.mp4'), 'x');
  fs.writeFileSync(path.join(sub, '改过名字.mp4'), 'x');
  fs.writeFileSync(path.join(root, '第三讲 1080p.mp4'), 'x');
  library.recordDownload(root, 'cdn.x.com/v/41.mp4', path.join(sub, '改过名字.mp4'));
  const found = library.findExisting(base, '公开课: 第一季', [
    { id: 'a', key: 'cdn.x.com/v/1.mp4', name: '第一讲', ext: '.mp4', kind: 'file', subPath: [] },
    { id: 'b', key: 'cdn.x.com/v/2.mp4', name: '第二讲', ext: '.mp4', kind: 'file', subPath: [] },
    { id: 'c', key: 'cdn.x.com/v/41.mp4', name: '实验一', ext: '.mp4', kind: 'file', subPath: ['第四章'] }, // 文件被改名，靠记录识别
    { id: 'd', key: 'cdn.x.com/v/3.m3u8', name: '第三讲 1080p', ext: '.ts', kind: 'hls', subPath: [] },   // HLS 存成了 mp4
  ]);
  assert.deepEqual(Object.keys(found).sort(), ['a', 'c', 'd']);
  assert.deepEqual(library.findExisting(base, '不存在的文件夹', [{ id: 'a', name: '第一讲', ext: '.mp4' }]), {});
  fs.rmSync(base, { recursive: true, force: true });
});
