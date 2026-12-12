'use strict';
// 最小化的 HLS (m3u8) 解析：主播放列表、媒体播放列表、AES-128、EXT-X-MAP。

function attrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(line))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

function resolve(base, ref) {
  try { return new URL(ref, base).href; } catch { return ref; }
}

/**
 * @returns {{type:'master', variants:Array}|{type:'media', segments:Array, map:?string, duration:number, encrypted:boolean, unsupported:?string}}
 */
function parseM3U8(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) throw new Error('不是有效的 m3u8 播放列表');

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const a = attrs(lines[i]);
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j += 1;
      if (j >= lines.length) break;
      const [w, h] = String(a.RESOLUTION || '').split('x').map(Number);
      variants.push({
        url: resolve(baseUrl, lines[j]),
        bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || 0),
        width: w || 0, height: h || 0,
        separateAudio: Boolean(a.AUDIO),
      });
    }
    variants.sort((x, y) => (y.height - x.height) || (y.bandwidth - x.bandwidth));
    return { type: 'master', variants };
  }

  const segments = [];
  let key = null;
  let map = null;
  let seq = 0;
  let dur = 0;
  let total = 0;
  let unsupported = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      seq = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-KEY')) {
      const a = attrs(line);
      if (a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128') key = { url: resolve(baseUrl, a.URI), iv: a.IV || null };
      else unsupported = `不支持的加密方式 ${a.METHOD}（受版权保护的内容无法下载）`;
    } else if (line.startsWith('#EXT-X-MAP')) {
      map = resolve(baseUrl, attrs(line).URI);
    } else if (line.startsWith('#EXT-X-BYTERANGE')) {
      unsupported = '暂不支持按字节范围切片的 HLS 流';
    } else if (line.startsWith('#EXTINF')) {
      dur = parseFloat(line.slice(8)) || 0;
    } else if (!line.startsWith('#')) {
      segments.push({ url: resolve(baseUrl, line), duration: dur, seq: seq + segments.length, key });
      total += dur;
      dur = 0;
    }
  }
  return {
    type: 'media', segments, map, duration: total,
    encrypted: segments.some((s) => s.key), unsupported,
    live: !lines.includes('#EXT-X-ENDLIST'),
  };
}

/** AES-128 的 IV：播放列表给了就用，否则用分片序号 */
function ivFor(segment) {
  const iv = Buffer.alloc(16);
  if (segment.key && segment.key.iv) {
    const hex = segment.key.iv.replace(/^0x/i, '').padStart(32, '0');
    return Buffer.from(hex, 'hex');
  }
  iv.writeUInt32BE(segment.seq >>> 0, 12);
  return iv;
}

function qualityLabel(v) {
  if (v && v.height) return `${v.height}p`;
  if (v && v.bandwidth) return `${Math.round(v.bandwidth / 1000)}kbps`;
  return '';
}

module.exports = { parseM3U8, ivFor, qualityLabel };
