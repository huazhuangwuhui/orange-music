/* 下载管理：流式下载音源到本地，进度追踪，元数据写入 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const netease = require('./netease-core');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');
const DL_DIR = path.join(DATA_DIR, 'downloads');
const STATE_FILE = path.join(DATA_DIR, 'downloads.json');
try { fs.mkdirSync(DL_DIR, { recursive: true }); } catch (e) {}

let tasks = [];
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (Array.isArray(saved)) tasks = saved;
} catch (e) {}
let cancelled = {};

function persist() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(tasks, null, 2), 'utf8'); } catch (e) {}
}
function safeName(s) { return String(s || '未命名').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80); }
function findTask(id) { return tasks.find(t => t.id === id); }
function sendJSON(res, obj, status = 200) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(b);
}

async function resolveUrl(song) {
  const src = song.source || (String(song.id || '').startsWith('nc-') ? 'netease' : 'bili');
  if (src === 'netease') {
    const r = await netease.songUrl(song.id, song.level || 'exhigh');
    if (r.code !== 0) throw new Error(r.message);
    return { url: r.url, referer: 'https://music.163.com/', quality: r.quality };
  }
  const bili = require('./bili-core');
  // 直接调用 B 站接口（避免循环依赖，用原生请求）
  const info = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + song.id, { headers: { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' } }).then(r => r.json());
  const cid = song.cid || (info.data && info.data.cid);
  if (!cid) throw new Error('视频信息获取失败');
  const r = await fetch('https://api.bilibili.com/x/player/playurl?bvid=' + song.id + '&cid=' + cid + '&qn=80&fnval=16&fnver=0&fourk=1', { headers: { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' } }).then(x => x.json());
  const audio = r.data && r.data.dash && r.data.dash.audio;
  if (!audio || !audio.length) throw new Error('该视频没有可用音频流');
  const best = audio.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
  return { url: best.baseUrl, referer: 'https://www.bilibili.com/', quality: Math.round((best.bandwidth || 0) / 1000) + ' kbps' };
}

async function startDownload(song) {
  const id = crypto.randomBytes(8).toString('hex');
  const task = {
    id, songId: song.id, title: song.title, author: song.author,
    source: song.source || (String(song.id).startsWith('nc-') ? 'netease' : 'bili'),
    pic: song.pic || '', status: 'preparing', progress: 0, bytes: 0, total: 0,
    file: '', error: '', at: Date.now()
  };
  tasks.unshift(task); persist();
  (async () => {
    try {
      const r = await resolveUrl(song);
      task.status = 'downloading'; persist();
      const ext = r.url.includes('.flac') ? 'flac' : 'm4a';
      const name = safeName(song.title) + ' - ' + safeName(song.author || '未知') + '.' + ext;
      const file = path.join(DL_DIR, name);
      const headers = { 'User-Agent': UA, 'Referer': r.referer };
      const resp = await fetch(r.url, { headers });
      if (!resp.ok) throw new Error('音源请求失败 ' + resp.status);
      const total = Number(resp.headers.get('content-length') || 0);
      task.total = total; task.quality = r.quality; persist();
      const chunks = [];
      let received = 0;
      for await (const chunk of resp.body) {
        if (cancelled[id]) { task.status = 'cancelled'; persist(); delete cancelled[id]; return; }
        chunks.push(chunk); received += chunk.length;
        task.bytes = received;
        task.progress = total ? Math.min(100, Math.round(received / total * 100)) : Math.min(99, Math.round(received / 1024 / 1024));
        if (received % (512 * 1024) < chunk.length) persist();
      }
      fs.writeFileSync(file, Buffer.concat(chunks));
      const meta = { title: song.title, author: song.author, source: task.source, id: song.id, quality: r.quality, downloadedAt: new Date().toISOString() };
      fs.writeFileSync(path.join(DL_DIR, safeName(song.title) + ' - ' + safeName(song.author || '未知') + '.json'), JSON.stringify(meta, null, 2), 'utf8');
      task.file = file; task.status = 'done'; task.progress = 100; persist();
    } catch (e) {
      task.status = 'error'; task.error = e.message || '下载失败'; persist();
    }
  })();
  return task;
}

async function handle(p, u, req, res, sendJSON2, audioTokens) {
  if (p === '/api/dl/list') return sendJSON2({ code: 0, list: tasks });
  if (p === '/api/dl/start' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    return new Promise(resolve => req.on('end', async () => {
      try { const song = JSON.parse(body); const t = await startDownload(song); sendJSON2({ code: 0, task: t }); }
      catch (e) { sendJSON2({ code: -1, message: e.message }); }
      resolve();
    }));
  }
  if (p === '/api/dl/cancel') { cancelled[u.searchParams.get('id')] = true; return sendJSON2({ code: 0 }); }
  if (p === '/api/dl/remove') {
    const id = u.searchParams.get('id');
    const t = findTask(id);
    if (t && t.file) { try { fs.unlinkSync(t.file); } catch (e) {} }
    tasks = tasks.filter(x => x.id !== id); persist();
    return sendJSON2({ code: 0 });
  }
  if (p === '/api/dl/file') {
    const id = u.searchParams.get('id');
    const t = findTask(id);
    if (!t || !t.file || !fs.existsSync(t.file)) { res.writeHead(404); res.end('文件不存在'); return true; }
    const stat = fs.statSync(t.file);
    const range = req.headers.range;
    const headers = { 'Content-Type': 'audio/mp4', 'Accept-Ranges': 'bytes' };
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = m ? Number(m[1]) : 0, end = m && m[2] ? Number(m[2]) : stat.size - 1;
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      fs.createReadStream(t.file, { start, end }).pipe(res);
    } else {
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      fs.createReadStream(t.file).pipe(res);
    }
    return true;
  }
  return false;
}

module.exports = { handle, startDownload };
