'use strict';
// Strategy video storage: uploads from the admin, and Kick clips downloaded once and kept here,
// so the page never depends on Kick (or CORS) to play the demo.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment',
  '.aac': 'audio/aac', '.mp4a': 'audio/mp4', '.jpg': 'image/jpeg', '.webp': 'image/webp',
};
const UP_EXT = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-m4v': '.m4v' };
const MAX_UPLOAD = 95 * 1024 * 1024; // Cloudflare's free plan stops uploads at 100 MB
const MAX_CLIP = 150 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';


// ---- "fast start": move the MP4 index (moov) in front of the video data (mdat) ----
// Phones (iPhones especially) won't start a video until they have the index. Phone recordings
// usually put it at the end, so the video sits there instead of autoplaying. This only reorders
// the file and fixes the chunk offsets; nothing is re-encoded.
function atoms(buf, start, end) {
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(o + 8)); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) break;
    out.push({ type, o, size, hdr });
    o += size;
  }
  return out;
}
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'udta']);
function shiftOffsets(buf, start, end, by) {
  for (const a of atoms(buf, start, end)) {
    if (CONTAINERS.has(a.type)) shiftOffsets(buf, a.o + a.hdr, a.o + a.size, by);
    else if (a.type === 'stco') {
      const n = buf.readUInt32BE(a.o + 12);
      for (let i = 0; i < n; i++) { const at = a.o + 16 + i * 4; const v = buf.readUInt32BE(at) + by; if (v > 0xffffffff) throw new Error('offset too large'); buf.writeUInt32BE(v, at); }
    } else if (a.type === 'co64') {
      const n = buf.readUInt32BE(a.o + 12);
      for (let i = 0; i < n; i++) { const at = a.o + 16 + i * 8; buf.writeBigUInt64BE(buf.readBigUInt64BE(at) + BigInt(by), at); }
    }
  }
}
// Returns true if the file was rewritten.
function fastStart(file) {
  if (!/\.(mp4|m4v|mov)$/i.test(file)) return false;
  const buf = fs.readFileSync(file);
  const top = atoms(buf, 0, buf.length);
  const moov = top.find((a) => a.type === 'moov');
  const mdat = top.find((a) => a.type === 'mdat');
  if (!moov || !mdat || moov.o < mdat.o) return false; // already fast start (or not an MP4 we understand)
  const m = Buffer.from(buf.subarray(moov.o, moov.o + moov.size));
  shiftOffsets(m, 8, m.length, moov.size);
  const parts = [];
  let placed = false;
  for (const a of top) {
    if (a.type === 'moov') continue;
    if (!placed && a.type === 'mdat') { parts.push(m); placed = true; }
    parts.push(buf.subarray(a.o, a.o + a.size));
  }
  const tmp = file + '.fs-tmp';
  fs.writeFileSync(tmp, Buffer.concat(parts));
  fs.renameSync(tmp, file);
  return true;
}

class Media {
  constructor(dir, log) {
    this.dir = dir;
    this.log = log;
    fs.mkdirSync(path.join(dir, 'up'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'kick'), { recursive: true });
    this.busy = null;
    // Fix videos uploaded before fast start existed.
    for (const f of fs.readdirSync(path.join(dir, 'up'))) {
      try { if (fastStart(path.join(dir, 'up', f))) log('[media] fixed ' + f + ' so it starts playing right away'); }
      catch (e) { log('[media] fast start skipped for ' + f + ': ' + e.message); }
    }
  }

