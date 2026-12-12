'use strict';
// 线程数与分段数的推荐值和提示文案。界面与下载内核共用。

const RECOMMENDED_THREADS = 8;
const SEGMENT_CHOICES = [1, 2, 4, 8, 16, 32];
const MIN_SPLIT_BYTES = 8 * 1024 * 1024; // 小于 8 MB 的文件不分段

/** 按文件大小给出推荐分段数 */
function recommendSegments(size) {
  if (!size || size < MIN_SPLIT_BYTES) return 1;
  const MB = 1024 * 1024;
  if (size < 64 * MB) return 4;
  if (size < 512 * MB) return 8;
  if (size < 4096 * MB) return 16;
  return 32;
}

function threadHint(n) {
  if (n <= 2) return `${n} 线程：最稳妥，但速度较慢。`;
  if (n < RECOMMENDED_THREADS) return `${n} 线程：对服务器友好，适合带宽较小或网站限速严格时使用。`;
  if (n === RECOMMENDED_THREADS) return `${n} 线程（推荐）：多数网站对单个用户允许 6–8 个并发连接，这是速度与稳定性的最佳平衡。`;
  if (n <= 16) return `${n} 线程：带宽充足（300 Mbps 以上）时可进一步提速，部分网站会开始限速。`;
  return `${n} 线程：容易触发服务器限流或临时封禁，仅建议用于自有服务器或 CDN 直链。`;
}

function segmentHint(v) {
  if (v === 'auto') {
    return '自动（推荐）：按文件大小决定——8 MB 以下不分段，64 MB 以下 4 段，512 MB 以下 8 段，4 GB 以下 16 段，更大 32 段。';
  }
  const n = Number(v);
  if (n === 1) return '不分段：整个文件用一条连接顺序下载，兼容性最好，速度最慢。';
  if (n <= 4) return `${n} 段：适合 100 MB 以内的文件。`;
  if (n <= 8) return `${n} 段：适合 100 MB – 1 GB 的文件。`;
  if (n <= 16) return `${n} 段：适合 1 GB 以上的大视频。`;
  return `${n} 段：仅适合数 GB 的超大文件；分段数超过线程数时，多出的分段会排队等待。`;
}

const DEPTH_CHOICES = [0, 1, 2, 3];
const RECOMMENDED_DEPTH = 2;

function depthHint(d) {
  const n = Number(d);
  if (n === 0) return '只分析当前页面，不点开任何链接。适合链接本身就是播放页的情况。';
  if (n === 1) return '1 层：点开当前页面上的每个列表条目。适合“列表 → 播放页”的网站。';
  if (n === 2) return '2 层（推荐）：列表条目里没有音视频时再深入一层。适合“课程 → 章节 → 播放页”的网站。';
  return '3 层：层级很深的网站才需要，分析时间明显变长。';
}

const MAX_PAGES_CHOICES = [100, 500, 1000, 3000];
const RECOMMENDED_MAX_PAGES = 500;

function maxPagesHint(n) {
  const mins = Math.max(1, Math.round((n * 4) / 5 / 60));
  return `最多打开 ${n} 个页面，超出的条目不分析并在结束时提示。每个页面约需 3–5 秒，同时分析 5 个，打满大约 ${mins} 分钟。`;
}

module.exports = {
  DEPTH_CHOICES, RECOMMENDED_DEPTH, depthHint, MAX_PAGES_CHOICES, RECOMMENDED_MAX_PAGES, maxPagesHint,
  RECOMMENDED_THREADS, SEGMENT_CHOICES, MIN_SPLIT_BYTES,
  recommendSegments, threadHint, segmentHint,
};
