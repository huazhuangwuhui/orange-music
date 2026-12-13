/* 网易云音乐接口层：weapi 加密、扫码登录、搜索、歌单、播放地址、歌词（LRC/YRC/TTML） */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) {}
const qq = require('./qq-core');   // QQ 音乐：网易云无版权的曲目（如周杰伦）从这里取歌词

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');
const COOKIE_FILE = path.join(DATA_DIR, 'netease-cookies.json');
const BASE = 'https://music.163.com';
const IFACE = 'https://interface.music.163.com';
const PUB_KEY = '010001';
const MODULUS = '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';

let cookies = {};
let profile = null;
let qrState = null;

function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {} }
function readJSON(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJSON(f, o) { try { ensureDir(); fs.writeFileSync(f, JSON.stringify(o, null, 2), 'utf8'); } catch (e) {} }
cookies = readJSON(COOKIE_FILE, {});

function cookieHeader() { return Object.keys(cookies).map(k => k + '=' + cookies[k]).join('; '); }
function isLogged() { return !!(cookies.MUSIC_U || cookies.MUSIC_R_T || cookies.__csrf); }
function setCookies(headers, body) {
  let changed = false;
  const put = (k, v) => { if (k && v != null && String(v) !== '') { cookies[k.trim()] = String(v).trim(); changed = true; } };
  if (headers && typeof headers.getSetCookie === 'function') {
    headers.getSetCookie().forEach(line => {
      const pair = String(line).split(';')[0], i = pair.indexOf('=');
      if (i > 0) put(pair.slice(0, i), pair.slice(i + 1));
    });
  } else if (headers && typeof headers.get === 'function') {
    const single = headers.get('set-cookie');
    if (single) String(single).split(/,(?=\s*[^;,]+=)/).forEach(line => {
      const pair = String(line).split(';')[0], i = pair.indexOf('=');
      if (i > 0) put(pair.slice(0, i), pair.slice(i + 1));
    });
  }
  // body 可能是 JSON 字符串里的 cookie 字段，也可能是 302 的 location URL
  if (body && typeof body === 'string') {
    try {
      const u = new URL(body, 'https://music.163.com');
      u.searchParams.forEach((v, k) => { if (/^(MUSIC_U|MUSIC_R_T|MUSIC_A|__csrf)$/.test(k)) put(k, v); });
      // location 形如 https://music.163.com/#/login?... 里的 MUSIC_U
      const m = String(body).match(/[?&](MUSIC_U|MUSIC_R_T|MUSIC_A|__csrf)=([^&#;]+)/g);
      if (m) m.forEach(seg => { const kv = seg.replace(/^[?&]/, '').split('='); put(kv[0], decodeURIComponent(kv[1] || '')); });
    } catch (e) {}
  }
  if (changed) writeJSON(COOKIE_FILE, cookies);
}

/* weapi 加密（已实测可用） */
function aes(text, key, iv) {
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}
function rsa(text) {
  const reversed = text.split('').reverse().join('');
  let m = BigInt('0x' + Buffer.from(reversed).toString('hex'));
  let e = BigInt('0x' + PUB_KEY); const n = BigInt('0x' + MODULUS);
  let r = 1n, b = m % n;
  while (e > 0n) { if (e & 1n) r = (r * b) % n; b = (b * b) % n; e >>= 1n; }
  return r.toString(16).padStart(256, '0');
}
function weapi(data) {
  const secret = crypto.randomBytes(8).toString('hex');
  const p1 = aes(JSON.stringify(data), '0CoJUm6Qyw8W8jud', '0102030405060708');
  const params = aes(p1, secret, '0102030405060708');
  return 'params=' + encodeURIComponent(params) + '&encSecKey=' + rsa(secret);
}
async function request(url, opts = {}) {
  const headers = Object.assign({
    'User-Agent': UA, 'Referer': 'https://music.163.com/',
    'Content-Type': 'application/x-www-form-urlencoded'
  }, opts.headers || {});
  const ck = cookieHeader();
  if (ck) headers.Cookie = ck;
  const r = await fetch(url, { method: opts.method || 'GET', headers, body: opts.body, redirect: 'manual' });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (e) { body = { code: -1, message: '响应不是 JSON', raw: text.slice(0, 120) }; }
  return { body, resp: r, text };
}
async function weapiPost(endpoint, data) {
  const r = await request(BASE + endpoint, { method: 'POST', body: weapi(Object.assign({ csrf_token: cookies.__csrf || '' }, data)) });
  return r.body;
}

/* ---------- 凭证导入 / 浏览器登录 ---------- */
const KEEP_COOKIES = ['MUSIC_U', 'MUSIC_R_T', 'MUSIC_A', '__csrf', 'NMTID', '_ntes_nuid', '__remember_me', '_iuqxldmzr_'];

function importCookies(obj) {
  if (!obj) return false;
  KEEP_COOKIES.forEach(k => { if (obj[k]) cookies[k] = String(obj[k]).trim(); });
  if (cookies.MUSIC_U || cookies.MUSIC_R_T) writeJSON(COOKIE_FILE, cookies);
  return isLogged();
}

// 桌面端注入：打开真实 Chromium 窗口让用户登录，登录后把 cookie 交回来
let browserLoginHandler = null;
function setBrowserLogin(fn) { browserLoginHandler = fn; }

async function browserLogin() {
  if (!browserLoginHandler) {
    return { ok: false, message: '浏览器登录仅在桌面版可用；网页版请使用「粘贴 Cookie」' };
  }
  let r;
  try { r = await browserLoginHandler(); } catch (e) { return { ok: false, message: '打开登录窗口失败：' + e.message }; }
  if (r && r.ok && r.cookies) {
    importCookies(r.cookies);
    await getProfile(true);
    if (isLogged()) return { ok: true, logged: true, profile: profile || { name: '网易云用户' } };
    return { ok: false, message: r.hint || '已读取到 Cookie，但未包含登录凭证 MUSIC_U，请确认是否登录成功' };
  }
  return { ok: false, cancelled: true, message: (r && r.message) || '登录窗口已关闭，未获取到登录凭证' };
}

/* ---------- 扫码登录 ---------- */
// 后台浏览器桥：界面只显示二维码，真正的登录由隐藏的 Chromium 窗口完成
let scanBridge = null;
function setScanBridge(b) { scanBridge = b; }

async function qrGenerate() {
  // 先用后台浏览器（真实指纹）去拿 key，再交给界面出二维码
  let key = '';
  if (scanBridge && scanBridge.unikey) {
    try {
      const b = await scanBridge.unikey();
      if (b && b.ok && b.key) key = b.key;
    } catch (e) {}
  }
  if (!key) {
    const r = await request(IFACE + '/api/login/qrcode/unikey?type=1');
    key = r.body && r.body.unikey;
  }
  if (!key) throw new Error('获取登录 key 失败，请稍后重试');
  const url = 'https://music.163.com/login?codekey=' + key;
  let png = '';
  if (QRCode) { try { png = await QRCode.toDataURL(url, { width: 240, margin: 1, color: { dark: '#16161a', light: '#ffffff' } }); } catch (e) {} }
  qrState = { key, url, at: Date.now() };
  if (scanBridge && scanBridge.open) { try { await scanBridge.open(key); } catch (e) {} }
  return { key, png, url };
}

async function qrPoll(key) {
  if (!key || (qrState && qrState.key !== key)) return { status: 'expired', message: '二维码已失效' };
  if (!qrState) qrState = { key, at: Date.now() };

  // ① 后台浏览器 cookie 罐里已经有 MUSIC_U → 登录完成
  const takeCookies = async () => {
    if (!scanBridge || !scanBridge.read) return false;
    try {
      const map = await scanBridge.read();
      if (map && map.MUSIC_U) {
        importCookies(map);
        await getProfile(true);
        qrState = null;
        if (scanBridge.close) { try { await scanBridge.close(); } catch (e) {} }
        return true;
      }
    } catch (e) {}
    return false;
  };
  const OK = { status: 'ok', message: '登录成功', profile: profile || { name: '网易云用户' } };
  if (await takeCookies()) return OK;

  // ② 让隐藏浏览器在自己页面上下文里轮询（带完整指纹与站点 cookie）
  let code = null;
  if (scanBridge && scanBridge.poll) {
    const b = await Promise.resolve(scanBridge.poll(key)).catch(() => null);
    if (b && b.ok) code = b.code;
  }

  // ③ 浏览器不可用时退回接口轮询
  if (code === null) {
    try {
      const r = await request(IFACE + '/api/login/qrcode/client/login?key=' + encodeURIComponent(key) + '&type=1');
      const d = r.body || {};
      code = d.code;
      setCookies(r.resp.headers, d.cookie || d.cookies || (r.resp.headers.get && r.resp.headers.get('location')));
    } catch (e) { code = -1; }
  }

  if (await takeCookies()) return OK;
  if (cookies.MUSIC_U) {
    qrState = null;
    await getProfile(true);
    if (scanBridge && scanBridge.close) { try { await scanBridge.close(); } catch (e) {} }
    return OK;
  }
  if (code === 803) {
    // 成功码但凭证还没落地：稍等再读一次浏览器 cookie
    await new Promise(r => setTimeout(r, 800));
    if (await takeCookies()) return OK;
    return { status: 'scanned', message: '已确认，正在写入登录凭证…' };
  }
  if (code === 801) return { status: 'waiting', message: '请用网易云音乐 App 扫码' };
  if (code === 802) return { status: 'scanned', message: '已扫码，请在手机上确认' };
  if (code === 800) {
    if (scanBridge && scanBridge.close) { try { await scanBridge.close(); } catch (e) {} }
    return { status: 'expired', message: '二维码已过期，请刷新' };
  }
  // 8821：账号级风控，拒绝签发凭证。扫码链路（801/802）是通的，但最后一步被拦。
  if (code === 8821) {
    if (scanBridge && scanBridge.close) { try { await scanBridge.close(); } catch (e) {} }
    return {
      status: 'risk',
      message: '网易云风控拦截了扫码登录（8821），请改用「浏览器登录」',
      risk: true
    };
  }
  // 超时保护
  if (Date.now() - (qrState.at || Date.now()) > 180000) {
    qrState = null;
    if (scanBridge && scanBridge.close) { try { await scanBridge.close(); } catch (e) {} }
    return { status: 'expired', message: '二维码已过期，请刷新' };
  }
  /* 兜底占位，保持原有结构 */
  return { status: 'unknown', message: '等待扫码确认…', code };
}
async function getProfile(force = false) {
  if (profile && !force) return profile;
  if (!isLogged()) { profile = null; return null; }
  const d = await weapiPost('/weapi/w/nuser/account/get', {});
  if (d && d.account) profile = { uid: d.account.id, name: d.profile && d.profile.nickname || '网易云用户', avatar: d.profile && d.profile.avatarUrl, vip: !!((d.account.vipType || 0) > 0) };
  return profile;
}
async function logout() {
  cookies = {}; profile = null; qrState = null;
  try { fs.unlinkSync(COOKIE_FILE); } catch (e) {}
  if (scanBridge && scanBridge.close) { try { await scanBridge.close(); } catch (e) {} }
  // 同步清掉后台浏览器里的登录态，否则下次扫码会被旧账号直接顶回来
  if (scanBridge && scanBridge.clear) { try { await scanBridge.clear(); } catch (e) {} }
  return { ok: true };
}

/* ---------- 搜索与曲库 ---------- */
function strip(s) { return String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&'); }
function sec(n) { n = Math.max(0, Math.floor(Number(n) / 1000) || 0); return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0'); }
function mapSong(s) {
  return {
    id: 'nc-' + s.id, rawId: s.id, source: 'netease',
    title: strip(s.name),
    author: strip((s.artists || s.ar || []).map(a => a.name).join(' / ')),
    album: strip((s.album || s.al) && (s.album || s.al).name),
    pic: ((s.album || s.al || {}).picUrl || s.picUrl || '').replace(/^http:/, 'https:'),
    duration: sec(s.duration || s.dt), durationMs: s.duration || s.dt || 0,
    play: s.popularity || 0,
    fee: s.fee, // 0 免费 1 VIP 2 付费 4 试听
    desc: ''
  };
}
async function search(keyword, page = 1) {
  const d = await weapiPost('/weapi/search/get', { s: String(keyword || ''), type: 1, offset: (page - 1) * 30, limit: 30 });
  if (!d || (d.code !== 0 && d.code !== 200)) return { code: (d && d.code) || -1, message: (d && d.message) || '搜索失败', list: [] };
  const rawSongs = ((d.result && d.result.songs) || []).filter(Boolean);
  const songs = rawSongs.map(mapSong);
  // 搜索接口新版只给 album.picId、不再给 picUrl；批量走 song/detail 把真实封面补回来（一次请求，~50ms）
  try {
    if (rawSongs.length) {
      const ids = rawSongs.map(s => s.id);
      const det = await weapiPost('/weapi/v3/song/detail', {
        c: JSON.stringify(ids.map(id => ({ id }))), ids: '[' + ids.join(',') + ']'
      });
      const byId = new Map();
      (((det && det.songs) || []).forEach(s => {
        const u = s && s.al && s.al.picUrl;
        if (u) byId.set(Number(s.id), String(u).replace(/^http:/, 'https:'));
      }));
      rawSongs.forEach((r, i) => {
        if (!songs[i].pic) {
          const u = byId.get(Number(r.id));
          if (u) songs[i].pic = u;
        }
      });
    }
  } catch (e) {}
  return { code: 0, list: songs, page, more: !!(d.result && d.result.hasMore), count: d.result && d.result.songCount };
}
/* 搜索歌单：weapi 的 type=1000 就是歌单搜索 */
async function searchPlaylists(keyword, page = 1) {
  const d = await weapiPost('/weapi/search/get', {
    s: String(keyword || ''), type: 1000, offset: (page - 1) * 30, limit: 30
  });
  if (!d || (d.code !== 0 && d.code !== 200)) {
    return { code: (d && d.code) || -1, message: (d && d.message) || '搜索失败', list: [] };
  }
  const raw = ((d.result && d.result.playlists) || []).filter(Boolean);
  const list = raw.map(p => ({
    id: 'ncp-' + p.id,
    rawId: p.id,
    source: 'netease',
    name: strip(p.name),
    cover: String(p.coverImgUrl || p.picUrl || '').replace(/^http:/, 'https:'),
    count: p.trackCount || 0,
    playCount: p.playCount || 0,
    creator: strip((p.creator || {}).nickname || ''),
    desc: strip(p.description || '').slice(0, 120)
  }));
  return { code: 0, list, page, more: !!(d.result && d.result.hasMore), count: d.result && d.result.playlistCount };
}

/* 搜索联想：轻量接口，仅取前几首，供下拉面板用 */
async function suggest(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return { code: 0, list: [] };
  const d = await weapiPost('/weapi/search/suggest/web', { s: kw, limit: 8 });
  if (!d || !okCode(d.code)) {
    const fb = await search(kw, 1).catch(() => null);
    return { code: 0, list: ((fb && fb.list) || []).slice(0, 6) };
  }
  const songs = (((d.result || {}).songs) || []).slice(0, 6).map(s => ({
    id: 'nc-' + s.id, rawId: s.id, source: 'netease',
    title: strip(s.name),
    author: strip((s.artists || []).map(a => a.name).join(' / ')),
    album: strip((s.album || {}).name),
    pic: String((s.album || {}).picUrl || '').replace(/^http:/, 'https:'),
    durationMs: s.duration || 0,
    duration: sec(s.duration || 0),
    play: 0
  }));
  return { code: 0, list: songs };
}
async function recommend() {
  const [toplist, personalized] = await Promise.all([
    request(BASE + '/api/toplist/detail').then(r => r.body),
    weapiPost('/weapi/personalized', { limit: 8 }).catch(() => null)
  ]);
  const hot = ((toplist && toplist.list) || []).slice(0, 6).map(l => ({ id: l.id, name: l.title, cover: l.coverImgUrl, count: l.trackCount }));
  let songs = [];
  if (hot.length) {
    const d = await request(BASE + '/api/playlist/detail?id=' + hot[0].id).then(r => r.body);
    songs = ((d && d.result && d.result.tracks) || []).slice(0, 20).map(mapSong);
  }
  const playlists = ((personalized && personalized.result) || []).map(p => ({ id: p.id, name: p.name, cover: p.picUrl, count: p.trackCount }));
  return { code: 0, hot, songs, playlists };
}
async function playlistDetail(id) {
  // ⚠️ 必须用 v6 接口，不能用 /api/playlist/detail：
  //   实测（2026-12-12）老接口对同一个歌单返回 trackCount=10、trackIds=[]、tracks=10，
  //   而 v6 返回 trackCount=100、trackIds=100 —— 老接口数据是残缺的，
  //   这正是"歌单只显示 20 首 / 数量对不上"的根因。加 n=1000 一次拿全量 id。
  let r = await request(BASE + '/api/v6/playlist/detail?id=' + id + '&n=1000').then(x => x.body);
  let res = (r && r.playlist) || null;
  // v6 拿不到时退回老接口，至少能显示一部分
  if (!res) {
    const oldR = await request(BASE + '/api/playlist/detail?id=' + id).then(x => x.body);
    res = (oldR && oldR.result) || null;
  }
  if (!res) return { code: (r && r.code) || -1, message: '歌单读取失败' };
  r = { result: res };

  // ⚠️ 这个老接口的 result.tracks 只有前 20 首（用户反馈"90 首只显示 20 首"）。
  // 完整顺序在 result.trackIds 里，必须按 id 分批走 song/detail 把全部歌曲补齐。
  const trackIds = (r.result.trackIds || []).map(t => Number(t && t.id ? t.id : t)).filter(n => n > 0);
  let list = [];

  if (trackIds.length) {
    // 每批 200 首（接口上限保守取 200），串行拉避免被限流
    const BATCH = 200;
    const byId = new Map();
    for (let i = 0; i < trackIds.length; i += BATCH) {
      const ids = trackIds.slice(i, i + BATCH);
      try {
        const det = await weapiPost('/weapi/v3/song/detail', {
          c: JSON.stringify(ids.map(x => ({ id: x }))),
          ids: '[' + ids.join(',') + ']'
        });
        ((det && det.songs) || []).forEach(sd => {
          if (sd && sd.id) byId.set(Number(sd.id), mapSong(sd));
        });
      } catch (e) { /* 单批失败不影响其他批 */ }
    }
    // 按歌单原始顺序还原（song/detail 返回顺序不保证）
    list = trackIds.map(x => byId.get(Number(x))).filter(Boolean);

    // 补封面：song/detail 的 al.picUrl 一般都有，缺失的用歌单里已有 tracks 兜底
    if (list.some(x => !x.pic)) {
      const fallback = new Map();
      (r.result.tracks || []).forEach(t => {
        const u = (t.al && t.al.picUrl) || '';
        if (u) fallback.set(Number(t.id), String(u).replace(/^http:/, 'https:'));
      });
      list.forEach(x => { if (!x.pic) x.pic = fallback.get(Number(x.rawId)) || ''; });
    }
  } else {
    // 没 trackIds 的老数据，退回原来的 tracks（通常也是 20 首，但至少能显示）
    list = ((r.result.tracks) || []).map(mapSong);
  }

  return {
    code: 0, name: r.result.name, cover: r.result.coverImgUrl,
    creator: (r.result.creator && r.result.creator.nickname) || '',
    playCount: r.result.playCount || 0,
    trackCount: r.result.trackCount || list.length,
    description: r.result.description || '',
    list
  };
}
// 新版接口成功码是 200，老接口是 0，两者都算成功
function okCode(c) { return c === 0 || c === 200 || c === true; }
async function userPlaylists() {
  if (!isLogged()) return { code: -1, message: '请先登录网易云', list: [] };
  const prof = await getProfile();
  const d = await weapiPost('/weapi/user/playlist', { uid: prof && prof.uid || cookies.DedeUserID || 0, limit: 100, offset: 0 });
  if (!d || !okCode(d.code)) return { code: (d && d.code) || -1, message: '用户歌单读取失败', list: [] };
  const list = (d.playlist || []).map(p => ({
    id: p.id, name: p.name, cover: p.coverImgUrl, count: p.trackCount,
    like: p.specialType === 5 // 5 = 我喜欢的音乐
  }));
  // 喜欢的音乐排在最前
  list.sort((a, b) => (b.like ? 1 : 0) - (a.like ? 1 : 0));
  return { code: 0, list };
}
async function likeList() {
  if (!isLogged()) return { code: -1, message: '请先登录网易云', list: [] };
  const prof = await getProfile();
  // 直连 /weapi/likelist 已被下线（404），改为读取「我喜欢的音乐」歌单
  const d = await weapiPost('/weapi/user/playlist', { uid: prof && prof.uid || 0, limit: 100, offset: 0 });
  const like = (d && d.playlist || []).find(p => p.specialType === 5);
  if (!like) return { code: 0, ids: [] };
  const det = await request(BASE + '/api/playlist/detail?id=' + like.id).then(r => r.body);
  const res = (det && det.result) || {};
  // 新版返回里常常没有 trackIds，用 tracks 兜底
  const ids = (res.trackIds && res.trackIds.length ? res.trackIds.map(t => t.id) : (res.tracks || []).map(s => s.id));
  return { code: 0, ids, playlistId: like.id };
}

/* ---------- 播放地址 ---------- */
async function songUrl(id, level) {
  const raw = String(id).replace(/^nc-/, '');
  const lv = level || 'exhigh';
  // 优先 weapi（带登录态可拿高音质）
  let d = await weapiPost('/weapi/song/enhance/player/url/v1', { ids: '[' + raw + ']', level: lv, encodeType: 'mp3' });
  let item = d && d.data && d.data[0];
  if ((!item || !item.url) && lv !== 'standard') {
    d = await weapiPost('/weapi/song/enhance/player/url/v1', { ids: '[' + raw + ']', level: 'standard', encodeType: 'mp3' });
    item = d && d.data && d.data[0];
  }
  if ((!item || !item.url)) {
    const r = await request(BASE + '/api/song/enhance/player/url/v1?id=' + raw + '&ids=%5B' + raw + '%5D&level=standard&encodeType=mp3').then(x => x.body);
    item = r && r.data && r.data[0];
  }
  if (!item || !item.url) return { code: -2, message: (item && item.message) || '没有可用音源（该歌曲可能需要登录/会员或已下架）' };
  return { code: 0, url: item.url, quality: (item.level || lv) + ' · ' + Math.round((item.br || 0) / 1000) + ' kbps', size: item.size, fee: item.fee };
}

/* ---------- 歌词：LRC / YRC（逐字） / TTML ---------- */
function parseLrc(text, transText) {
  const lines = [];
  const trans = {};
  (transText || '').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\](.*)$/);
    if (m) { const t = Number(m[1]) * 60 + Number(m[2]); trans[t.toFixed(2)] = m[3].trim(); }
  });
  (text || '').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\](.*)$/);
    if (!m) return;
    const t = Number(m[1]) * 60 + Number(m[2]);
    const txt = m[3].trim();
    if (!txt) return;
    lines.push({ t, text: txt, words: [{ t, text: txt }], trans: trans[t.toFixed(2)] || '' });
  });
  for (let i = 0; i < lines.length; i++) lines[i].end = i + 1 < lines.length ? lines[i + 1].t : lines[i].t + 5;
  return lines;
}
function parseYrc(text, transText) {
  const lines = [];
  const trans = {};
  (transText || '').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\](.*)$/);
    if (m) trans[(Number(m[1]) * 60 + Number(m[2])).toFixed(2)] = m[3].trim();
  });
  (text || '').split(/\r?\n/).forEach(raw => {
    const l = raw.trim();
    if (!l) return;
    // 形式1：[起始ms,时长ms](字起始ms,字时长ms,flag)文字...
    let m = l.match(/^\[(\d+),(\d+)\](.*)$/);
    if (m) {
      const t = Number(m[1]) / 1000, dur = Number(m[2]) / 1000;
      const body = m[3], words = [];
      const re = /\((\d+),(\d+),(?:\d+)\)([^(]*)/g;
      let wm, last = 0;
      while ((wm = re.exec(body)) !== null) {
        const wt = Number(wm[1]) / 1000;
        const wdur = Number(wm[2]) / 100; // 实测字时长为厘秒，但很多实现按毫秒；按两者取合理值
        const wordDur = wdur > 5 ? wdur / 1000 : wdur;
        const txt = wm[3].trim();
        if (txt) words.push({ t: wt, text: txt, dur: wordDur || 0.3 });
        last = re.lastIndex;
      }
      if (!words.length) {
        const plain = body.replace(/\([^)]*\)/g, '').trim();
        if (plain) words.push({ t, text: plain, dur });
      }
      if (words.length) lines.push({ t, end: t + dur, text: words.map(w => w.text).join(''), words, trans: trans[t.toFixed(2)] || '' });
      return;
    }
    // 形式2：JSON 行 {"t":ms,"c":[{"tx":"字","tr":[相对偏移,时长]}]}
    if (l.startsWith('{')) {
      try {
        const o = JSON.parse(l);
        const t = Number(o.t) / 1000;
        const words = (o.c || []).filter(c => c.tx).map(c => {
          const rel = (c.tr && c.tr[0] || 0) / 1000;
          const dur = (c.tr && c.tr[1] || 0) / 1000;
          return { t: t + rel, text: c.tx, dur: dur || 0.2 };
        });
        if (words.length) lines.push({ t, end: t + 4, text: words.map(w => w.text).join(''), words, trans: trans[t.toFixed(2)] || '' });
      } catch (e) {}
    }
  });
  lines.sort((a, b) => a.t - b.t);
  return lines;
}
function parseTtml(text) {
  const lines = [];
  const body = String(text || '').match(/<body[\s\S]*?>([\s\S]*?)<\/body>/i);
  const toSec = s => {
    if (!s) return 0;
    if (/^\d+(\.\d+)?s$/.test(s)) return parseFloat(s);
    const p = s.split(':').map(Number);
    if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
    if (p.length === 2) return p[0] * 60 + p[1];
    return 0;
  };
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let pm;
  while ((pm = pRe.exec(body ? body[1] : text)) !== null) {
    const attrs = pm[1], inner = pm[2];
    const t = toSec((attrs.match(/begin="([^"]+)"/) || [])[1]);
    const dur = toSec((attrs.match(/dur="([^"]+)"/) || [])[1]) || 4;
    const words = [];
    const sRe = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi;
    let sm, found = false;
    while ((sm = sRe.exec(inner)) !== null) {
      found = true;
      const st = toSec((sm[1].match(/begin="([^"]+)"/) || [])[1]);
      const sd = toSec((sm[1].match(/dur="([^"]+)"/) || [])[1]) || 0.3;
      const txt = sm[2].replace(/<[^>]*>/g, '').trim();
      if (txt) words.push({ t: st, text: txt, dur: sd });
    }
    if (!found) {
      const txt = inner.replace(/<[^>]*>/g, '').trim();
      if (txt) words.push({ t, text: txt, dur });
    }
    if (words.length) lines.push({ t, end: t + dur, text: words.map(w => w.text).join(''), words, trans: '' });
  }
  return lines.sort((a, b) => a.t - b.t);
}
function pickLyrics(d) {
  d = d || {};
  const lrc = (d.lrc && d.lrc.lyric) || '';
  const yrc = (d.yrc && d.yrc.lyric) || '';
  const ttml = (d.ttml && d.ttml.lyric) || (d.lyric && d.lyric.ttml) || '';
  const trans = (d.tlyric && d.tlyric.lyric) || '';
  let lines = [], type = '';
  if (ttml) { lines = parseTtml(ttml); type = 'ttml'; }
  if (!lines.length && yrc) { lines = parseYrc(yrc, trans); type = 'yrc'; }
  if (!lines.length && lrc) { lines = parseLrc(lrc, trans); type = 'lrc'; }
  return { type, lines };
}
async function fetchLyric(rawId) {
  const r = await request(BASE + '/api/song/lyric?id=' + String(rawId).replace(/^nc-/, '') + '&lv=1&kv=1&tv=-1&rv=-1&yv=1');
  return pickLyrics(r.body || {});
}
/* 歌词本地缓存：抓过的歌词落盘，接口挂了/断网时仍可显示。
 * 只缓存有内容的歌词，避免把"暂无歌词"永久固化。 */
const LYRIC_CACHE_DIR = path.join(DATA_DIR, 'cache', 'lyric');
function lyricCacheFile(key) { return path.join(LYRIC_CACHE_DIR, crypto.createHash('md5').update(String(key)).digest('hex') + '.json'); }
async function lyric(id) {
  const rawId = String(id).replace(/^nc-/, '');
  const cf = lyricCacheFile('nc-' + rawId);
  let out = { code: 0, type: '', lines: [] };
  try {
    const p = await fetchLyric(rawId);
    out = { code: 0, type: p.type, lines: p.lines };
    if ((p.lines || []).length) {
      try { ensureDir(); fs.mkdirSync(LYRIC_CACHE_DIR, { recursive: true }); writeJSON(cf, out); } catch (e) {}
      return out;
    }
  } catch (e) { out = { code: -1, message: e.message || '歌词获取失败', lines: [] }; }
  // 接口异常或空结果 → 读缓存兜底（断网/接口变更时仍能显示上次抓到的歌词）
  const cached = readJSON(cf, null);
  if (cached && (cached.lines || []).length) return Object.assign({ fromCache: true }, cached);
  return out;
}

/* 按歌名匹配网易云歌词：用于 B站视频无 CC 字幕时兜底 */
function cleanTitle(title) {
  let s = String(title || '');
  // 书名号里的通常是真正的歌名，优先提取
  const quoted = s.match(/[《〈]([^》〉]{1,30})[》〉]/);
  s = s.replace(/【[^】]*】/g, ' ').replace(/\[[^\]]*\]/g, ' ')
       .replace(/\([^)]*\)/g, ' ').replace(/（[^）]*）/g, ' ')
       .replace(/[《》〈〉"'“”‘’`]/g, ' ');
  // 去掉常见画质/修复/MV 后缀词
  s = s.replace(/(4K|8K|2160P|1080P|720P|60FPS|修复版|高清|超清|官方|完整版|现场版|Live|MV)/gi, ' ');
  // "歌手 - 歌名" 取后半；"歌名 - 歌手" 无法可靠区分，保留全部
  if (/\s[-–—]\s/.test(s)) {
    const parts = s.split(/\s[-–—]\s+/).map(x => x.trim()).filter(Boolean);
    if (parts.length >= 2) s = parts[parts.length - 1];
  }
  s = s.replace(/[|｜·•]/g, ' ').replace(/\s+/g, ' ').trim();
  // 书名号优先级最高，避免"《晴天》- 周杰伦 - 故事的小黄花"被截成副标题
  if (quoted && quoted[1].trim()) return quoted[1].trim().slice(0, 40);
  return s.slice(0, 40);
}
const COVER_WORDS = /(翻唱|cover|dj|remix|伴奏|纯音乐|type\s*beat|beat|inst\.?|instrumental|降调|升调|加速|减速|slowed|reverb|夜店|串烧|合集|试听|片段|钢琴版|吉他版|八音盒|口琴|纯享|饭制|ai翻唱)/i;

function normText(v) {
  let s = String(v == null ? '' : v);
  try { s = s.normalize('NFKC'); } catch (e) {}
  return s.toLowerCase()
    .replace(/现场|現場|演唱会|演唱會|live版/g, ' live ')
    .replace(/&/g, ' and ')
    .replace(/\b(feat|ft|featuring)\.?\b/g, ' ')
    .replace(/[()[\]{}【】（）《》〈〉"'“”‘’]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function splitArtists(s) {
  return String(s || '')
    .split(/\s*[/,，、&]\s*|\s+(?:feat\.?|ft\.?|x)\s+/i)
    .map(normText).filter(Boolean);
}
function durationCompatible(expected, candidate) {
  if (!expected || !candidate) return false;
  const tol = Math.min(Math.max(7000, Math.round(expected * 0.06)), 15000);
  return Math.abs(expected - candidate) <= tol;
}

/* 把视频标题解析成若干 (歌名, 歌手) 候选： * "歌手 - 歌名" / "歌手·歌名" / "歌手《歌名》" 都能覆盖，
 * 分不清方向时两个方向都试，交给打分决定。 */
function parseTitleCandidates(title, uploader) {
  const raw = String(title || '');
  const out = [];
  const push = (name, artist) => {
    name = String(name || '').replace(/[《》〈〉]/g, '').trim();
    if (!name || name.length > 40) return;
    if (out.some(o => normText(o.name) === normText(name))) return;
    out.push({ name, artist: String(artist || '').trim() });
  };
  const stripped = raw
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/(4K|8K|2160P|1080P|720P|60FPS|修复版|高清|超清|完整版|官方|MV|音乐视频|无损|高音质|动态歌词|字幕版|收藏级|画质)/gi, ' ')
    .replace(/[|｜]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const quoted = raw.match(/[《〈]([^》〉]{1,30})[》〉]/);
  if (quoted) {
    const artist = stripped.replace(quoted[0], ' ')
      .replace(/[-–—·•:：]/g, ' ')
      .replace(/\s+/g, ' ').trim();
    push(quoted[1], artist);
  }
  const parts = stripped.split(/\s*[-–—]\s*|\s*[·•]\s*/).map(x => x.trim()).filter(Boolean);
  if (parts.length >= 2) {
    push(parts.slice(1).join(' '), parts[0]);   // 歌手 - 歌名
    push(parts[0], parts.slice(1).join(' '));   // 歌名 - 歌手（或 歌手·歌名 反向）
  } else if (parts.length === 1) {
    push(parts[0], uploader);
  }
  return out;
}

/* 按歌名匹配网易云歌词：用于 B站视频无 CC 字幕时兜底
 * 参考 NeriPlayer 的匹配策略（SearchManager / ExternalLyricMatchPolicy）：
 *   1. 歌名归一化后必须基本相等（只是"包含"最多 60 分）
 *   2. 歌手必须对得上（目标歌手已知时，候选歌手必须命中）
 *   3. 时长必须兼容：max(7s, 6%) 上限 15s —— 区分同名翻唱最可靠的一项
 *   4. 没有时长/歌手信息时只接受强匹配，宁可不显示也不显示错的
 */
async function matchLyric(title, author, durationMs) {
  const raw = String(title || '');
  const dur = Number(durationMs) || 0;
  if (!raw.trim()) return { code: -1, lines: [], type: '', message: '歌名为空' };

  const uploader = String(author || '').replace(/\s*[（(].*?[)）]/g, '').trim();
  const uploaderUsable = uploader && !COVER_WORDS.test(uploader) && !/[_|]|官方|频道|搬运|音乐无限|合集|歌单|\d{4}/.test(uploader);
  const targets = parseTitleCandidates(raw, uploaderUsable ? uploader : '');
  if (!targets.length) return { code: 0, lines: [], type: '', message: '歌名解析失败' };

  const nRaw = normText(raw);
  // 网易云搜索：偶发 405（频控），重试一次
  const doSearch = async q => {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await search(q);
        if (r && (r.code === 0 || r.code === 200) && (r.list || []).length) return r.list;
        if (r && r.code === 405) { await new Promise(x => setTimeout(x, 600)); continue; }
        return (r && r.list) || [];
      } catch (e) { await new Promise(x => setTimeout(x, 400)); }
    }
    return [];
  };
  // 打分：歌名 + 歌手 + 时长，三重闸门（同 NeriPlayer 的规则）
  const scoreOne = (c) => {
    const t = String(c.title || ''), a = String(c.author || '');
    if (!t) return null;
    if (COVER_WORDS.test(t) || COVER_WORDS.test(a)) return null;
    const nt = normText(t), arts = splitArtists(a);
    const cd = Number(c.durationMs) || 0;
    const durOk = dur > 0 && cd > 0 && durationCompatible(dur, cd);
    let best = null;
    for (const tg of targets) {
      const nName = normText(tg.name);
      if (!nName) continue;
      let nameScore = 0;
      if (nt === nName) nameScore = 100;
      else if (nRaw === nt || nRaw.endsWith(nt)) nameScore = 85;
      else if (nt.length >= 2 && nRaw.includes(nt)) nameScore = 75;
      else if (nt.includes(nName) || nName.includes(nt)) nameScore = 60;
      if (!nameScore) continue;

      const tgArts = splitArtists(tg.artist);
      let artistScore = 0;
      if (tgArts.length) {
        if (arts.some(x => tgArts.includes(x))) artistScore = 40;
        else if (arts.some(x => x.length >= 2 && tgArts.some(y => y.length >= 2 && (x.includes(y) || y.includes(x))))) artistScore = 25;
        // 对不上就是翻唱/他人版本：直接排除（原版 vs 翻唱的关键判据）
        if (!artistScore) continue;
      } else if (nameScore < 85) continue;

      if (dur > 0 && cd > 0) { if (!durOk) continue; }
      else if (nameScore < 85) continue;   // 没时长信息只认强匹配

      let sc = nameScore + artistScore + (durOk ? 10 : 0);
      if (c.play > 0) sc += Math.min(4, Math.log10(c.play + 1));
      if (!best || sc > best.sc) best = { c, sc, durDelta: (dur && cd) ? Math.abs(dur - cd) : 9e9 };
    }
    return best;
  };

  let fallbackMsg = '';
  // 源顺序：QQ 音乐（正版曲库，周杰伦等网易云没版权的歌只有它有） → 网易云
  for (const src of ['qq', 'netease']) {
    let cands = [];
    try {
      if (src === 'qq') {
        const seen = new Set();
        for (const tg of targets.slice(0, 2)) {
          const q = tg.artist ? (tg.name + ' ' + tg.artist) : tg.name;
          let list = [];
          try { list = await qq.search(q, 12); } catch (e) {}
          if (!list.length && tg.artist) { try { list = await qq.search(tg.name, 12); } catch (e) {} }
          for (const c of list) { if (seen.has(c.id)) continue; seen.add(c.id); cands.push(c); }
        }
      } else {
        const seen = new Set();
        for (const tg of targets.slice(0, 2)) {
          const q = tg.artist ? (tg.name + ' ' + tg.artist) : tg.name;
          for (const c of (await doSearch(q)).slice(0, 15)) {
            if (seen.has(c.id)) continue; seen.add(c.id); cands.push(c);
          }
          if (cands.length >= 20) break;
        }
      }
    } catch (e) {}

    const scored = cands.map(scoreOne).filter(Boolean);
    scored.sort((x, y) => (y.sc - x.sc) || (x.durDelta - y.durDelta));
    for (const s of scored.slice(0, 4)) {
      let p = null;
      try { p = src === 'qq' ? await qq.lyric(s.c.id) : await fetchLyric(s.c.id); } catch (e) {}
      if (!p || !p.lines.length) continue;
      const t = String(s.c.title || ''), a = String(s.c.author || '');
      return {
        code: 0, type: p.type, lines: p.lines, source: src,
        matched: t + (a ? ' - ' + a : ''), matchedId: s.c.id,
        score: s.sc, durationDelta: s.durDelta < 9e9 ? s.durDelta : null
      };
    }
    if (scored.length) {
      const top = scored[0].c;
      fallbackMsg = '已找到「' + top.title + (top.author ? ' - ' + top.author : '') + '」，但该平台未提供歌词';
    }
  }
  return { code: 0, lines: [], type: '', message: fallbackMsg || '没有歌手/时长都对得上的版本，已跳过以免显示错歌词' };
}

/* ---------- 路由 ---------- */
/* ---------- 评论（网易云） ---------- */
function fmtDate(sec) {
  const n = Number(sec);
  if (!n) return '';
  const d = new Date(n > 1e12 ? n : n * 1000);
  const p = v => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
async function comments(id, page = 1) {
  const raw = String(id || '').replace(/^nc-/, '');
  if (!raw) return { code: -1, message: '缺少歌曲 ID', list: [] };
  const limit = 30, offset = (Number(page) - 1) * limit;
  const d = await weapiPost('/weapi/v1/resource/comments/R_SO_4_' + raw, {
    rid: raw, offset, limit, total: true, csrf_token: cookies.__csrf || ''
  });
  if (!d || (d.code !== 200 && d.code !== 0)) {
    return { code: (d && d.code) || -1, message: (d && d.message) || '评论读取失败（可能需要登录）', list: [] };
  }
  const mapOne = c => ({
    id: c.commentId,
    user: (c.user && (c.user.nickname || c.user.userId)) || '网易云用户',
    avatar: String((c.user && c.user.avatarUrl) || '').replace(/^http:/, 'https:'),
    text: String(c.content || ''),
    like: c.likedCount || 0,
    time: c.time ? fmtDate(c.time) : String(c.timeStr || ''),
    replies: ((c.beReplied || []).filter(x => x && x.content).slice(0, 3)).map(x => ({
      user: (x.user && x.user.nickname) || '',
      text: String(x.content || '')
    }))
  });
  let list = [];
  if (Number(page) === 1) list = (d.hotComments || []).map(c => Object.assign(mapOne(c), { hot: 1 }));
  const seen = new Set(list.map(x => x.id));
  if (d.comments) list = list.concat(d.comments.filter(c => !seen.has(c.commentId)).map(mapOne));
  return { code: 0, list, total: d.total || 0, page: Number(page), more: !!d.more };
}

async function handle(p, u, sendJSON) {
  if (p === '/api/nc/status') return sendJSON({ logged: isLogged(), profile: await getProfile() });
  if (p === '/api/nc/qr/generate') return sendJSON(await qrGenerate().catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/nc/qr/poll') return sendJSON(await qrPoll(u.searchParams.get('key')));
  if (p === '/api/nc/scan-info') {
    const info = (scanBridge && scanBridge.info) ? await scanBridge.info().catch(() => ({ alive: false })) : { alive: false, message: '后台浏览器桥未启用' };
    return sendJSON(Object.assign({ logged: isLogged(), profile }, info));
  }
  if (p === '/api/nc/browser-login') return sendJSON(await browserLogin());
  if (p === '/api/nc/import-cookie') {
    const raw = u.searchParams.get('cookie') || '';
    const obj = {};
    raw.split(/;\s*/).forEach(seg => { const i = seg.indexOf('='); if (i > 0) obj[seg.slice(0, i).trim()] = seg.slice(i + 1).trim(); });
    const ok = importCookies(obj);
    if (ok) await getProfile(true);
    return sendJSON({
      ok, logged: isLogged(), profile: profile || null,
      message: ok
        ? (profile ? '登录成功' : '凭证已保存，但没能验证通过，可能已失效')
        : 'Cookie 里没有找到 MUSIC_U，请把整段 Cookie 都复制过来'
    });
  }
  if (p === '/api/nc/logout') return sendJSON(await logout());
  if (p === '/api/nc/search') return sendJSON(await search(u.searchParams.get('keyword') || '', Number(u.searchParams.get('page')) || 1));
  if (p === '/api/nc/search-playlist') return sendJSON(await searchPlaylists(u.searchParams.get('keyword') || '', Number(u.searchParams.get('page')) || 1));
  if (p === '/api/nc/suggest') return sendJSON(await suggest(u.searchParams.get('keyword') || ''));
  if (p === '/api/nc/recommend') return sendJSON(await recommend());
  if (p === '/api/nc/playlist') return sendJSON(await playlistDetail(u.searchParams.get('id')));
  if (p === '/api/nc/user-playlists') return sendJSON(await userPlaylists());
  if (p === '/api/nc/likelist') return sendJSON(await likeList());
  if (p === '/api/nc/songurl') return sendJSON(await songUrl(u.searchParams.get('id'), u.searchParams.get('level')));
  if (p === '/api/nc/lyric') return sendJSON(await lyric(u.searchParams.get('id')));
  if (p === '/api/nc/lyric-match') return sendJSON(await matchLyric(u.searchParams.get('title'), u.searchParams.get('author'), u.searchParams.get('duration')));
  if (p === '/api/nc/comments') return sendJSON(await comments(u.searchParams.get('id'), Number(u.searchParams.get('page')) || 1));
  return false;
}

module.exports = { handle, isLogged, songUrl, lyric, matchLyric, cleanTitle, search, searchPlaylists, comments, weapiPost, request, BASE, setBrowserLogin, setScanBridge, importCookies };
