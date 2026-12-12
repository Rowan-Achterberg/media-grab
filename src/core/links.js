'use strict';
// 从一个页面的全部站内链接里，挑出“列表条目”——也就是值得逐个点进去看的那些。
// 依据：列表条目在页面结构里是成组重复的（相同的 DOM 结构 + 相似的网址形态），
// 而导航、页脚、登录之类的链接不是。

const SKIP_PATH = /(^|\/)(login|logout|signin|signup|sign-in|sign-up|register|account|cart|privacy|terms|about|contact|help|feedback)(\/|\.|$)/i;
const SKIP_EXT = /\.(jpg|jpeg|png|gif|svg|webp|ico|pdf|zip|rar|7z|docx?|xlsx?|pptx?|css|js|json|xml|apk|exe|dmg)$/i;
const GENERIC_TEXT = /^(播放|立即播放|点击播放|观看|立即观看|查看|查看详情|查看更多|查看全部|详情|更多|了解更多|点击|点击进入|进入|下载|立即下载|试听|play|watch|watch now|more|view|view all|details?|read more|learn more|click here|download|open|go)$/i;

/** 把网址抽象成“形态”：数字、哈希等会变的部分换成 #，这样同一类页面的网址形态相同 */
function patternOf(href) {
  let u;
  try { u = new URL(href); } catch { return href; }
  const segs = u.pathname.split('/').filter(Boolean).map((s) => {
    if (/\d/.test(s) || /^[0-9a-f-]{16,}$/i.test(s)) return '#';
    return s.toLowerCase();
  });
  if (segs.length && segs[segs.length - 1] !== '#') segs[segs.length - 1] = '*';
  const keys = [...u.searchParams.keys()].sort().join('&');
  return `${u.hostname}/${segs.join('/')}${keys ? `?${keys}` : ''}`;
}

/** 链接文字是否适合当作条目标题（排除“播放”“查看详情”这类通用文字） */
function goodLinkText(text) {
  const t = String(text || '').trim();
  if (t.length < 2 || t.length > 120) return false;
  if (GENERIC_TEXT.test(t)) return false;
  if (/^[\d\s.:/-]+$/.test(t)) return false;
  return true;
}

/**
 * 分组依据。列表条目通常有明确的结构（带 class，或在 li / tr / article 里），这时只看结构，
 * 因为同一个列表里的条目网址形态可能不同（如 /lesson/1 与 /chapter/4）。
 * 结构不明显的散链接，再加上网址形态来区分。
 */
function groupKey(l) {
  const structured = /\.|\/(LI|TR|TD|ARTICLE|DD|DT|H[1-6])(\/|\.|$)/.test(l.sig || '');
  return structured ? l.sig : `${l.sig}|${patternOf(l.href)}`;
}

/**
 * @param {Array<{href,text,sig,inChrome}>} links 页面上的站内链接（按文档顺序）
 * @returns {Array<{href,text}>} 被认定为列表条目的链接，保持页面上的顺序
 */
function pickLinks(links, baseUrl, { max = Infinity } = {}) {
  const groups = new Map();
  for (const l of links || []) {
    if (!l || !l.href || l.inChrome) continue;
    let u;
    try { u = new URL(l.href); } catch { continue; }
    if (SKIP_EXT.test(u.pathname) || SKIP_PATH.test(u.pathname)) continue;
    const key = groupKey(l);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }
  const scored = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const named = list.filter((l) => goodLinkText(l.text)).length;
    const avgLen = list.reduce((s, l) => s + Math.min(30, (l.text || '').length), 0) / list.length;
    // 条目越多、标题越像样，越可能是内容列表
    scored.push({ key, list, score: list.length * (1 + avgLen / 10) * (0.4 + 0.6 * (named / list.length)) });
  }
  if (!scored.length) return [];
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const chosen = new Set([best.key]);
  // 页面上可能有多个并列的列表（比如分了几个栏目），分数接近的一并算上
  for (const g of scored.slice(1)) {
    if (g.list.length >= 3 && g.score >= best.score * 0.5) chosen.add(g.key);
  }
  const out = [];
  const seen = new Set();
  for (const l of links) {
    if (!l || !l.href || l.inChrome || seen.has(l.href)) continue;
    if (!chosen.has(groupKey(l))) continue;
    let u;
    try { u = new URL(l.href); } catch { continue; }
    if (SKIP_EXT.test(u.pathname) || SKIP_PATH.test(u.pathname)) continue;
    seen.add(l.href);
    out.push({ href: l.href, text: l.text || '' });
    if (out.length >= max) break;
  }
  return out;
}

module.exports = { pickLinks, patternOf, goodLinkText };
