'use strict';

const express = require('express');
require('dns').setDefaultResultOrder('ipv4first');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { Readable } = require('stream');

const PORT = process.env.PORT || 3457;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const LINK_TTL = 60 * 60 * 1000; // link tải sống 1 giờ

class UserError extends Error {}

/* ------------------------------------------------------------------ */
/* Cấu hình yt-dlp + cookies                                           */
/* ------------------------------------------------------------------ */

const localBin = ['yt-dlp', 'yt-dlp.exe']
  .map((n) => path.join(__dirname, 'bin', n))
  .find((p) => fs.existsSync(p));
const YTDLP = process.env.YTDLP_PATH || localBin || 'yt-dlp';

const localFfmpeg = ['ffmpeg', 'ffmpeg.exe'].map((n) => path.join(__dirname, 'bin', n)).find((p) => fs.existsSync(p));
const FFMPEG = process.env.FFMPEG_PATH || localFfmpeg || 'ffmpeg';
let ffmpegOk = false;

// Hàng đợi chung: tối đa MAX_JOBS tiến trình yt-dlp/ffmpeg chạy cùng lúc trên cả server
const MAX_JOBS = Number(process.env.MAX_JOBS) || 2;
let runningJobs = 0;
const jobQueue = [];
function acquireSlot() {
  return new Promise((resolve) => {
    const start = () => {
      runningJobs++;
      let done = false;
      resolve(() => {
        if (done) return;
        done = true;
        runningJobs--;
        const next = jobQueue.shift();
        if (next) next();
      });
    };
    if (runningJobs < MAX_JOBS) start();
    else jobQueue.push(start);
  });
}
async function withSlot(job) {
  const release = await acquireSlot();
  try {
    return await job();
  } finally {
    release();
  }
}
execFile(FFMPEG, ['-version'], { timeout: 15000 }, (err, stdout) => {
  ffmpegOk = !err;
  console.log(
    ffmpegOk
      ? String(stdout).split('\n')[0]
      : 'ffmpeg not found: Facebook/Instagram videos can only be downloaded in the version that already has both video and audio (usually up to 720p).'
  );
});

const MERGE_DIR = path.join(os.tmpdir(), 'media-saver-merge');
try {
  fs.rmSync(MERGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(MERGE_DIR, { recursive: true });
} catch {}

let COOKIE_FILE = null;
(function setupCookies() {
  // Ưu tiên file cookies.txt đặt cạnh server.js (chạy local), sau đó mới tới biến môi trường (Render).
  const localFile = process.env.COOKIES_FILE || path.join(__dirname, 'cookies.txt');
  if (fs.existsSync(localFile)) {
    COOKIE_FILE = localFile;
    console.log('Loaded cookies from ' + localFile);
    return;
  }
  let txt = process.env.COOKIES_TXT || '';
  if (!txt && process.env.COOKIES_B64) {
    txt = Buffer.from(process.env.COOKIES_B64, 'base64').toString('utf8');
  }
  if (txt.trim()) {
    COOKIE_FILE = path.join(os.tmpdir(), 'media-saver-cookies.txt');
    fs.writeFileSync(COOKIE_FILE, txt.replace(/\\n/g, '\n'), { mode: 0o600 });
    console.log('Loaded cookies from environment variables');
  }
})();

let ytdlpVersion = null;
execFile(YTDLP, ['--version'], { timeout: 15000 }, (err, stdout) => {
  ytdlpVersion = err ? null : String(stdout).trim();
  console.log(ytdlpVersion ? `yt-dlp ${ytdlpVersion}` : 'yt-dlp not found (only X still works fully; TikTok needs yt-dlp).');
});

/* ------------------------------------------------------------------ */
/* Tiện ích                                                            */
/* ------------------------------------------------------------------ */

const IMG_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'];
const DEFAULT_EXT = { photo: 'jpg', video: 'mp4', audio: 'mp3' };
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
};
const SAFE_HEADERS = ['user-agent', 'referer', 'cookie', 'origin'];

function slug(s, max = 30) {
  return (
    String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max) || 'media'
  );
}

function extFromUrl(u) {
  try {
    const x = new URL(u);
    const f = x.searchParams.get('format');
    if (f && /^[a-z0-9]{2,4}$/i.test(f)) return f.toLowerCase();
    const e = path.extname(x.pathname).slice(1).toLowerCase();
    return /^[a-z0-9]{2,4}$/.test(e) ? e : null;
  } catch {
    return null;
  }
}

function pickHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (SAFE_HEADERS.includes(k.toLowerCase()) && v) out[k] = v;
  }
  return out;
}

function decodeHtml(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
}

