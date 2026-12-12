'use strict';
// 根据页面标题、响应头和 URL 给媒体文件起一个自然的名字。

const path = require('path');
const fs = require('fs');

const GENERIC = new Set(['index', 'playlist', 'master', 'video', 'audio', 'media', 'stream',
  'play', 'file', 'download', 'source', 'main', 'default', 'output', 'chunklist', 'manifest']);

const EXT_BY_TYPE = {
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-flv': '.flv',
  'video/x-matroska': '.mkv', 'video/ogg': '.ogv', 'video/x-m4v': '.m4v', 'video/3gpp': '.3gp',
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a',
  'audio/aac': '.aac', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/flac': '.flac',
  'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/webm': '.weba', 'audio/amr': '.amr',
};
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.flv', '.mkv', '.ogv', '.m4v', '.3gp', '.avi', '.wmv']);
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.oga', '.opus', '.weba', '.amr', '.wma']);

/** 去掉 Windows 文件名不允许的字符 */
function sanitize(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 120);
}

/** 页面标题常带站点名后缀，如 “课程第一讲 - 某某网”，去掉较短的尾巴 */
function cleanTitle(title) {
  let t = String(title || '').replace(/\s+/g, ' ').trim();
  for (const sep of [' | ', ' - ', ' – ', ' — ', '_', '|']) {
    const i = t.lastIndexOf(sep);
    if (i > 3 && t.length - i - sep.length <= 14) { t = t.slice(0, i); break; }
  }
  return sanitize(t);
}

/** 解析 Content-Disposition 里的文件名 */
function dispositionName(header) {
  if (!header) return '';
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) { try { return sanitize(decodeURIComponent(star[1])); } catch { /* ignore */ } }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(header);
  if (plain) {
    let v = plain[1];
    try { v = decodeURIComponent(v); } catch { /* ignore */ }
    // 服务器常把 UTF-8 文件名按 latin1 发出，尝试还原
    if (/[À-ÿ]/.test(v)) {
      const fixed = Buffer.from(v, 'latin1').toString('utf8');
      if (!fixed.includes('�')) v = fixed;
    }
    return sanitize(v);
  }
  return '';
}

/** URL 里的文件名是否像人起的（而不是哈希或通用名） */
function meaningfulBase(url) {
  let base = '';
  try { base = decodeURIComponent(path.posix.basename(new URL(url).pathname)); } catch { return ''; }
  const stem = base.replace(/\.[a-z0-9]{2,5}$/i, '');
  if (stem.length < 3 || stem.length > 80) return '';
  if (GENERIC.has(stem.toLowerCase())) return '';
  if (/^[0-9a-f_-]{12,}$/i.test(stem)) return '';            // 哈希
  if (/^[\d_.-]+$/.test(stem)) return '';                     // 纯数字
  if (/^[A-Za-z0-9_-]{20,}$/.test(stem) && !/[-_ ]/.test(stem)) return ''; // 长随机串
  return sanitize(stem);
}

function extFor({ url, contentType, kind }) {
  if (kind === 'hls') return '.ts';
  let ext = '';
  try { ext = path.posix.extname(new URL(url).pathname).toLowerCase(); } catch { /* ignore */ }
  if (VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext)) return ext;
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (EXT_BY_TYPE[ct]) return EXT_BY_TYPE[ct];
  if (ct.startsWith('audio/')) return '.mp3';
  return '.mp4';
}

function mediaTypeOf({ url, contentType, kind }) {
  if (kind === 'hls') return 'video';
  const ct = String(contentType || '').toLowerCase();
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.startsWith('video/')) return 'video';
  return AUDIO_EXT.has(extFor({ url, contentType, kind })) ? 'audio' : 'video';
}

/**
 * 生成显示名（不含扩展名）。
 * 优先级：响应头里的文件名 > 页面标题（多个时加序号/清晰度）> URL 里有意义的文件名 > 域名+日期
 */
function suggestName({ url, pageTitle, disposition, index, quality }) {
  const fromHeader = dispositionName(disposition).replace(/\.[a-z0-9]{2,5}$/i, '');
  if (fromHeader) return fromHeader;
  const title = cleanTitle(pageTitle);
  const base = meaningfulBase(url);
  if (title) {
    let name = title;
    if (quality) name += ` ${quality}`;
    if (index > 1) name += ` ${String(index).padStart(2, '0')}`;
    return sanitize(name);
  }
  if (base) return base;
  let host = 'media';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return sanitize(`${host} ${stamp}${index > 1 ? ' ' + String(index).padStart(2, '0') : ''}`);
}

/** 目标路径已存在或已被占用时，加 (1) (2)… */
function uniquePath(dir, name, ext, taken = new Set()) {
  const clean = sanitize(name) || 'media';
  let p = path.join(dir, clean + ext);
  let n = 1;
  while (taken.has(p.toLowerCase()) || fs.existsSync(p) || fs.existsSync(p + '.part')) {
    p = path.join(dir, `${clean} (${n})${ext}`);
    n += 1;
  }
  taken.add(p.toLowerCase());
  return p;
}

module.exports = {
  sanitize, cleanTitle, dispositionName, meaningfulBase, extFor, mediaTypeOf,
  suggestName, uniquePath, VIDEO_EXT, AUDIO_EXT,
};
