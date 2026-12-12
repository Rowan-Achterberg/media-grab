'use strict';
// 已下载内容的识别：支持对同一个页面多次下载，已经在文件夹里的不再重复下载。
// 两个依据：1) 文件夹里的下载记录（.mediagrab.json，按资源地址记）；2) 目标位置已有同名文件。

const fs = require('fs');
const path = require('path');
const { sanitize } = require('./naming');

const MANIFEST = '.mediagrab.json';

/** 起始页对应的文件夹：保存位置/页面标题 */
function rootDirFor(baseDir, folder) {
  const name = sanitize(folder);
  return name ? path.join(baseDir, name) : baseDir;
}

/** 条目的目标文件夹：起始页文件夹/中间各级页面 */
function dirFor(baseDir, folder, subPath) {
  const parts = (subPath || []).map(sanitize).filter(Boolean);
  return path.join(rootDirFor(baseDir, folder), ...parts);
}

function readManifest(rootDir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(rootDir, MANIFEST), 'utf8'));
    return m && typeof m.files === 'object' && m.files ? m : { version: 1, files: {} };
  } catch { return { version: 1, files: {} }; }
}

/** 下载完成后登记：资源地址 -> 相对路径 */
function recordDownload(rootDir, key, filePath) {
  try {
    const m = readManifest(rootDir);
    m.files[key] = path.relative(rootDir, filePath).split(path.sep).join('/');
    fs.writeFileSync(path.join(rootDir, MANIFEST), JSON.stringify(m, null, 2));
    if (process.platform === 'win32') {
      // 隐藏记录文件，不打扰用户
      require('child_process').execFile('attrib', ['+h', path.join(rootDir, MANIFEST)], { windowsHide: true }, () => {});
    }
  } catch { /* 记录失败不影响下载 */ }
}

/**
 * 批量检查哪些条目已经下载过。
 * @param {string} baseDir 保存位置
 * @param {string} folder  起始页文件夹名
 * @param {Array<{id,key,name,ext,kind,subPath}>} items
 * @returns {Object<string,string>} id -> 已存在的文件路径
 */
function findExisting(baseDir, folder, items) {
  const rootDir = rootDirFor(baseDir, folder);
  const out = {};
  if (!fs.existsSync(rootDir)) return out;
  const manifest = readManifest(rootDir);
  for (const it of items || []) {
    const rel = it.key && manifest.files[it.key];
    if (rel) {
      const p = path.join(rootDir, ...rel.split('/'));
      if (fs.existsSync(p)) { out[it.id] = p; continue; }
    }
    const dir = dirFor(baseDir, folder, it.subPath);
    const stem = sanitize(it.name);
    if (!stem) continue;
    // HLS 流最终可能存成 mp4 或 ts
    const exts = it.kind === 'hls' ? ['.mp4', '.ts'] : [it.ext];
    for (const ext of exts) {
      const p = path.join(dir, stem + ext);
      if (fs.existsSync(p)) { out[it.id] = p; break; }
    }
  }
  return out;
}

module.exports = { MANIFEST, rootDirFor, dirFor, readManifest, recordDownload, findExisting };