function detectPlatform(u) {
  const h = u.hostname.toLowerCase();
  if (/(^|\.)(x|twitter|fxtwitter|vxtwitter|fixupx)\.com$/.test(h)) return 'x';
  if (/(^|\.)tiktok\.com$/.test(h)) return 'tiktok';
  if (/(^|\.)(instagram\.com|instagr\.am)$/.test(h)) return 'instagram';
  if (/(^|\.)(facebook\.com|fb\.com|fb\.watch)$/.test(h)) return 'facebook';
  if (isRedditHost(h)) return 'reddit';
  return null;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isPrivateIp(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

async function assertPublicHost(u) {
  const x = new URL(u);
  if (!/^https?:$/.test(x.protocol)) throw new Error('Invalid protocol');
  const addrs = net.isIP(x.hostname) ? [{ address: x.hostname }] : await dns.lookup(x.hostname, { all: true });
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error('Address not allowed');
  }
}

// Video dọc: "720p" tính theo cạnh ngắn
function resOf(f) {
  return Math.min(f.width || f.height || 0, f.height || f.width || 0);
}

// Sắp từ nét nhất xuống, mỗi độ phân giải giữ một bản (ưu tiên H.264 rồi tới bitrate cao)
function onePerResolution(list) {
  const h264 = (f) => (/^(h264|avc)/i.test(f.vcodec || '') ? 1 : 0);
  const seen = new Set();
  return [...list]
    .sort((a, b) => resOf(b) - resOf(a) || h264(b) - h264(a) || (b.tbr || 0) - (a.tbr || 0))
    .filter((f) => {
      const key = resOf(f) || f.format_id || f.url;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/* ------------------------------------------------------------------ */
/* Đo kích thước thật + dung lượng của từng bản video                   */
/* ------------------------------------------------------------------ */

async function probeBytes(url, headers) {
  try {
    await assertPublicHost(url);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', ...pickHeaders(headers), Range: 'bytes=0-0' },
        signal: ac.signal,
      });
      if (!r.ok) return 0;
      const total = r.status === 206 ? String(r.headers.get('content-range') || '').split('/')[1] : r.headers.get('content-length');
      return Number(total) || 0;
    } finally {
      clearTimeout(timer);
      ac.abort(); // không tải phần thân
    }
  } catch {
    return 0;
  }
}

async function probeDimensions(url, headers) {
  if (!ffmpegOk) return null;
  try {
    await assertPublicHost(url);
  } catch {
    return null;
  }
  return withSlot(() => new Promise((resolve) => {
    // ffmpeg -i không có file ra sẽ báo lỗi, nhưng vẫn in thông tin luồng ở stderr
    execFile(FFMPEG, ['-hide_banner', '-headers', ffHeaders(pickHeaders(headers)), '-i', url], { timeout: 10000 }, (_e, _o, stderr) => {
      const text = String(stderr || '');
      const m = text.match(/Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/);
      if (!m) return resolve(null);
      const rotated = /rotation of -?(90|270)(\.0+)? degrees/.test(text);
      const [w, h] = [Number(m[1]), Number(m[2])];
      const hasAudio = /Stream #[^\n]*Audio:/.test(text);
      resolve({ ...(rotated ? { width: h, height: w } : { width: w, height: h }), hasAudio });
    });
  }));
}

async function measure(o) {
  let { width, height, size: bytes } = o;
  // link TikTok cần cookie của yt-dlp → dùng số liệu yt-dlp trả về
  if (!o.ytdlp) {
    const url = o.merge ? o.merge.video : o.url;
    const headers = o.merge ? o.merge.vh : o.headers;
    const [dim, video, audio] = await Promise.all([
      // đã biết kích thước và tiếng (luồng DASH ghép, hoặc bản cố ý không tiếng) → khỏi chạy ffmpeg
      width && height && (o.merge || o.silent) ? null : probeDimensions(url, headers),
      probeBytes(url, headers),
      o.merge ? probeBytes(o.merge.audio, o.merge.ah) : 0,
    ]);
    if (dim) ({ width, height } = dim);
    let extraAudio = audio;
    if (dim && !dim.hasAudio && !o.merge && !o.silent) {
      if (o.fallbackAudio) {
        const a = o.fallbackAudio;
        extraAudio = await probeBytes(a.url, a.headers);
        o = { ...o, merge: { video: o.url, audio: a.url, vh: o.headers, ah: a.headers, aacCopy: false } };
      } else {
        o = { ...o, note: 'no audio' };
      }
    }
    if (video && (!o.merge || extraAudio)) bytes = video + extraAudio;
  }

  const dims = width && height ? `${width}×${height}` : '';
  return {
    ...o,
    label: [dims || o.label, o.note].filter(Boolean).join(' · '),
    tag: [dims ? `${width}x${height}` : o.label, o.codec].filter(Boolean).join('-'),
    area: (width || 0) * (height || 0),
    bytes: bytes || 0,
    // cùng khung hình → chỉ giữ một nút
    key: dims ? dims + (o.variant || '') : null,
  };
}

const hasLogo = (o) => (/\blogo\b/.test(o.note || '') ? 1 : 0);
const isH265 = (o) => (o.codec === 'H.265' ? 1 : 0);

// onProgress (chỉ khi bài có hơn 1 video): số video đã đo xong và % số bản đã đo
async function describeVideos(result, onProgress) {
  const videos = result.media.filter((m) => m.type === 'video');
  const allOptions = videos.reduce((n, m) => n + m.options.length, 0);
  let doneVideos = 0;
  let doneOptions = 0;
  const report = () => {
    if (onProgress && videos.length > 1) {
      onProgress({ done: doneVideos, total: videos.length, pct: Math.floor((doneOptions / (allOptions || 1)) * 100) });
    }
  };
  report();
  for (const m of videos) {
    const measured = [];
    // đo từng nhóm 4 bản để không mở quá nhiều tiến trình cùng lúc
    for (let i = 0; i < m.options.length; i += 4) {
      measured.push(...(await Promise.all(m.options.slice(i, i + 4).map(async (o) => {
        const r = await measure(o);
        doneOptions++;
        report();
        return r;
      }))));
    }
    const seen = new Set();
    m.options = measured
      // cùng khung hình: ưu tiên bản không logo, rồi H.264, rồi bản nặng nhất
      .sort((a, b) => b.area - a.area || hasLogo(a) - hasLogo(b) || isH265(a) - isH265(b) || b.bytes - a.bytes)
      .filter((o) => !o.key || (!seen.has(o.key) && seen.add(o.key)))
      .reverse(); // hiển thị từ thấp đến cao, bản cao nhất nằm dưới cùng
    doneVideos++;
    report();
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Kho link tạm: id -> nguồn thật (client không bao giờ gửi URL tải)   */
/* ------------------------------------------------------------------ */

const store = new Map();
const MERGED_TTL = 10 * 60 * 1000;
setInterval(() => {
  for (const v of store.values()) {
    if (v.mergedPath && Date.now() - v.mergedAt > MERGED_TTL) {
      fs.unlink(v.mergedPath, () => {});
      delete v.mergedPath; // bấm tải lại thì ghép lại
    }
  }
}, 60 * 1000).unref();
setInterval(() => {
  const now = Date.now();
  for (const [id, v] of store) {
    if (v.exp < now) {
      if (v.mergedPath) fs.unlink(v.mergedPath, () => {});
      store.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

function finalize(platform, result) {
  const author = result.author || '';
  const media = result.media.map((m, i) => {
    let thumbId = null;
    if (m.thumb) {
      thumbId = crypto.randomBytes(12).toString('hex');
      store.set(thumbId, { thumbUrl: m.thumb, exp: Date.now() + LINK_TTL });
    }
    const options = m.options.map((o) => {
      const id = crypto.randomBytes(12).toString('hex');
      const ext = String(o.ext || extFromUrl(o.url) || DEFAULT_EXT[m.type]).replace(/^\./, '').toLowerCase();
      const suffix = m.options.length > 1 ? '_' + slug(o.tag || o.label, 20) : '';
      const filename = `${platform}_${slug(author, 24)}_${i + 1}${suffix}.${ext}`;
      const exp = Date.now() + LINK_TTL;
      const entry = { headers: pickHeaders(o.headers), filename, ext, exp };
      if (o.merge) {
        entry.merge = {
          video: o.merge.video,
          audio: o.merge.audio,
          vh: pickHeaders(o.merge.vh),
          ah: pickHeaders(o.merge.ah),
          aacCopy: !!o.merge.aacCopy,
        };
      } else {
        entry.url = o.url;
        if (o.ytdlp) {
          entry.ytdlp = o.ytdlp;
          entry.ytdlpFormat = o.ytdlpFormat;
          entry.ytdlpSize = o.ytdlpSize;
        }
      }
      store.set(id, entry);
      return { id, label: o.label, ext, filename, merged: !!o.merge };
    });
    return { type: m.type, options, thumb: m.thumb || null, thumbId };
  });
  return {
    platform,
    author,
    media,
  };
}

/* ------------------------------------------------------------------ */
/* Nhà cung cấp dữ liệu                                                */
/* ------------------------------------------------------------------ */

// --- X: dùng API công khai của FxTwitter (có cả ảnh, video, GIF) ----
function twimgOriginal(u) {
  try {
    const x = new URL(u);
    if (x.hostname === 'pbs.twimg.com' && x.pathname.startsWith('/media/')) {
      let fmt = x.searchParams.get('format');
      const ext = path.extname(x.pathname).slice(1);
      if (ext) {
        fmt = ext;
        x.pathname = x.pathname.slice(0, -(ext.length + 1));
      }
      x.search = '';
      x.searchParams.set('format', fmt || 'jpg');
      x.searchParams.set('name', 'orig');
      return { url: x.toString(), ext: fmt || 'jpg' };
    }
  } catch {}
  return { url: u, ext: null };
}

function xVideoOptions(it) {
  const variants = (it.formats || it.variants || [])
    .filter((f) => f.url && /\.mp4(\?|$)/i.test(f.url))
    .map((f) => {
      const size = f.url.match(/\/(\d+)x(\d+)\//); // link video của X có dạng .../720x1280/...
      return {
        url: f.url,
        width: f.width || (size && Number(size[1])),
        height: f.height || (size && Number(size[2])),
        tbr: f.bitrate,
      };
    });
  const list = variants.length ? variants : [{ url: it.url, width: it.width, height: it.height }];
  return onePerResolution(list).map((f) => ({
    url: f.url,
    label: 'Video',
    note: it.type === 'gif' ? 'GIF' : '',
    width: f.width,
    height: f.height,
    ext: 'mp4',
  }));
}

async function viaFx(url) {
  const m = new URL(url).pathname.match(/status(?:es)?\/(\d+)/);
  if (!m) throw new UserError('X links must look like .../status/<number>.');
  const r = await fetch('https://api.fxtwitter.com/status/' + m[1], {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => null);
  if (!j || !j.tweet) throw new Error((j && j.message) || 'FxTwitter returned no data');

  const t = j.tweet;
  const listOf = (tw) => {
    const md = tw && tw.media;
    if (!md) return [];
    if (Array.isArray(md.all) && md.all.length) return md.all;
    return [
      ...(md.photos || []).map((p) => ({ ...p, type: 'photo' })),
      ...(md.videos || []).map((v) => ({ ...v, type: v.type || 'video' })),
    ];
  };
  let all = listOf(t);
  if (!all.length && t.quote) all = listOf(t.quote); // bài trích dẫn

  const media = all
    .map((it) => {
      if (it.type === 'photo') {
        const o = twimgOriginal(it.url);
        return { type: 'photo', options: [{ url: o.url, label: 'Original photo', ext: o.ext }] };
      }
      if (it.type === 'video' || it.type === 'gif') {
        return { type: 'video', thumb: it.thumbnail_url, options: xVideoOptions(it) };
      }
      return null;
    })
    .filter(Boolean);

  if (!media.length) throw new UserError('This post has no photos or videos.');
  const a = t.author || {};
  return { author: a.screen_name || a.name || '', title: t.text || '', media };
}

// --- X dự phòng: API VxTwitter (dùng khi FxTwitter trả NOT_FOUND hoặc thiếu media) ----
async function viaVx(url) {
  const m = new URL(url).pathname.match(/status(?:es)?\/(\d+)/);
  if (!m) throw new UserError('X links must look like .../status/<number>.');
  const r = await fetch('https://api.vxtwitter.com/Twitter/status/' + m[1], {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => null);
  if (!j || !Array.isArray(j.media_extended)) throw new Error('VxTwitter returned no data (HTTP ' + r.status + ')');

  let all = j.media_extended;
  if (!all.length && j.qrt) all = j.qrt.media_extended || []; // bài trích dẫn

  const media = all
    .filter((it) => it.url && (it.type === 'video' || it.type === 'gif'))
    .map((it) => ({
      type: 'video',
      thumb: it.thumbnail_url,
      options: xVideoOptions({
        url: it.url,
        type: it.type,
        width: it.size && it.size.width,
        height: it.size && it.size.height,
      }),
    }));

  if (!media.length) throw new Error('VxTwitter found no video');
  return { author: j.user_screen_name || j.user_name || '', title: j.text || '', media };
}

// --- yt-dlp: TikTok, Instagram, Facebook (và dự phòng cho X) ----
function runYtdlp(url, platform) {
  return withSlot(() => execYtdlp(url, platform));
}

function execYtdlp(url, platform) {
  const args = ['-J', '--no-warnings', '--skip-download', '--playlist-end', '20', '--socket-timeout', '20'];
  if (COOKIE_FILE && (platform === 'x' || platform === 'instagram' || platform === 'facebook' || platform === 'reddit')) {
    args.push('--cookies', COOKIE_FILE);
  }
  args.push('--', url);
  return new Promise((resolve, reject) => {
    execFile(YTDLP, args, { maxBuffer: 64 * 1024 * 1024, timeout: 90000 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(Object.assign(new Error('yt-dlp is not installed'), { missing: true }));
        const line =
          String(stderr || '').split('\n').filter((l) => /ERROR/.test(l)).pop() || err.message || 'yt-dlp error';
        return reject(new Error(line.replace(/^ERROR:\s*/, '').slice(0, 300)));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('Could not read data from yt-dlp.'));
      }
    });
  });
}

function mapYtdlp(info, platform) {
  const entries = info._type === 'playlist' ? (info.entries || []).filter(Boolean) : [info];
  const media = [];
  const hdrs = (f) => ({ ...(f.http_headers || {}), ...(f.cookies ? { Cookie: f.cookies } : {}) });
  const isHttp = (f) => f.url && ['https', 'http'].includes(f.protocol);

  for (const e of entries) {
    const formats = (e.formats || []).filter((f) => isHttp(f) && f.vcodec !== 'none' && f.ext !== 'mhtml');
    if (formats.length) {
      const progressive = formats.filter((f) => f.acodec !== 'none');
      const vOnly = formats.filter((f) => f.acodec === 'none');
      const ba = (e.formats || [])
        .filter((f) => isHttp(f) && f.vcodec === 'none' && f.acodec && f.acodec !== 'none')
        .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
      const canMerge = ffmpegOk && !!ba;

      // Mỗi độ phân giải: có sẵn hình + tiếng thì dùng luôn, không thì ghép bằng ffmpeg
      let list = onePerResolution(progressive);
      if (canMerge) {
        const have = new Set(list.map(resOf));
        list = list.concat(onePerResolution(vOnly).filter((f) => !have.has(resOf(f))));
      }
      const silent = !list.length;
      if (silent) list = onePerResolution(vOnly);
      list.sort((a, b) => resOf(b) - resOf(a));

      const options = list.map((f, i) => {
        const info = {
          label: f.format_note || f.format_id || 'Video',
          note: silent ? 'no audio' : '',
          width: f.width,
          height: f.height,
        };
        if (canMerge && f.acodec === 'none') {
          return {
            ...info,
            ext: 'mp4',
            merge: { video: f.url, audio: ba.url, vh: hdrs(f), ah: hdrs(ba), aacCopy: platform !== 'instagram' && /^(mp4a|aac)/i.test(ba.acodec || '') },
          };
        }
        const fallbackAudio = platform === 'instagram' && canMerge ? { url: ba.url, headers: hdrs(ba) } : null;
        return { ...info, url: f.url, size: f.filesize, ext: f.ext || 'mp4', headers: hdrs(f), fallbackAudio };
      });
      media.push({ type: 'video', thumb: e.thumbnail || info.thumbnail, options });
      continue;
    }

    const ext = String(e.ext || '').toLowerCase();
    if (e.url && IMG_EXT.includes(ext)) {
      media.push({ type: 'photo', thumb: e.thumbnail || e.url, options: [{ url: e.url, label: 'Original photo', ext, headers: e.http_headers }] });
      continue;
    }
    if (e.url && !e.formats) {
      media.push({ type: 'video', thumb: e.thumbnail, options: [{ url: e.url, label: 'Video', ext: ext || 'mp4', headers: e.http_headers }] });
      continue;
    }
  }

  if (!media.length) throw new Error('yt-dlp found no media');
  return {
    author: info.uploader || info.channel || info.uploader_id || (entries[0] && entries[0].uploader) || '',
    title: info.title || info.description || '',
    media,
  };
}

async function viaYtdlp(url, platform) {
  return mapYtdlp(await runYtdlp(url, platform), platform);
}

// --- TikTok: yt-dlp, liệt kê mọi độ phân giải / codec tải được ----
function mapTiktok(info, url) {
  const all = (info.formats || []).filter(
    (f) => f.url && f.format_id && ['https', 'http'].includes(f.protocol) && f.vcodec !== 'none' && f.acodec !== 'none'
  );
  // bytevc2 không phát được trên trình phát thông thường
  const playable = all.filter((f) => !/bytevc2/i.test(`${f.format_id} ${f.vcodec || ''}`));
  const isMarked = (f) => /watermark/i.test(f.format_note || '');
  const clean = playable.filter((f) => !isMarked(f));
  const list = clean.length ? clean : playable; // chỉ dùng bản có logo khi không còn bản nào khác

  const codecOf = (f) => {
    const v = String(f.vcodec || '');
    if (/^(h264|avc)/i.test(v)) return 'H.264';
    if (/^(h265|hevc|hvc1|hev1|bytevc1)/i.test(v)) return 'H.265';
    return '';
  };
  // video dọc: "720p" tính theo cạnh ngắn
  const resOf = (f) => Math.min(f.width || f.height || 0, f.height || f.width || 0);
  const sizeOf = (f) => f.filesize || f.filesize_approx || 0;

  list.sort(
    (a, b) =>
      resOf(b) - resOf(a) ||
      (codecOf(b) === 'H.264') - (codecOf(a) === 'H.264') ||
      (b.tbr || 0) - (a.tbr || 0) ||
      sizeOf(b) - sizeOf(a)
  );

  const seen = new Set();
  const options = [];
  for (const f of list) {
    const res = resOf(f);
    const codec = codecOf(f);
    const key = `${res}|${codec}`; // bỏ các link trùng (khác máy chủ CDN)
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({
      url: f.url,
      label: 'Video',
      note: [codec, isMarked(f) ? 'logo' : ''].filter(Boolean).join(' · '),
      codec,
      width: f.width,
      height: f.height,
      size: sizeOf(f),
      ext: f.ext || 'mp4',
      ytdlp: url, // link CDN của TikTok gắn với cookie của yt-dlp → để chính yt-dlp stream file
      ytdlpFormat: f.format_id,
      ytdlpSize: f.width && f.height ? { width: f.width, height: f.height } : null,
    });
  }

  if (!options.length) throw new Error('yt-dlp found no TikTok video');
  return {
    author: info.uploader || info.uploader_id || info.channel || '',
    title: info.title || info.description || '',
    media: [{ type: 'video', thumb: info.thumbnail, options }],
  };
}

async function viaTiktok(url) {
  const photoError = () => new UserError(NO_PHOTO);
  if (/\/photo\/\d+/.test(url)) throw photoError();
  try {
    return mapTiktok(await runYtdlp(url, 'tiktok'), url);
  } catch (e) {
    // link rút gọn có thể trỏ tới slideshow ảnh
    if (/Unsupported URL.*\/photo\//i.test(e.message)) throw photoError();
    throw e;
  }
}



// --- Instagram: API web nội bộ + cookies đăng nhập (ảnh gốc, carousel, video) ----
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function shortcodeToId(sc) {
  let id = 0n;
  for (const c of sc) {
    const i = B64.indexOf(c);
    if (i < 0) throw new Error('Invalid post code');
    id = id * 64n + BigInt(i);
  }
  return id.toString();
}

function readCookieJar(domainPart) {
  if (!COOKIE_FILE) return {};
  const jar = {};
  for (const raw of fs.readFileSync(COOKIE_FILE, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/^#HttpOnly_/, '');
    if (!line || line.startsWith('#')) continue;
    const c = line.split('\t');
    if (c.length >= 7 && c[0].includes(domainPart)) jar[c[5]] = c[6];
  }
  return jar;
}

// Các bản hình / tiếng tách riêng nằm trong video_dash_manifest (XML)
function parseDash(xml) {
  const out = [];
  for (const m of String(xml || '').matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g)) {
    const attr = (name) => (m[1].match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"')) || [])[1];
    const base = m[2].match(/<BaseURL>([^<]+)<\/BaseURL>/);
    if (!base) continue;
    const codecs = attr('codecs') || '';
    out.push({
      url: decodeHtml(base[1]),
      audio: /^mp4a/i.test(codecs) || /^audio/.test(attr('mimeType') || ''),
      vcodec: codecs,
      width: Number(attr('width')) || 0,
      height: Number(attr('height')) || 0,
      tbr: Number(attr('bandwidth')) || 0,
    });
  }
  return out;
}

function igVideoOptions(it) {
  const ready = onePerResolution(it.video_versions); // đã có sẵn hình + tiếng
  const have = new Set(ready.map(resOf));
  const dash = parseDash(it.video_dash_manifest);
  const audio = dash.filter((f) => f.audio).sort((a, b) => b.tbr - a.tbr)[0];
  const extra =
    ffmpegOk && audio ? onePerResolution(dash.filter((f) => !f.audio && resOf(f) && !have.has(resOf(f)))) : [];

  return [...ready, ...extra]
    .sort((a, b) => resOf(b) - resOf(a))
    .map((f, i) => {
      const info = { label: 'Video', width: f.width, height: f.height };
      if (!extra.includes(f)) {
        return { ...info, url: f.url, ext: 'mp4', fallbackAudio: ffmpegOk && audio ? { url: audio.url } : null };
      }
      return {
        ...info,
        ext: 'mp4',
        merge: { video: f.url, audio: audio.url, aacCopy: false },
      };
    });
}

function mapIgItem(it) {
  if (it.carousel_media && it.carousel_media.length) return it.carousel_media.flatMap(mapIgItem);
  if (it.video_versions && it.video_versions.length) {
    const covers = [...((it.image_versions2 && it.image_versions2.candidates) || [])].sort((a, b) => a.width - b.width);
    const cover = covers.find((c) => c.width >= 320) || covers.pop();
    return [{ type: 'video', thumb: cover && cover.url, options: igVideoOptions(it) }];
  }
  const cands = it.image_versions2 && it.image_versions2.candidates;
  if (cands && cands.length) {
    const best = [...cands].sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0];
    const bySize = [...cands].sort((a, b) => a.width - b.width);
    const small = bySize.find((c) => c.width >= 320) || best;
    return [{ type: 'photo', thumb: small.url, options: [{ url: best.url, label: `Original photo ${best.width}×${best.height}`, ext: 'jpg' }] }];
  }
  return [];
}


// Lấy một giá trị JSON (mảng/đối tượng) bắt đầu tại vị trí start của chuỗi, có tính tới chuỗi và escape.
function extractJsonAt(str, start) {
  const open = str[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return str.slice(start, i + 1);
  }
  return null;
}

// Mở trang bài đăng bằng cookies; dữ liệu bài đăng nằm sẵn trong HTML.
async function igItemFromPage(shortcode, cookie) {
  const r = await fetch(`https://www.instagram.com/p/${shortcode}/`, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
      Cookie: cookie,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  const html = await r.text();
  if (/\/accounts\/login/.test(r.url)) throw new Error('redirected to the login page (cookies expired?)');

  const re = /"items":\[/g;
  let hit;
  while ((hit = re.exec(html))) {
    const raw = extractJsonAt(html, hit.index + hit[0].length - 1);
    if (!raw) continue;
    let arr;
    try {
      arr = JSON.parse(raw);
    } catch {
      continue;
    }
    const found = arr.find((x) => x && (x.code === shortcode || x.image_versions2 || x.video_versions || x.carousel_media));
    if (found) return found;
  }
  throw new Error(`post data not found in the page (HTTP ${r.status}, ${html.length} characters)`);
}

async function viaIgApi(url) {
  const jar = readCookieJar('instagram.com');
  if (!jar.sessionid) throw new Error('No Instagram cookies (missing sessionid)');
  const m = new URL(url).pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (!m) throw new Error('Instagram link has no post code');

  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const id = shortcodeToId(m[1]);
  const attempts = [
    {
      name: 'web',
      url: `https://www.instagram.com/api/v1/media/${id}/info/`,
      headers: {
        'User-Agent': UA,
        'X-IG-App-ID': '936619743392459',
        'X-CSRFToken': jar.csrftoken || '',
        'X-Requested-With': 'XMLHttpRequest',
        'X-ASBD-ID': '129477',
        'X-IG-WWW-Claim': '0',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        Referer: 'https://www.instagram.com/',
      },
    },
    {
      name: 'mobile',
      url: `https://i.instagram.com/api/v1/media/${id}/info/`,
      headers: {
        'User-Agent': 'Instagram 275.0.0.27.98 Android (33/13; 420dpi; 1080x2400; samsung; SM-G991B; o1s; exynos2100; en_US; 458229237)',
        'X-IG-App-ID': '567067343352427',
      },
    },
  ];

  let item = null;
  const errors = [];
  for (const at of attempts) {
    try {
      const r = await fetch(at.url, {
        headers: { Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9', ...at.headers, Cookie: cookie },
        signal: AbortSignal.timeout(20000),
      });
      const text = await r.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text.replace(/^for \(;;\);/, ''));
      } catch {}
      if (parsed && parsed.items && parsed.items[0]) {
        item = parsed.items[0];
        break;
      }
      const snippet = parsed
        ? JSON.stringify({ status: parsed.status, message: parsed.message, require_login: parsed.require_login }).slice(0, 160)
        : text.replace(/\s+/g, ' ').slice(0, 120);
      errors.push(`${at.name} HTTP ${r.status}: ${snippet}`);
    } catch (e) {
      errors.push(`${at.name}: ${e.message}`);
    }
  }
  if (!item) {
    try {
      item = await igItemFromPage(m[1], cookie);
    } catch (e) {
      errors.push('page: ' + e.message);
    }
  }
  if (!item) throw new Error('Instagram failed → ' + errors.join(' | '));
  const media = mapIgItem(item);
  if (!media.length) throw new Error('Instagram API returned no media');
  return {
    author: (item.user && item.user.username) || '',
    title: (item.caption && item.caption.text) || '',
    media,
  };
}

// --- Instagram: trang embed công khai (thường có ảnh đầy đủ, không bị cắt vuông) ----
async function viaIgEmbed(url) {
  const m = new URL(url).pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (!m) throw new Error('Instagram link has no post code');
  const r = await fetch(`https://www.instagram.com/p/${m[1]}/embed/captioned/`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();
  const clean = (u) =>
    u.replace(/\\+u0026/g, '&').replace(/\\+\//g, '/').replace(/\\/g, '');
  const grab = (key) => {
    const out = [];
    const re = new RegExp(key + '\\\\*"\\s*:\\s*\\\\*"(https:[^"]+?)\\\\*"', 'g');
    for (const mm of html.matchAll(re)) {
      const u = clean(mm[1]);
      if (!out.includes(u)) out.push(u);
    }
    return out;
  };

  const media = [];
  const videos = grab('video_url');
  if (videos.length) {
    const covers = grab('display_url');
    videos.forEach((u, i) => media.push({ type: 'video', thumb: covers[i], options: [{ url: u, label: 'Video', ext: 'mp4' }] }));
  } else {
    let photos = grab('display_url');
    if (!photos.length) {
      const img =
        html.match(/class="[^"]*EmbeddedMediaImage[^"]*"[^>]*\ssrc="([^"]+)"/) ||
        html.match(/<img[^>]+\ssrc="([^"]+)"[^>]*class="[^"]*EmbeddedMediaImage/);
      if (img) photos = [decodeHtml(img[1])];
    }
    photos.forEach((u) => media.push({ type: 'photo', thumb: u, options: [{ url: u, label: 'Photo', ext: 'jpg' }] }));
  }
  if (!media.length) throw new Error('Embed page has no media (the post may be private)');

  const au = html.match(/class="[^"]*UsernameText[^"]*"[^>]*>([^<]+)</);
  return { author: au ? decodeHtml(au[1]) : '', title: '', media };
}


// Story Facebook: dữ liệu nằm trong các khối <script type="application/json">.
// Mỗi video có videoId; bản SD/HD (đủ tiếng) ở progressive_urls, bản nét cao (DASH) ghép theo cùng ID.
function fbStoryVideos(html) {
  const videos = new Map(); // videoId -> { SD, HD }, giữ đúng thứ tự story
  const dash = new Map(); // videoId -> danh sách luồng hình/tiếng

  const walk = (o) => {
    if (!o || typeof o !== 'object') return;

    const res = o.videoDeliveryResponseFragment && o.videoDeliveryResponseFragment.videoDeliveryResponseResult;
    const id = res && String(o.videoId || res.id || o.id || '');
    if (id) {
      const v = videos.get(id) || {};
      for (const p of res.progressive_urls || []) {
        if (p && p.progressive_url) v[(p.metadata && p.metadata.quality) === 'HD' ? 'HD' : 'SD'] = p.progressive_url;
      }
      const t = o.preferred_thumbnail && o.preferred_thumbnail.image;
      if (t && t.uri) v.thumb = t.uri;
      videos.set(id, v);
      for (const d of res.dash_manifests || []) {
        if (d && d.manifest_xml && !dash.has(id)) dash.set(id, parseDash(d.manifest_xml));
      }
    }

    for (const e of o.all_video_dash_prefetch_representations || []) {
      if (!e || !e.video_id) continue;
      dash.set(
        String(e.video_id),
        (e.representations || [])
          .filter((r) => r && r.base_url)
          .map((r) => ({
            url: r.base_url,
            audio: /^audio/.test(r.mime_type || '') || /^mp4a/i.test(r.codecs || ''),
            vcodec: r.codecs || '',
            width: r.width || 0,
            height: r.height || 0,
            tbr: r.bandwidth || 0,
          }))
      );
    }

    for (const k in o) walk(o[k]);
  };

  for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      walk(JSON.parse(m[1]));
    } catch {}
  }

  return [...videos]
    .map(([id, v]) => {
      const options = [];
      if (v.HD) options.push({ url: v.HD, label: 'HD', ext: 'mp4' });
      if (v.SD) options.push({ url: v.SD, label: 'Standard', ext: 'mp4' });

      const streams = dash.get(id) || [];
      const audio = streams.filter((f) => f.audio).sort((a, b) => b.tbr - a.tbr)[0];
      // cần ffmpeg và luồng tiếng để ghép
      if (ffmpegOk && audio) {
        onePerResolution(streams.filter((f) => !f.audio)).forEach((f, i) => {
          options.push({
            label: 'Video',
            width: f.width,
            height: f.height,
            ext: 'mp4',
            merge: { video: f.url, audio: audio.url, aacCopy: /^mp4a/i.test(audio.vcodec) },
          });
        });
      }
      return { type: 'video', thumb: v.thumb, options };
    })
    .filter((m) => m.options.length);
}

// --- Facebook (story, bài cần đăng nhập): mở trang bằng cookies rồi đọc link media trong HTML ----
async function viaFbPage(url) {
  const jar = readCookieJar('facebook.com');
  if (!jar.c_user || !jar.xs) {
    console.warn('[facebook] missing login cookies (c_user, xs) in cookies.txt');
    throw new UserError('Facebook content is temporarily unavailable. Please try again later.');
  }
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const r = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
      Cookie: cookie,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  const html = await r.text();
  if (/\/login(\.php|\/)/.test(r.url)) {
    console.warn('[facebook] login page returned: cookies expired, export fresh ones');
    throw new UserError('Facebook content is temporarily unavailable. Please try again later.');
  }

  if (/\/checkpoint\//.test(r.url) || /URL=\/checkpoint\/\d+/i.test(html)) {
    console.warn('[facebook] account checkpoint: verify it in a browser, then export fresh cookies');
    throw new UserError('Facebook content is temporarily unavailable. Please try again later.');
  }

  const unesc = (v) => {
    try {
      return JSON.parse('"' + v + '"');
    } catch {
      return v.replace(/\\\//g, '/').replace(/\\u0025/g, '%').replace(/\\u0026/g, '&');
    }
  };
  const first = (keys) => {
    for (const k of keys) {
      const m = html.match(new RegExp('"' + k + '"\\s*:\\s*"(https:[^"]+)"'));
      if (m) return unesc(m[1]);
    }
    return null;
  };

  const hd = first(['browser_native_hd_url', 'playable_url_quality_hd']);
  const sd = first(['browser_native_sd_url', 'playable_url']);
  const media = [];
  const options = [];
  if (hd) options.push({ url: hd, label: 'HD', ext: 'mp4' });
  if (sd && sd !== hd) options.push({ url: sd, label: 'Standard', ext: 'mp4' });
  const stories = /\/stories\//.test(url) ? fbStoryVideos(html) : [];
  if (stories.length) media.push(...stories);
  else if (options.length) {
    const t = html.match(/"preferred_thumbnail"\s*:\s*\{"image"\s*:\s*\{"uri"\s*:\s*"(https:[^"]+)"/);
    media.push({ type: 'video', thumb: t && unesc(t[1]), options });
  }
  else {
    const photo = first(['photo_image']) || (html.match(/"photo_image"\s*:\s*\{"uri"\s*:\s*"(https:[^"]+)"/) || [])[1];
    if (photo) media.push({ type: 'photo', options: [{ url: unesc(photo), label: 'Photo', ext: 'jpg' }] });
  }
  if (!media.length) {
    throw new Error(`no media found in the Facebook page (HTTP ${r.status}, ${html.length} characters)`);
  }
  const t = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  return { author: '', title: t ? decodeHtml(t[1]) : '', media };
}

// --- Dự phòng: đọc thẻ Open Graph của trang công khai ----
async function viaOg(url) {
  const r = await fetch(url, {
    headers: {
      'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();
  const meta = (prop) => {
    const a = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']+)["\']', 'i'));
    const b = html.match(new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', 'i'));
    const m = a || b;
    return m ? decodeHtml(m[1]) : null;
  };
  const video = meta('og:video:secure_url') || meta('og:video:url') || meta('og:video');
  const image = meta('og:image');
  const media = [];
  if (video) media.push({ type: 'video', thumb: image, options: [{ url: video, label: 'Video', ext: 'mp4' }] });
  else if (image) media.push({ type: 'photo', options: [{ url: image, label: 'Photo' }] });
  if (!media.length) throw new Error('No public media');
  return { author: '', title: meta('og:title') || '', media };
}

// --- Reddit: API JSON kèm cookie đăng nhập (bắt buộc), video/GIF, RedGifs, Imgur ----
const isRedditHost = (h) => /(^|\.)(reddit\.com|redd\.it)$/i.test(h);

function redditHeaders() {
  const jar = { ...readCookieJar('reddit.com'), over18: '1' };
  return { 'User-Agent': UA, Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
}

// Link chia sẻ (/s/…), v.redd.it, redd.it → tìm ra mã bài đăng (chỉ đi theo chuyển hướng trong Reddit)
async function redditPostId(url) {
  let u = new URL(url);
  for (let i = 0; i < 5; i++) {
    const m = u.pathname.match(/\/(?:comments|gallery)\/([a-z0-9]+)/i) ||
      (u.hostname === 'redd.it' && u.pathname.match(/^\/([a-z0-9]+)/i));
    if (m) return m[1];
    const r = await fetch(u, { headers: redditHeaders(), redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const next = r.headers.get('location');
    if (!next) break;
    u = new URL(next, u);
    if (!isRedditHost(u.hostname)) break;
  }
  throw new Error('Could not find the Reddit post id (HTTP redirect blocked?)');
}

async function redditVideo(v) {
  let dash = [];
  try {
    const r = await fetch(decodeHtml(v.dash_url), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (r.ok) dash = parseDash(await r.text()).map((f) => ({ ...f, url: new URL(f.url, decodeHtml(v.dash_url)).toString() }));
  } catch {}
  const audio = ffmpegOk ? dash.filter((f) => f.audio).sort((a, b) => b.tbr - a.tbr)[0] : null;
  let list = onePerResolution(dash.filter((f) => !f.audio));
  if (!list.length) list = [{ url: decodeHtml(v.fallback_url), width: v.width, height: v.height }];
  return list.map((f) => {
    const info = { label: 'Video', note: v.is_gif ? 'GIF' : '', width: f.width, height: f.height, ext: 'mp4', silent: !!v.is_gif };
    return audio
      ? { ...info, merge: { video: f.url, audio: audio.url, aacCopy: true } }
      : { ...info, url: f.url };
  });
}

function gifOptions(gif, mp4, width, height) {
  const out = [];
  if (mp4) out.push({ url: decodeHtml(mp4), label: 'Video', note: 'MP4', width, height, ext: 'mp4', silent: true, variant: 'mp4' });
  if (gif) out.push({ url: decodeHtml(gif), label: 'Original', note: 'GIF', width, height, ext: 'gif', silent: true, variant: 'gif' });
  return out;
}

async function redgifsOptions(id) {
  const get = async (p, token) => {
    const headers = { 'User-Agent': UA, ...(token ? { Authorization: 'Bearer ' + token } : {}) };
    const r = await fetch('https://api.redgifs.com/v2/' + p, { headers, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('RedGifs HTTP ' + r.status);
    return r.json();
  };
  const { token } = await get('auth/temporary');
  const { gif } = await get('gifs/' + id.toLowerCase(), token);
  const headers = { 'User-Agent': UA, Referer: 'https://www.redgifs.com/' };
  const u = gif.urls || {};
  const list = [];
  if (u.sd) list.push({ url: u.sd, label: 'SD', note: 'SD', headers, variant: 'sd' });
  if (u.hd) list.push({ url: u.hd, label: 'HD', width: gif.width, height: gif.height, headers, ext: 'mp4' });
  return list;
}

async function viaReddit(url) {
  let post;
  const direct = new URL(url);
  if (direct.hostname === 'i.redd.it') {
    return { author: '', title: '', media: [{ type: 'video', options: gifOptions(url) }] };
  }
  const id = await redditPostId(url);
  const r = await fetch(`https://www.reddit.com/comments/${id}/.json?raw_json=1&limit=1`, {
    headers: redditHeaders(),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => null);
  post = j && j[0] && j[0].data && j[0].data.children[0] && j[0].data.children[0].data;
  if (!post) throw new Error('Reddit returned HTTP ' + r.status + (readCookieJar('reddit.com').reddit_session ? '' : ' (no reddit_session cookie)'));
  if (post.crosspost_parent_list && post.crosspost_parent_list[0]) post = post.crosspost_parent_list[0];

  const media = [];
  const add = (options) => options.length && media.push({ type: 'video', options });
  const rv = (post.secure_media && post.secure_media.reddit_video) || (post.media && post.media.reddit_video);
  const link = String(post.url_overridden_by_dest || post.url || '');
  const redgifs = link.match(/redgifs\.com\/(?:watch|ifr)\/([a-z]+)/i);
  const img = post.preview && post.preview.images && post.preview.images[0];

  if (rv) add(await redditVideo(rv));
  else if (post.media_metadata) {
    const order = post.gallery_data ? post.gallery_data.items.map((x) => x.media_id) : Object.keys(post.media_metadata);
    for (const key of order) {
      const m = post.media_metadata[key];
      if (m && m.e === 'AnimatedImage' && m.s) add(gifOptions(m.s.gif, m.s.mp4, m.s.x, m.s.y));
      else if (m && m.e === 'RedditVideo' && m.dashUrl) add(await redditVideo({ dash_url: m.dashUrl, fallback_url: m.dashUrl, is_gif: m.isGif }));
    }
  } else if (redgifs) {
    try {
      add(await redgifsOptions(redgifs[1]));
    } catch (e) {
      console.warn('[reddit] ' + e.message);
    }
  } else if (/^https:\/\/i\.imgur\.com\/\w+\.gifv?$/i.test(link)) {
    add(gifOptions(/\.gif$/i.test(link) ? link : null, link.replace(/\.gifv?$/i, '.mp4')));
  } else if (/\.gif(\?|$)/i.test(link)) {
    const v = img && img.variants && img.variants.mp4 && img.variants.mp4.source;
    add(gifOptions(link, v && v.url, img && img.source.width, img && img.source.height));
  }
  // Bản xem trước video do Reddit tạo cho link ngoài
  if (!media.length && post.preview && post.preview.reddit_video_preview) add(await redditVideo(post.preview.reddit_video_preview));

  if (!media.length) throw new UserError('No video or GIF found in this Reddit post.');
  const small = img && ((img.resolutions || []).find((r) => r.width >= 320) || img.source);
  const thumb = small ? decodeHtml(small.url) : /^https:/.test(post.thumbnail || '') ? post.thumbnail : null;
  for (const m of media) m.thumb = m.thumb || thumb;
  return { author: post.author || '', title: post.title || '', media };
}

const NO_PHOTO = 'No video found in this post. Photo downloads are only supported for Instagram.';

// Mỗi nguồn có nhãn [tên hiển thị, hàm] để báo tiến trình cho người dùng
const PROVIDERS = {
  x: [['FxTwitter', viaFx], ['VxTwitter', viaVx], ['yt-dlp', (u) => viaYtdlp(u, 'x')]],
  tiktok: [['yt-dlp', viaTiktok]],
  instagram: [['Instagram API', viaIgApi], ['yt-dlp', (u) => viaYtdlp(u, 'instagram')], ['Instagram embed page', viaIgEmbed]],
  reddit: [['Reddit API', viaReddit], ['yt-dlp', (u) => viaYtdlp(u, 'reddit')]],
  facebook: [
    // yt-dlp không hỗ trợ story Facebook nên bỏ qua để khỏi in cảnh báo vô ích
    ['yt-dlp', (u) => (/\/stories\//.test(u) ? Promise.reject(new Error('story: use the page reader')) : viaYtdlp(u, 'facebook'))],
    ['Facebook page', viaFbPage],
    ['Open Graph tags', (u) => (/\/stories\//.test(u) ? Promise.reject(new Error('story: no Open Graph data')) : viaOg(u))],
  ],
};

const HINTS = {
  reddit: 'Could not get media from this Reddit post. It may be deleted or private, or Reddit is blocking the server. Please try again later.',
  instagram:
    'Could not get the media. Please check that the post is public and try again.',
  facebook:
    'Could not get the media. Please check that the post is public and try again.',
  x: 'Could not get media from this post. It may be deleted, private, or age-restricted (X hides such media from visitors who are not logged in).',
  tiktok: 'Could not get media from this video. Check the link and try again in a few minutes.',
};

/* ------------------------------------------------------------------ */
/* Kiểm tra link phải trỏ tới MỘT bài đăng cụ thể                      */
/* (từ chối link tài khoản, trang cá nhân, tên miền trần, tab video…)  */
/* ------------------------------------------------------------------ */

const POST_EXAMPLES = {
  reddit: 'https://www.reddit.com/r/<subreddit>/comments/<id>/… (or a share link …/s/<code>)',
  x: 'https://x.com/<username>/status/<number>',
  tiktok: 'https://www.tiktok.com/@<username>/video/<number> (or a short link like vm.tiktok.com/…)',
  instagram: 'https://www.instagram.com/p/<code>/ or https://www.instagram.com/reel/<code>/',
  facebook: 'https://www.facebook.com/<page>/posts/<number>, …/videos/<number>, …/reel/<number> or https://fb.watch/<code>',
};

function isPostUrl(u, platform) {
  const host = u.hostname.toLowerCase();
  const p = u.pathname.replace(/\/+$/, ''); // bỏ dấu / ở cuối
  const q = u.searchParams;

  switch (platform) {
    case 'reddit':
      if (host === 'i.redd.it') return /\.gif$/i.test(p);
      if (host === 'redd.it' || host === 'v.redd.it') return /^\/[a-z0-9]+/i.test(p);
      return /\/(?:comments|gallery)\/[a-z0-9]+/i.test(p) || /^\/(?:r|u|user)\/[^/]+\/s\/\w+/.test(p);

    case 'x':
      return /\/status(?:es)?\/\d+/.test(p);

    case 'tiktok':
      if (/^(vm|vt)\./.test(host)) return /^\/[\w-]{4,}$/.test(p); // link rút gọn
      return (
        /^\/@[^/]+\/(?:video|photo)\/\d+/.test(p) ||
        /^\/t\/[\w-]+/.test(p) ||
        /^\/v\/\d+/.test(p) ||
        /^\/embed\/(?:v2\/)?\d+/.test(p)
      );

    case 'instagram':
      // /p/<mã>, /reel/<mã>, /reels/<mã>, /tv/<mã>, /<user>/p/<mã>, /share/p|reel/<mã>, /stories/<user>/<số>
      return (
        /^\/(?:[\w.]+\/)?(?:p|reels?|tv)\/(?!audio(?:\/|$))[\w-]+/.test(p) ||
        /^\/stories\/[\w.]+\/\d+/.test(p)
      );

    case 'facebook':
      if (host === 'fb.watch' || host.endsWith('.fb.watch')) return /^\/[\w-]+/.test(p);
      if (/^\/(?:watch(?:\/live)?|video\.php)$/.test(p)) return !!q.get('v');
      if (/^\/(?:photo|photo\.php)$/.test(p)) return !!q.get('fbid');
      if (/^\/(?:permalink|story)\.php$/.test(p)) return !!q.get('story_fbid');
      return (
        /\/(?:posts|videos|photos|permalink|reels?)\/[^/]+/.test(p) ||
        /^\/share\/[pvr]\/[^/]+/.test(p) ||
        /^\/stories\/\d+(?:\/[^/]+)?$/.test(p) || // /stories/<id> hoặc /stories/<id>/<mã story>
        /^\/stories\/[^/]+\/[^/]+/.test(p)
      );
  }
  return false;
}

function assertPostUrl(u, platform) {
  if (isPostUrl(u, platform)) return;
  const isRoot = !u.pathname.replace(/\//g, '');
  throw new UserError(
    (isRoot
      ? 'You pasted only a domain, not a post. '
      : 'This link points to an account or page, not to a specific post. ') +
      'Please paste the link of the exact post, for example: ' + POST_EXAMPLES[platform]
  );
}

async function resolveUrl(raw, emit = () => {}) {
  // begin('...') phát sự kiện bắt đầu một tác vụ và trả về hàm kết thúc (ok = true/false)
  let seq = 0;
  const begin = (text) => {
    const id = ++seq;
    emit({ t: 'start', id, text });
    const end = (ok) => emit({ t: 'end', id, ok });
    end.progress = (p) => emit({ t: 'progress', id, ...p });
    return end;
  };

  const endCheck = begin('Checking link');
  let u, platform;
  try {
    const m = String(raw || '').match(/https?:\/\/[^\s<>"']+/i);
    if (!m) throw new UserError('Please paste a link that starts with http:// or https://');
    try {
      u = new URL(m[0].replace(/[),.;]+$/, ''));
    } catch {
      throw new UserError('Invalid link.');
    }
    platform = detectPlatform(u);
    if (!platform) throw new UserError('Only links from Facebook, Instagram, TikTok, X and Reddit are supported.');
    assertPostUrl(u, platform); // bắt buộc là link bài đăng cụ thể, không nhận link tài khoản/tên miền
  } catch (e) {
    endCheck(false);
    throw e;
  }
  endCheck(true);

  let lastUserError = null;
  let missingYtdlp = false;
  const endStep = begin('Reading the post');
  for (const [label, provider] of PROVIDERS[platform]) {
    try {
      const r = await provider(u.toString());
      // Chỉ Instagram hỗ trợ tải ảnh; nền tảng khác chỉ giữ video
      if (platform !== 'instagram' && r && r.media && r.media.length) {
        r.media = r.media.filter((m) => m.type !== 'photo');
        if (!r.media.length) throw new UserError(NO_PHOTO);
      }
      if (r && r.media && r.media.length) {
        endStep(true);
        if (r.media.some((m) => m.type === 'video')) {
          const endMeasure = begin('Checking video sizes, please wait');
          await describeVideos(r, endMeasure.progress);
          endMeasure(true);
        }
        return finalize(platform, r);
      }
    } catch (e) {
      console.warn(`[${platform}] ${label}: ${e.message}`);
      if (e instanceof UserError) lastUserError = e;
      if (e.missing) missingYtdlp = true;
    }
  }
  endStep(false);
  if (!lastUserError && missingYtdlp && (platform === 'tiktok' || platform === 'instagram' || platform === 'facebook')) {
    throw new UserError('This platform is temporarily unavailable. Please try again later.');
  }
  throw lastUserError || new UserError(HINTS[platform]);
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const hits = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of hits) {
    const f = arr.filter((t) => now - t < 600000);
    f.length ? hits.set(ip, f) : hits.delete(ip);
  }
}, 10 * 60 * 1000).unref();

function allow(key, max) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 600000);
  if (arr.length >= max) return false;
  arr.push(now);
  hits.set(key, arr);
  return true;
}

const TOO_FAST = 'You are going too fast, please try again in a few minutes.';

function rateLimit(req, res, next) {
  if (!allow(req.ip, 30)) return res.status(429).json({ error: TOO_FAST });
  next();
}

// Giới hạn riêng cho tải file: 60 lượt / 10 phút mỗi IP
app.use('/api/file', (req, res, next) => {
  if (!allow('file:' + req.ip, 60)) return res.status(429).send(TOO_FAST);
  next();
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, media: !!ytdlpVersion, merge: ffmpegOk, cookies: !!COOKIE_FILE });
});

app.post('/api/resolve', rateLimit, async (req, res) => {
  // ?stream=1: trả về từng dòng JSON (NDJSON) để trình duyệt hiện các tác vụ đang xử lý
  const stream = req.query.stream === '1';
  const send = (o) => {
    if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(o) + '\n');
  };
  if (stream) {
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no'); // tắt buffer của proxy (Render/nginx)
    res.flushHeaders();
  }
  try {
    const data = await resolveUrl(req.body && req.body.url, stream ? send : undefined);
    if (stream) {
      send({ t: 'result', data });
      res.end();
    } else {
      res.json(data);
    }
  } catch (e) {
    const status = e instanceof UserError ? 422 : 500;
    if (status === 500) console.warn('[resolve] ' + e.message);
    const error = status === 422 ? e.message : 'Something went wrong. Please try again.';
    if (stream) {
      send({ t: 'error', error });
      res.end();
    } else {
      res.status(status).json({ error });
    }
  }
});

// Dự phòng khi CDN không cho trình duyệt tải ảnh bìa trực tiếp
app.get('/api/thumb/:id', async (req, res) => {
  const it = store.get(req.params.id);
  if (!it || !it.thumbUrl || it.exp < Date.now()) return res.sendStatus(404);
  try {
    await assertPublicHost(it.thumbUrl);
    const up = await fetch(it.thumbUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
    const type = up.headers.get('content-type') || '';
    if (!up.ok || !type.startsWith('image/') || Number(up.headers.get('content-length')) > 2e6) return res.sendStatus(502);
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(await up.arrayBuffer()));
  } catch {
    if (!res.headersSent) res.sendStatus(502);
  }
});

// --- Ghép hình + tiếng bằng ffmpeg (copy luồng, không mã hoá lại hình) ----
const merging = new Map();
let activeMerges = 0;

function ffHeaders(h) {
  const all = { 'User-Agent': UA, ...(h || {}) };
  return Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('');
}

// onProgress nhận 0–99 dựa trên thời lượng video mà ffmpeg in ra
function runFfmpeg(m, out, onProgress) {
  const args = [
    '-y', '-hide_banner', '-nostats', '-progress', 'pipe:1',
    '-headers', ffHeaders(m.vh), '-i', m.video,
    '-headers', ffHeaders(m.ah), '-i', m.audio,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', m.aacCopy ? 'copy' : 'aac',
    '-movflags', '+faststart',
    out,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 240000);
    let duration = 0;
    let errTail = '';
    child.stderr.on('data', (d) => {
      errTail = (errTail + d).slice(-4000);
      const t = !duration && errTail.match(/Duration: (\d+):(\d+):([\d.]+)/);
      if (t) duration = t[1] * 3600 + t[2] * 60 + Number(t[3]);
    });
    child.stdout.on('data', (d) => {
      const all = [...String(d).matchAll(/out_time_us=(\d+)/g)];
      if (all.length && duration) onProgress(Math.min(99, Math.round(all[all.length - 1][1] / 1e4 / duration)));
    });
    const fail = (msg) => {
      clearTimeout(timer);
      fs.unlink(out, () => {});
      reject(new Error('ffmpeg: ' + String(msg).slice(0, 200)));
    };
    child.on('error', (e) => fail(e.message));
    child.on('close', (code) => {
      if (code !== 0) return fail(errTail.trim().split('\n').pop() || 'failed');
      clearTimeout(timer);
      resolve(out);
    });
  });
}

const BUSY = 'The server is merging another video, please try again in a few seconds.';

function ensureMerged(id, it) {
  if (it.mergedPath && fs.existsSync(it.mergedPath)) return Promise.resolve(it.mergedPath);
  if (merging.has(id)) return merging.get(id);
  if (activeMerges >= 2) return Promise.reject(new Error(BUSY));
  activeMerges++;
  it.pct = 0;
  const out = path.join(MERGE_DIR, id + '.mp4');
  const job = (async () => {
    await assertPublicHost(it.merge.video);
    await assertPublicHost(it.merge.audio);
    it.mergedPath = await withSlot(() => runFfmpeg(it.merge, out, (p) => { it.pct = p; }));
    it.mergedAt = Date.now();
    return it.mergedPath;
  })().finally(() => {
    activeMerges--;
    merging.delete(id);
  });
  merging.set(id, job);
  return job;
}

// Trang web hỏi liên tục để hiện tiến trình ghép; lần hỏi đầu tiên sẽ bắt đầu ghép
app.get('/api/prepare/:id', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { id } = req.params;
  const it = store.get(id);
  if (!it || it.exp < Date.now()) {
    return res.status(404).json({ error: 'This download link has expired, please fetch the post again.' });
  }
  if (!it.merge || (it.mergedPath && fs.existsSync(it.mergedPath))) return res.json({ ready: true, pct: 100 });
  if (it.mergeError) {
    const error = it.mergeError;
    delete it.mergeError; // lần bấm sau sẽ thử lại
    return res.status(502).json({ error });
  }
  if (!merging.has(id)) {
    if (activeMerges >= 2) return res.json({ ready: false, queued: true, pct: 0 });
    if (!allow('merge:' + req.ip, 30)) return res.status(429).json({ error: TOO_FAST });
    ensureMerged(id, it).catch((e) => {
      console.warn('[merge] ' + e.message);
      it.mergeError = e.message === BUSY ? BUSY : 'Could not prepare the video. Please try again.';
    });
  }
  res.json({ ready: false, pct: it.pct || 0 });
});

app.get('/api/file/:id', async (req, res, next) => {
  const it = store.get(req.params.id);
  if (!it || !it.merge || it.exp < Date.now()) return next();
  try {
    const file = await ensureMerged(req.params.id, it);
    it.mergedAt = Date.now();
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${it.filename}"`);
    res.sendFile(file);
  } catch (e) {
    console.warn('[merge] ' + e.message);
    if (!res.headersSent) res.status(502).send('Could not prepare the video. Please try again.');
  }
});

async function streamViaYtdlp(postUrl, it, req, res) {
  const release = await acquireSlot();
  if (res.destroyed) return release(); // người dùng đã huỷ trong lúc chờ
  // tải đúng bản người dùng chọn; nếu mã định dạng đã đổi thì lấy bản cùng kích thước
  const sz = it.ytdlpSize;
  const format = [it.ytdlpFormat, sz && `best[width=${sz.width}][height=${sz.height}]`, 'best[ext=mp4]', 'best']
    .filter(Boolean)
    .join('/');
  const args = ['-o', '-', '--no-warnings', '--quiet', '--no-part', '-f', format, '--', postUrl];
  const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let errText = '';
  let started = false;
  child.stderr.on('data', (d) => { errText += d; });
  child.on('error', (e) => {
    console.warn('[ytdlp-stream] ' + e.message);
    if (!res.headersSent) res.status(502).send('Could not download the file. Please try again.');
  });
  child.stdout.once('data', (chunk) => {
    started = true;
    res.status(200);
    res.setHeader('Content-Type', MIME_BY_EXT[it.ext] || 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${it.filename}"`);
    res.write(chunk);
    child.stdout.pipe(res);
  });
  child.on('close', (code) => {
    release();
    if (code !== 0 && !started) {
      console.warn('[ytdlp-stream] ' + errText.slice(-300));
      if (!res.headersSent) res.status(502).send('Could not download the file. Please try again.');
    }
  });
  res.on('close', () => {
    child.stdout.destroy();
    child.kill('SIGKILL');
  });
}

app.get('/api/file/:id', (req, res, next) => {
  const it = store.get(req.params.id);
  if (!it || !it.ytdlp || it.exp < Date.now()) return next();
  streamViaYtdlp(it.ytdlp, it, req, res);
});

app.get('/api/file/:id', async (req, res) => {
  const it = store.get(req.params.id);
  if (!it || it.exp < Date.now()) {
    return res.status(404).send('This download link has expired, please fetch the post again.');
  }
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  try {
    await assertPublicHost(it.url);
    const headers = { 'User-Agent': UA, 'Accept-Encoding': 'identity', ...it.headers };
    if (req.headers.range) headers.Range = req.headers.range;

    const up = await fetch(it.url, { headers, redirect: 'follow', signal: ac.signal });
    if (!up.ok && up.status !== 206) {
      console.warn('[file] upstream ' + up.status + ' from ' + new URL(it.url).hostname);
      return res.status(502).send('The media source returned error ' + up.status + '.');
    }

    res.status(up.status);
    for (const k of ['content-length', 'content-range', 'accept-ranges']) {
      const v = up.headers.get(k);
      if (v) res.setHeader(k, v);
    }
    let type = up.headers.get('content-type') || '';
    if (!type || /octet-stream/i.test(type)) type = MIME_BY_EXT[it.ext] || 'application/octet-stream';
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', `attachment; filename="${it.filename}"`);
    res.setHeader('Cache-Control', 'private, max-age=3600');

    if (!up.body) return res.end();
    Readable.fromWeb(up.body)
      .on('error', () => res.destroy())
      .pipe(res);
  } catch (e) {
    const cause = e.cause ? (e.cause.code || e.cause.message) : '';
    console.warn('[file] ' + e.message + (cause ? ' (' + cause + ')' : '') + ' ' + (it.url ? new URL(it.url).hostname : ''));
    if (!res.headersSent) res.status(502).send('Could not download the file. Please try again.');
    else res.destroy();
  }
});

app.listen(PORT, () => console.log(`Media Saver running at http://localhost:${PORT}`));