  // ---- serving (with Range support: iPhones won't play video without it) ----
  serve(req, res, rel) {
    const clean = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
    const file = path.join(this.dir, clean);
    if (!file.startsWith(this.dir + path.sep)) return false;
    let st;
    try { st = fs.statSync(file); } catch (_) { return false; }
    if (!st.isFile()) return false;
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': type.includes('mpegurl') ? 'no-cache' : 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
      if (start < 0) start = 0;
      if (end >= st.size) end = st.size - 1;
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return true;
      }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end(), true;
      fs.createReadStream(file, { start, end }).pipe(res);
      return true;
    }
    res.writeHead(200, { ...head, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end(), true;
    fs.createReadStream(file).pipe(res);
    return true;
  }

  // ---- upload from the admin (raw body) ----
  upload(req) {
    return new Promise((ok, bad) => {
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const ext = UP_EXT[type];
      if (!ext) return bad(Object.assign(new Error('Upload an MP4, MOV or WebM video.'), { code: 415 }));
      const len = Number(req.headers['content-length'] || 0);
      if (len > MAX_UPLOAD) return bad(Object.assign(new Error('That video is over 95 MB. Trim it or upload a shorter clip.'), { code: 413 }));
      const name = 'strategy-' + Date.now().toString(36) + ext;
      const tmp = path.join(this.dir, 'up', name + '.part');
      const out = fs.createWriteStream(tmp);
      let size = 0, failed = false;
      const fail = (e) => { if (failed) return; failed = true; out.destroy(); fs.rm(tmp, { force: true }, () => {}); bad(e); };
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_UPLOAD) { fail(Object.assign(new Error('That video is over 95 MB.'), { code: 413 })); req.destroy(); }
      });
      req.on('error', fail);
      out.on('error', fail);
      req.pipe(out);
      out.on('finish', () => {
        if (failed) return;
        if (size < 1000) return fail(Object.assign(new Error('The upload was empty. Try again.'), { code: 400 }));
        fs.renameSync(tmp, path.join(this.dir, 'up', name));
        try { if (fastStart(path.join(this.dir, 'up', name))) this.log('[media] moved video index to the front so it plays right away'); }
        catch (e) { this.log('[media] fast start skipped: ' + e.message); }
        this._prune('up', name);
        this.log('[media] uploaded ' + name + ' (' + Math.round(size / 1024) + ' KB)');
        ok('/media/up/' + name);
      });
    });
  }

  // ---- Kick clips ----
  static clipId(url) {
    const m = String(url || '').match(/clip_[A-Za-z0-9]{10,40}/);
    return m ? m[0] : null;
  }
  static isKick(url) {
    return /^https:\/\/(www\.)?kick\.com\//i.test(String(url || '')) && !!Media.clipId(url);
  }
  localClip(id) {
    const f = path.join(this.dir, 'kick', id, 'index.m3u8');
    return fs.existsSync(f) ? '/media/kick/' + id + '/index.m3u8' : null;
  }

  // Look the clip up on Kick, download one quality level, and store it here. Returns the local playlist path.
  async fetchClip(url) {
    const id = Media.clipId(url);
    if (!id) throw Object.assign(new Error('That does not look like a Kick clip link (it should contain clip_…).'), { code: 400 });
    const have = this.localClip(id);
    if (have) return have;
    if (this.busy) return this.busy;
    this.busy = this._download(id).finally(() => { this.busy = null; });
    return this.busy;
  }

  async _get(url, type) {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: type === 'json' ? 'application/json' : '*/*', Referer: 'https://kick.com/' }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (type === 'json') return r.json();
    if (type === 'text') return r.text();
    return Buffer.from(await r.arrayBuffer());
  }

  async _download(id) {
    let src = null;
    try {
      const j = await this._get('https://kick.com/api/v2/clips/' + id, 'json');
      const c = (j && (j.clip || j.data || j)) || {};
      src = c.video_url || c.clip_url || null;
    } catch (e) {
      throw Object.assign(new Error('Kick did not let the server look up this clip (' + e.message + '). Download the clip on Kick and upload it instead.'), { code: 502 });
    }
    if (!src) throw Object.assign(new Error('Kick returned no video for this clip. Is it public?'), { code: 502 });
    const dir = path.join(this.dir, 'kick', id);
    const tmp = dir + '.part-' + crypto.randomBytes(3).toString('hex');
    fs.mkdirSync(tmp, { recursive: true });
    try {
      if (/\.mp4(\?|$)/i.test(src)) {
        const buf = await this._get(src);
        if (buf.length > MAX_CLIP) throw new Error('clip too large');
        fs.writeFileSync(path.join(tmp, 'clip.mp4'), buf);
        fs.writeFileSync(path.join(tmp, 'index.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:600\n#EXTINF:600,\nclip.mp4\n#EXT-X-ENDLIST\n');
      } else {
        await this._hls(src, tmp);
      }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(tmp, dir);
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw Object.assign(new Error('Could not download the Kick clip (' + e.message + '). Download it on Kick and upload it instead.'), { code: 502 });
    }
    this._prune('kick', id);
    this.log('[media] saved Kick clip ' + id);
    return '/media/kick/' + id + '/index.m3u8';
  }

  // Copy one HLS rendition: pick ~720p from a master playlist, then every segment (and init map).
  async _hls(src, out) {
    let url = src;
    let text = await this._get(url, 'text');
    if (/#EXT-X-STREAM-INF/.test(text)) {
      const lines = text.split(/\r?\n/);
      const vars = [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
        const bw = Number((lines[i].match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
        const h = Number((lines[i].match(/RESOLUTION=\d+x(\d+)/) || [])[1] || 0);
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].startsWith('#'))) j++;
        if (lines[j]) vars.push({ bw, h, uri: lines[j].trim() });
      }
      if (!vars.length) throw new Error('empty playlist');
      vars.sort((a, b) => Math.abs((a.h || 720) - 720) - Math.abs((b.h || 720) - 720) || b.bw - a.bw);
      url = new URL(vars[0].uri, url).href;
      text = await this._get(url, 'text');
    }
    const lines = text.split(/\r?\n/);
    let n = 0, total = 0;
    const outLines = [];
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('#EXT-X-MAP')) {
        const m = t.match(/URI="([^"]+)"/);
        if (m) {
          const buf = await this._get(new URL(m[1], url).href);
          const name = 'init' + (path.extname(new URL(m[1], url).pathname) || '.mp4');
          fs.writeFileSync(path.join(out, name), buf);
          total += buf.length;
          outLines.push(t.replace(m[1], name));
          continue;
        }
      }
      if (t && !t.startsWith('#')) {
        if (++n > 400) throw new Error('clip too long');
        const abs = new URL(t, url);
        const name = 's' + String(n).padStart(4, '0') + (path.extname(abs.pathname) || '.ts');
        const buf = await this._get(abs.href);
        total += buf.length;
        if (total > MAX_CLIP) throw new Error('clip too large');
        fs.writeFileSync(path.join(out, name), buf);
        outLines.push(name);
        continue;
      }
      if (t.startsWith('#EXT-X-KEY')) throw new Error('clip is encrypted');
      outLines.push(line);
    }
    if (!n) throw new Error('no video segments');
    if (!outLines.some((l) => l.startsWith('#EXT-X-ENDLIST'))) outLines.push('#EXT-X-ENDLIST');
    fs.writeFileSync(path.join(out, 'index.m3u8'), outLines.join('\n'));
  }

  // Keep the new item plus the one before it (that one may still be live until Alex publishes).
  _prune(sub, keep) {
    const d = path.join(this.dir, sub);
    const old = fs.readdirSync(d)
      .filter((f) => f !== keep && !f.includes('.part'))
      .map((f) => ({ f, t: fs.statSync(path.join(d, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const x of old.slice(1)) fs.rmSync(path.join(d, x.f), { recursive: true, force: true });
  }
}

module.exports = { Media, fastStart };
