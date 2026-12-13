/* B站接口核心层：WBI 签名、Cookie、扫码登录、搜索、音源解析、字幕、本地数据、HTTP 代理服务 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable, pipeline } = require('stream');
let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { /* 二维码库可选 */ }
const netease = require('./netease-core');
const qq = require('./qq-core');
const download = require('./download-core');
const updater = require('./update-core');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');
const COOKIE_FILE = path.join(DATA_DIR, 'cookies.json');
const LIB_FILE = path.join(DATA_DIR, 'library.json');
const SRC_DIR = path.join(__dirname, 'src');
const API = 'https://api.bilibili.com';
const PASSPORT = 'https://passport.bilibili.com';

const MIXIN_ORDER = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];

let cookies = {};
let profile = null;
let wbiCache = { key: null, at: 0 };
let visitor = {};
let qrState = null;
const audioTokens = new Map();
/* 视频（MV）代理令牌：与音频分开，带 mime 与来源标记 */
const videoTokens = new Map();

function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {} }
function readJSON(file, fallback) {
  try { ensureDir(); return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJSON(file, obj) {
  try { ensureDir(); fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8'); } catch (e) {}
}
function loadState() {
  cookies = readJSON(COOKIE_FILE, {});
  const lib = readJSON(LIB_FILE, null);
  if (!lib) writeJSON(LIB_FILE, { favorites: [], history: [], playlists: [], settings: { theme: 'dark', quality: 80 } });
  else if (lib.settings && (typeof lib.settings.quality !== 'number' || !lib.settings.quality)) { lib.settings.quality = 80; writeJSON(LIB_FILE, lib); }
}
loadState();

function cookieHeader() {
  const parts = Object.keys(cookies).map(k => k + '=' + cookies[k]);
  if (visitor.buvid3 && !cookies.buvid3) parts.push('buvid3=' + visitor.buvid3);
  if (visitor.buvid4 && !cookies.buvid4) parts.push('buvid4=' + visitor.buvid4);
  return parts.join('; ');
}
function isLogged() { return !!(cookies.SESSDATA && cookies.DedeUserID); }
function setCookiesFromHeaders(headers) {
  let list = [];
  if (typeof headers.getSetCookie === 'function') list = headers.getSetCookie();
  else if (headers['set-cookie']) list = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [headers['set-cookie']];
  let changed = false;
  list.forEach(line => {
    const pair = String(line).split(';')[0];
    const i = pair.indexOf('=');
    if (i < 0) return;
    const k = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim();
    if (!k) return;
    cookies[k] = v; changed = true;
  });
  if (changed) writeJSON(COOKIE_FILE, cookies);
}

async function fetchJson(url, opts = {}) {
  const headers = Object.assign({
    'User-Agent': UA,
    'Referer': 'https://www.bilibili.com/',
    'Accept': 'application/json, text/plain, */*'
  }, opts.headers || {});
  const ck = cookieHeader();
  if (ck) headers.Cookie = ck;
  const resp = await fetch(url, { method: opts.method || 'GET', headers, redirect: 'manual' });
  let text = '';
  try { text = await resp.text(); } catch (e) {}
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = { code: -1, message: '响应不是 JSON (' + resp.status + ')', raw: text.slice(0, 200) }; }
  return { data, resp, text };
}

async function initVisitor() {
  if (visitor.buvid3) return;
  try {
    const r = await fetchJson(API + '/x/frontend/finger/spi');
    if (r.data && r.data.code === 0 && r.data.data) {
      visitor.buvid3 = r.data.data.b_3 || '';
      visitor.buvid4 = r.data.data.b_4 || '';
    }
  } catch (e) {}
}

async function getMixinKey() {
  if (wbiCache.key && Date.now() - wbiCache.at < 6 * 3600 * 1000) return wbiCache.key;
  try {
    const r = await fetchJson(API + '/x/web-interface/nav');
    const wbi = r.data && r.data.data && r.data.data.wbi_img;
    if (!wbi) throw new Error('nav 无 wbi_img');
    const img = String(wbi.img_url || '').split('/').pop().split('.')[0];
    const sub = String(wbi.sub_url || '').split('/').pop().split('.')[0];
    const raw = img + sub;
    wbiCache.key = MIXIN_ORDER.map(i => raw[i] || '').join('').slice(0, 32);
    wbiCache.at = Date.now();
    return wbiCache.key;
  } catch (e) {
    wbiCache.key = 'ea1db124af3c7062474693fa704f4ff8'; // 公开兜底值
    wbiCache.at = Date.now();
    return wbiCache.key;
  }
}
function md5(s) { return crypto.createHash('md5').update(s).digest('hex'); }
function clean(s) { return String(s).replace(/[!'()*]/g, ''); }
async function signedParams(params) {
  const key = await getMixinKey();
  const p = Object.assign({}, params);
  p.wts = Math.floor(Date.now() / 1000);
  const query = Object.keys(p).filter(k => !/[!'()*]/.test(k)).sort()
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(clean(p[k]))).join('&');
  p.w_rid = md5(query + key);
  return p;
}
async function bili(pathname, params = {}, opts = {}) {
  await initVisitor();
  let p = opts.wbi ? await signedParams(params) : params;
  const qs = Object.keys(p).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(p[k])).join('&');
  const url = (pathname.startsWith('http') ? pathname : API + pathname) + (qs ? '?' + qs : '');
  const r = await fetchJson(url, opts);
  return r.data || {};
}

function stripTags(s) { return String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'); }
function secToStr(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}
function picUrl(s) { const u = String(s || ''); return u.startsWith('//') ? 'https:' + u : u.replace(/^http:/, 'https:'); }
function parseDuration(v) {
  if (typeof v === 'number') return { s: secToStr(v), sec: v };
  const m = String(v || '').match(/^(\d+):(\d{1,2})$/);
  if (m) { const sec = Number(m[1]) * 60 + Number(m[2]); return { s: secToStr(sec), sec }; }
  return { s: String(v || ''), sec: 0 };
}
function mapVideo(v) {
  const dur = parseDuration(v.duration);
  return {
    id: v.bvid,
    bvid: v.bvid,
    title: stripTags(v.title),
    author: stripTags(v.author || (v.owner && v.owner.name) || ''),
    pic: picUrl(v.pic),
    duration: dur.s,
    durationSec: dur.sec,
    play: v.play || (v.stat && v.stat.view) || 0,
    desc: stripTags(v.description || v.desc || '').slice(0, 160),
    cid: v.cid || 0,
    tid: v.tid || v.typeid || 0,
    tname: stripTags(v.tname || v.typename || '')
  };
}

/* ---------- 音乐识别：把「视频」筛成「音乐」 ---------- *
 * B站综合热门/推荐里大量是非音乐内容（直播回放、解说、鬼畜、教程…），
 * 直接随机播放会放出一堆杂项。这里用分区 + 标题 + 时长三重过滤，
 * 再按「像不像一首歌」打分排序，只把得分达标的放进随便听听。
 */
const MUSIC_TNAME = /音乐|MV|翻唱|演奏|VOCALOID|电音|说唱|原创|轻音乐|古风|伴奏|纯音乐|合唱|器乐|民乐|爵士|DJ/i;
const NONMUSIC_TNAME = /鬼畜|游戏|生活|影视|电影|电视剧|纪录片|知识|科技|数码|美食|动物|时尚|舞蹈|资讯|娱乐|搞笑|体育|汽车|时尚|绘画|手工|三农|健身|户外|萌宠|亲子|情感|财经|职场|摄影|设计|学习|公开课|演讲|访谈|新闻/i;
const NONMUSIC_TITLE = /(直播|录播|回放|解说|reaction|反应|采访|花絮|vlog|教程|教学|指法|谱子|一小时|1小时|小时循环|助眠|白噪音|电台|播客|相声|有声书|广播剧|电影|电视剧|预告|混剪|鬼畜|游戏|搞笑|挑战|开箱|开箱测评|纪录片|盘点|榜单|排行榜|合集向|合集|合辑|搬运|字幕组|一口气|带你听|听完|串烧|精选|年度|洗脑|背景视频|素材|无水印|可商用|翻跳|舞蹈|MV首发预告|全镜头|切片|穿搭|排名|已确定|到底是|为什么|怎么|如何|解析|科普|乐理|教学向|访谈|彩排|后台|日常记录|纯享|后台播放)/i;
const MUSIC_HINT = /(MV|官方|无损|音质|HiRes|HIFI|4K|1080P|60帧|动态歌词|歌词版|歌词|纯音乐|钢琴|吉他|翻唱|live|现场|单曲|专辑|原曲|完整版|高音质)/i;

function musicVerdict(v) {
  const tname = String(v.tname || '');
  const title = String(v.title || '');
  const sec = Number(v.durationSec) || 0;
  // ① 分区：有分区名就以分区为准——不是音乐类分区直接丢（潮玩开箱、仿妆、日常分享都在这被拦掉）
  if (tname) {
    if (NONMUSIC_TNAME.test(tname) || !MUSIC_TNAME.test(tname)) return { ok: false, why: 'tname' };
  }
  // ② 标题：直播/解说/教程/鬼畜 等直接丢
  if (NONMUSIC_TITLE.test(title)) return { ok: false, why: 'title' };
  // ③ 时长：歌曲一般 1~12 分钟，过短是片段、过长是合集/直播
  if (sec && (sec < 45 || sec > 720)) return { ok: false, why: 'duration' };
  let score = 0;
  if (MUSIC_TNAME.test(tname)) score += 20;
  if (MUSIC_HINT.test(title)) score += 8;
  if (/《[^》]{1,40}》/.test(title)) score += 6;   // B站音乐视频惯例：书名号里是歌名
  if (sec >= 100 && sec <= 420) score += 8;      // 3~7 分钟最像一首歌
  else if (sec > 420) score += 2;
  score += Math.min(16, Math.log10((Number(v.play) || 0) + 1) * 2.5);
  return { ok: score >= 12, why: 'score', score };
}

let radioCache = { at: 0, list: [], total: 0, filtered: 0 };
async function radio(force) {
  if (!force && radioCache.list.length && Date.now() - radioCache.at < 5 * 60 * 1000) {
    return { code: 0, list: radioCache.list, total: radioCache.total, filtered: radioCache.filtered, cached: true };
  }
  const [rk, nl, dr] = await Promise.all([
    bili('/x/web-interface/ranking/v2', { rid: 3, type: 'all' }),
    bili('/x/web-interface/newlist', { rid: 3, pn: 1, ps: 30 }),
    bili('/x/web-interface/dynamic/region', { rid: 3, pn: 1, ps: 30 })
  ]);
  const raw = [].concat(
    (rk.data && rk.data.list) || [],
    (nl.data && nl.data.archives) || [],
    (dr.data && dr.data.archives) || []
  );
  const seen = new Set(), scored = [];
  for (const v of raw) {
    if (!v || !v.bvid || seen.has(v.bvid)) continue;
    seen.add(v.bvid);
    const item = mapVideo(v);
    if (!item.title) continue;
    const verdict = musicVerdict(item);
    if (!verdict.ok) continue;
    scored.push({ item, score: verdict.score || 0 });
  }
  scored.sort((a, b) => b.score - a.score);
  const list = scored.slice(0, 40).map(x => x.item);
  if (list.length) { radioCache = { at: Date.now(), list, total: raw.length, filtered: raw.length - list.length }; }
  return { code: 0, list, filtered: raw.length - list.length, total: raw.length };
}

/* ---------- B站业务 ---------- */
async function qrGenerate() {
  const r = await fetchJson(PASSPORT + '/x/passport-login/web/qrcode/generate?source=main-fe-header');
  const d = r.data && r.data.data;
  if (!d || !d.qrcode_key || !d.url) throw new Error('二维码生成失败');
  let png = '';
  if (QRCode) { try { png = await QRCode.toDataURL(d.url, { width: 240, margin: 1, color: { dark: '#16161a', light: '#ffffff' } }); } catch (e) {} }
  qrState = { key: d.qrcode_key, url: d.url, at: Date.now() };
  return { key: d.qrcode_key, png, url: d.url, expires: 180 };
}
async function qrPoll(key) {
  if (!key || (qrState && qrState.key !== key)) return { status: 'expired', message: '二维码已失效' };
  const r = await fetchJson(PASSPORT + '/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key));
  const d = (r.data && r.data.data) || {};
  const code = d.code;
  if (code === 86101) return { status: 'waiting', message: '请用 B 站 App 扫码' };
  if (code === 86090) return { status: 'scanned', message: '已扫码，请在手机上确认' };
  if (code === 86038) return { status: 'expired', message: '二维码已过期，请刷新' };
  if (code === 0) {
    setCookiesFromHeaders(r.resp.headers);
    if (!cookies.SESSDATA && d.url) {
      try {
        const cross = await fetch(d.url, { headers: { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' }, redirect: 'manual' });
        setCookiesFromHeaders(cross.headers);
      } catch (e) {}
    }
    await getProfile(true);
    return { status: 'ok', message: '登录成功', profile };
  }
  return { status: 'unknown', message: d.message || '未知状态' };
}
async function getProfile(force = false) {
  if (profile && !force) return profile;
  if (!isLogged()) { profile = null; return null; }
  const r = await bili('/x/web-interface/nav');
  if (r.code === 0 && r.data) {
    profile = { mid: r.data.mid, name: r.data.uname, avatar: picUrl(r.data.face), vip: !!(r.data.vipStatus || (r.data.vip && r.data.vip.status)) };
  }
  return profile;
}
async function logout() {
  cookies = {}; profile = null;
  try { fs.unlinkSync(COOKIE_FILE); } catch (e) {}
  return { ok: true };
}
async function search(keyword, page = 1, size = 20, order = 'totalrank') {
  const r = await bili('/x/web-interface/wbi/search/type', {
    search_type: 'video', keyword: String(keyword || ''), page: page, page_size: size, order
  }, { wbi: true });
  if (r.code !== 0) return { code: r.code, message: r.message || '搜索失败', list: [], page, more: false };
  const list = ((r.data && r.data.result) || []).filter(v => v && v.bvid).map(mapVideo);
  return { code: 0, list, page, more: list.length >= size };
}
/* 音乐区最新投稿：newlist 不带播放量，所以只靠分区/标题/时长三重过滤，不做热度门槛 */
async function latestMusic() {
  const r = await bili('/x/web-interface/newlist', { rid: 3, pn: 1, ps: 30 });
  const arr = (r.data && r.data.archives) || [];
  const list = arr.map(mapVideo).filter(v => v.id).filter(v => musicVerdict(v).ok).slice(0, 20);
  return { code: 0, list };
}
/* ---------- 换源：按歌名在 B 站找一首歌来替代放不了的音源 ---------- *
 * 场景：网易云/QQ 歌单里的歌可能没版权、没会员，放不出来。
 * 这时拿「歌名 + 歌手 + 时长」去 B 站搜，挑一条最像的来播。
 *
 * 为什么不直接取第一条或播放量最高：
 *   实测「陈奕迅 十年」第一条是《动态鼓谱》（3万播放），根本不是歌；
 *   「周杰伦 晴天」播放量最高的是 MV 修复版（能用但不是纯音频）。
 *   所以必须做评分：歌名/歌手出现在标题里最加分，时长接近次之，播放量只是微调。
 */

/* 明确不是「一首歌」的标题特征，命中直接淘汰 */
const FALLBACK_BLOCK = /(鼓谱|谱子|曲谱|简谱|吉他谱|钢琴谱|教学|教程|指法|乐理|和弦|扒带|伴奏制作|remix教学|剪辑教程|调音|混音教程|翻跳|舞蹈|挑战|盘点|排行|榜单|TOP\s*\d|十大|合集|合辑|串烧|一小时|1小时|小时循环|纯享|切片|片段合集|鬼畜|搞笑|解说|reaction|直播|录播|回放|相声|有声书|广播剧|播客|电台|助眠|白噪音|素材|无水印|可商用|背景视频)/i;

/* 明显是「音频源」的正面特征 */
const FALLBACK_GOOD = /(无损|Hi-?Res|HIFI|高音质|音质|纯音频|动态歌词|歌词版|完整版|原曲|单曲|官方|MV|4K|1080P)/i;

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[【】\[\]（）()《》""''、,，.。!！?？~～\-—_/\\|:：;；*#@&+]/g, '');
}

/**
 * 给一条 B 站视频打分（越高越像「要找的那首歌」）。
 * @param {object} v       mapVideo 后的视频对象
 * @param {string} title   目标歌名
 * @param {string} artist  目标歌手（可空）
 * @param {number} durSec  目标时长（秒，可空）
 */
function fallbackScore(v, title, artist, durSec) {
  const t = String(v.title || '');
  if (!t) return { score: -999, why: 'no-title' };
  // 硬淘汰：明显不是歌
  if (FALLBACK_BLOCK.test(t)) return { score: -999, why: 'blocked' };
  // 硬淘汰：时长不合理（少于 40 秒或多于 12 分钟）
  const sec = Number(v.durationSec) || 0;
  if (sec && (sec < 40 || sec > 720)) return { score: -999, why: 'duration' };

  const nt = normText(t);
  const nTitle = normText(title);
  const nArtist = normText(artist);
  let score = 0;

  /* 书名号是 B 站音乐视频的强惯例（实测 62.7% 的搜索结果带《》，其中 98% 里面就是歌名）。
   * 所以把《》里的内容单独抽出来做精确比对——比「歌名出现在标题任意位置」可靠得多。 */
  const bookM = String(t).match(/《([^》]{1,50})》/g) || [];
  const books = bookM.map(x => normText(x.replace(/[《》]/g, '')));
  const bookExact = books.some(b => b === nTitle);            // 书名号里一模一样
  const bookContains = books.some(b => b.includes(nTitle) || nTitle.includes(b)); // 书名号里有歌名

  // ① 歌名匹配：优先认书名号里的
  if (bookExact) {
    score += 70;                     // 最强信号：《歌名》完全一致
  } else if (bookContains) {
    score += 55;                     // 《歌名 - 歌手》这类变体
  } else if (nTitle && nt.includes(nTitle)) {
    score += 40;                     // 歌名散落在标题里（可靠度次之）
  } else {
    return { score: -999, why: 'title-miss' };
  }

  // ② 歌手：出现在标题里再加分（很可能就是原曲）
  const artistHit = nArtist && nArtist.length >= 2 && nt.includes(nArtist);
  if (artistHit) score += 30;

  // ③ 时长：和目标时长越接近越可信。差 3 秒内几乎可以肯定是同一首
  if (sec && durSec) {
    const diff = Math.abs(sec - durSec);
    if (diff <= 3) score += 40;
    else if (diff <= 8) score += 28;
    else if (diff <= 15) score += 16;
    else if (diff <= 30) score += 6;
    else if (diff > 60) score -= 25;      // 差太多很可能是翻唱/现场/加长版
  } else if (sec >= 90 && sec <= 420) {
    score += 10;                          // 没有目标时长时，按「像一首歌的长度」给分
  }

  // ④ 标题里的正面信号（无损/官方/歌词版…）
  if (FALLBACK_GOOD.test(t)) score += 12;

  // ⑤ 播放量：只做温和加权，避免把「热门但不对」的顶上来
  const play = Number(v.play) || 0;
  score += Math.min(20, Math.log10(play + 1) * 3);

  return { score, why: 'ok', titleHit: true, artistHit, sec, bookExact };
}

/**
 * 按歌名在 B 站找替代音源。
 * 会并行搜几种关键词组合，汇总后统一打分，取最优（可返回多个候选兜底）。
 */
async function findByTitle(title, artist, durSec, want = 3) {
  const clean = String(title || '').trim();
  if (!clean) return { code: -1, message: '缺少歌名', list: [] };

  // 关键词组合：歌名+歌手最准；纯歌名兜底
  const queries = [];
  const a = String(artist || '').trim();
  if (a && a.length >= 2) queries.push(clean + ' ' + a);
  queries.push(clean);

  const results = await Promise.all(
    queries.map(q => search(q, 1, 30).catch(() => ({ list: [] })))
  );

  // 去重汇总
  const seen = new Set();
  const pool = [];
  for (const r of results) {
    for (const v of (r.list || [])) {
      if (!v || !v.id || seen.has(v.id)) continue;
      seen.add(v.id);
      pool.push(v);
    }
  }
  if (!pool.length) return { code: 0, list: [], total: 0 };

  // 打分排序
  const scored = pool.map(v => {
    const s = fallbackScore(v, clean, a, Number(durSec) || 0);
    return { v, ...s };
  }).filter(x => x.score > 0).sort((x, y) => y.score - x.score);

  const list = scored.slice(0, want).map(x => Object.assign({}, x.v, {
    _score: Math.round(x.score),
    _why: x.why
  }));

  return {
    code: 0,
    list,
    total: scored.length,
    query: queries.join(' / ')
  };
}

/* 搜索联想：只取少量结果，供下拉面板用，优先歌曲类（时长合理、非直播回放） */
async function suggest(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return { code: 0, list: [] };
  const r = await search(kw, 1, 20);
  if (r.code !== 0) return { code: r.code, message: r.message || '联想失败', list: [] };
  const list = (r.list || [])
    .filter(v => !NONMUSIC_TITLE.test(v.title))
    .filter(v => !(v.durationSec && (v.durationSec < 45 || v.durationSec > 720)))
    .filter(v => musicVerdict(v).ok)
    .slice(0, 6);
  return { code: 0, list };
}
async function recommend() {
  const [rank, latest, pool] = await Promise.all([
    bili('/x/web-interface/ranking/v2', { rid: 3, type: 'all' }),
    latestMusic().catch(() => ({ list: [] })),
    radio().catch(() => ({ list: [] }))
  ]);
  const mapList = arr => (arr || []).map(mapVideo).filter(v => v.id);
  // 排行榜同样过滤掉直播回放、ASMR、穿搭排行之类的非音乐条目
  const rankList = mapList(rank.data && rank.data.list).filter(v => musicVerdict(v).ok);
  const newList = (latest.list || []).slice(0, 20);
  // 「热门推荐」不再用全站综合热门（那样会混进大量非音乐视频），改用音乐识别后的池子
  const popular = (pool.list || []).slice(0, 20);
  return {
    rank: rankList,
    newlist: newList,
    popular: popular.length ? popular : rankList.slice(0, 20)
  };
}
async function videoInfo(bvid) {
  const r = await bili('/x/web-interface/view', { bvid });
  if (r.code !== 0 || !r.data) return { code: r.code || -1, message: r.message || '视频信息获取失败' };
  const d = r.data;
  return {
    code: 0, bvid: d.bvid, aid: d.aid, title: d.title,
    author: d.owner && d.owner.name, pic: picUrl(d.pic),
    duration: secToStr(d.duration), durationSec: d.duration,
    desc: stripTags(d.desc || '').slice(0, 200),
    cid: d.cid,
    pages: (d.pages || []).map(p => ({ page: p.page, cid: p.cid, part: p.part, duration: secToStr(p.duration) }))
  };
}
async function playurl(bvid, cid, qn) {
  let r = await bili('/x/player/playurl', {
    bvid, cid: cid || 0, qn: qn || 80, fnval: 16, fnver: 0, fourk: 1
  });
  let d = r.data || {};
  if ((!d.dash || !(d.dash.audio && d.dash.audio.length)) && !d.durl) {
    r = await bili('/x/player/playurl', { bvid, cid: cid || 0, qn: qn || 80, fnval: 4048, fnver: 0, fourk: 1 });
    d = r.data || {};
  }
  if (r.code !== 0) return { code: r.code, message: r.message || '音源解析失败' + (isLogged() ? '' : '（未登录可能受限）') };
  let url = '', bandwidth = 0, desc = '';
  if (d.dash && d.dash.audio && d.dash.audio.length) {
    const best = d.dash.audio.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
    url = best.baseUrl || best.base_url || (best.backupUrl && best.backupUrl[0]) || '';
    bandwidth = best.bandwidth || 0;
    desc = (bandwidth / 1000).toFixed(0) + ' kbps';
  } else if (d.durl && d.durl.length) {
    url = d.durl[0].url; desc = '视频音轨';
  }
  if (!url) return { code: -2, message: '该视频没有可用音频流（可能需登录/会员或地区限制）' };
  const id = crypto.randomBytes(12).toString('hex');
  audioTokens.set(id, { url, at: Date.now() });
  if (audioTokens.size > 200) {
    const cutoff = Date.now() - 6 * 3600 * 1000;
    for (const [k, v] of audioTokens) if (v.at < cutoff) audioTokens.delete(k);
  }
  return { code: 0, id, src: '/audio/' + id, quality: desc, bandwidth, logged: isLogged() };
}
/* ---------- MV ----------
 * 统一三个音源的 MV：
 *   B 站  → 这首歌本身就是视频，直接取 durl（mp4 混流）或 dash 的最高画质视频轨
 *   QQ    → video.VideoDataServer 拿封面/时长，gosrf.Stream.MvUrlProxy 拿多档 mp4
 *   网易云 → /api/mv/detail 的 brs 里直接是多档 mp4 地址
 * 前端只用 /api/mv 一个入口，返回 { available, url, qualities[] }。
 */
const BILI_QN_NAME = { 112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };

async function biliMv(bvid, cidIn) {
  const info = await videoInfo(bvid);
  if (info.code !== 0) return { ok: false, message: info.message || '视频信息读取失败' };
  const cid = cidIn || info.cid;
  let d = null, code = 0;
  // fnval=1 只给 durl（音视频复用 mp4），对 <video> 最省事；拿不到再退回 dash
  for (const fnval of [1, 4048, 16]) {
    const r = await bili('/x/player/playurl', { bvid, cid, qn: 80, fnver: 0, fourk: 1, fnval });
    if (r.code === 0 && r.data) { d = r.data; break; }
    code = r.code || -1;
  }
  if (!d) return { ok: false, message: 'B 站视频流解析失败（' + code + '）' };
  if (d.durl && d.durl.length) {
    const durs = d.durl.filter(x => x && x.url).sort((a, b) => (b.size || 0) - (a.size || 0));
    if (durs.length) {
      return {
        ok: true, kind: '原生视频', mime: 'video/mp4', referer: 'https://www.bilibili.com/',
        url: durs[0].url,
        cover: info.pic, title: info.title, author: info.author,
        duration: info.durationSec || 0,
        qualities: [{ key: 'qn' + (d.quality || 80), name: BILI_QN_NAME[d.quality] || ('画质 ' + (d.quality || 80)), url: durs[0].url }]
      };
    }
  }
  const vs = (d.dash && d.dash.video) || [];
  if (!vs.length) return { ok: false, message: '这个视频没有可播放的画质（可能需登录或大会员）' };
  const seen = {};
  vs.slice().sort((a, b) => (b.id || 0) - (a.id || 0)).forEach(v => {
    const key = 'q' + (v.id || 0);
    if (seen[key]) return;
    seen[key] = { key, name: BILI_QN_NAME[v.id] || ((v.id || 0) + 'P'), url: v.baseUrl || v.base_url || (v.backupUrl && v.backupUrl[0]) || '' };
  });
  const qs = Object.values(seen).filter(x => x.url);
  if (!qs.length) return { ok: false, message: '这个视频没有可播放的画质' };
  return {
    ok: true, kind: '原生视频', mime: 'video/mp4', referer: 'https://www.bilibili.com/',
    url: qs[0].url, cover: info.pic, title: info.title, author: info.author,
    duration: info.durationSec || 0, qualities: qs
  };
}

async function qqMv(mid, vidIn) {
  let vid = String(vidIn || '').trim();
  // 前端没带 vid 时自己查：歌曲详情接口里就有 vid
  if (!vid && mid) {
    try {
      const r = await fetch('https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=' + encodeURIComponent(mid) + '&format=json&platform=yqq&needNewCode=0',
        { headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' } });
      const j = await r.json();
      const d = (j.data && j.data[0]) || {};
      vid = String(d.vid || (d.mv && d.mv.vid) || '');
      if (!vid) return { ok: false, message: '这首歌没有 MV' };
    } catch (e) { return { ok: false, message: '查询 MV 失败：' + e.message }; }
  }
  if (!vid) return { ok: false, message: '缺少 MV 标识' };
  const comm = { ct: 24, cv: 4747474, v: 4747474, format: 'json', platform: 'yqq.json', needNewCode: 1, uin: '0', g_tk_new_20200303: 5381, g_tk: 5381 };
  const body = {
    comm,
    req_0: { module: 'video.VideoDataServer', method: 'get_video_info_batch', param: { vidlist: [vid], required: ['vid', 'duration', 'cover_pic', 'video_switch', 'msd', 'name', 'desc'] } },
    req_1: { module: 'gosrf.Stream.MvUrlProxy', method: 'GetMvUrls', param: { vids: [vid], request_typet: 10001 } }
  };
  let j = null;
  for (const api of ['https://u.y.qq.com/cgi-bin/musicu.fcg', 'https://u6.y.qq.com/cgi-bin/musicu.fcg']) {
    try {
      const r = await fetch(api, { method: 'POST', headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      j = await r.json();
      if (j && j.req_1 && j.req_1.data) break;
    } catch (e) { j = null; }
  }
  if (!j || !j.req_1 || !j.req_1.data) return { ok: false, message: 'QQ 音乐 MV 地址获取失败' };
  const info = (j.req_0 && j.req_0.data && j.req_0.data[vid]) || {};
  const mp4 = ((j.req_1.data[vid] || {}).mp4) || [];
  // filetype：10 标清 / 20 高清 / 30 超清 / 40 蓝光 / 50 臻品；code≠0 表示无权限（会员）
  const NAME = { 10: '标清', 20: '高清', 30: '超清', 40: '蓝光', 50: '臻品' };
  const qualities = mp4.filter(m => m && m.code === 0)
    .map(m => ({ key: 'ft' + m.filetype, name: NAME[m.filetype] || ('画质 ' + m.filetype), url: (m.freeflow_url && m.freeflow_url[0]) || (m.url && m.url[0]) || '', size: m.fileSize || 0 }))
    .filter(x => x.url)
    .sort((a, b) => (b.size || 0) - (a.size || 0));
  if (!qualities.length) {
    const needVip = mp4.some(m => m && m.code === 1000);
    return { ok: false, message: needVip ? '这个 MV 需要会员才能播放' : 'MV 地址解析失败，稍后再试' };
  }
  return {
    ok: true, kind: 'MV（视频）', mime: 'video/mp4', referer: 'https://y.qq.com/',
    url: qualities[0].url, cover: info.cover_pic || '', title: info.name || '',
    author: String(info.desc || '').split(' - ')[0], duration: Number(info.duration) || 0,
    qualities: qualities.map(q => ({ key: q.key, name: q.name, url: q.url }))
  };
}

async function ncMv(mvid) {
  const id = String(mvid || '').replace(/^nc-/, '').trim();
  if (!id) return { ok: false, message: '缺少 MV 标识' };
  let j = null;
  try {
    const r = await fetch('https://music.163.com/api/mv/detail?id=' + encodeURIComponent(id),
      { headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' } });
    j = await r.json();
  } catch (e) { return { ok: false, message: '网易云 MV 读取失败：' + e.message }; }
  const d = (j && j.data) || {};
  const brs = d.brs || {};
  // brs 是 { "240": url, "480": url, ... }，键就是清晰度（P）
  const qualities = Object.keys(brs)
    .filter(k => brs[k])
    .map(k => ({ key: 'br' + k, name: (Number(k) || 0) + 'P', url: String(brs[k]), p: Number(k) || 0 }))
    .sort((a, b) => b.p - a.p);
  if (!qualities.length) {
    // 有些 MV 详情不带 brs，退回独立的 url 接口
    try {
      const r2 = await fetch('https://music.163.com/api/mv/url?id=' + encodeURIComponent(id) + '&r=1080',
        { headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' } });
      const j2 = await r2.json();
      const u = (j2 && j2.data && (j2.data.url || (j2.data.urls && j2.data.urls[0]))) || '';
      if (u) return { ok: true, kind: 'MV（视频）', mime: 'video/mp4', referer: 'https://music.163.com/', url: u, cover: d.cover || '', title: d.name || '', author: d.artistName || '', duration: Math.round((d.duration || 0) / 1000), qualities: [{ key: 'url', name: '默认', url: u }] };
    } catch (e) {}
    return { ok: false, message: '这个 MV 暂时没有可播放的地址' };
  }
  return {
    ok: true, kind: 'MV（视频）', mime: 'video/mp4', referer: 'https://music.163.com/',
    url: qualities[0].url, cover: (d.cover || '').replace(/^http:/, 'https:'), title: d.name || '',
    author: d.artistName || '', duration: Math.round((d.duration || 0) / 1000),
    qualities: qualities.map(q => ({ key: q.key, name: q.name, url: q.url }))
  };
}

async function mvInfo(source, opts) {
  const src = String(source || 'bili').toLowerCase();
  const id = String(opts.id || '');
  let r;
  if (src === 'qq') r = await qqMv(opts.mid || id.replace(/^qq-/, ''), opts.vid);
  else if (src === 'nc' || src === 'netease') r = await ncMv(opts.mvid || opts.ncmv || id);
  else r = await biliMv(id.replace(/^bili-/, ''), opts.cid);
  if (!r.ok) return { code: 0, available: false, message: r.message || '这首歌没有 MV', source: src };
  // 切换画质：?q=key 时直接返回那一档的本地代理地址
  const all = r.qualities || [];
  const want = String(opts.q || '');
  const pick = want ? (all.find(x => x.key === want) || all[0]) : all[0];
  const local = addVideoToken(pick.url, { mime: r.mime, referer: r.referer });
  return {
    code: 0, available: true, source: src,
    kind: r.kind, url: local, cover: r.cover || '', title: r.title || '',
    author: r.author || '', duration: r.duration || 0,
    qualities: all.map((q, i) => ({ key: q.key, name: q.name, url: i === 0 && !want ? local : '/api/mv?source=' + src + '&id=' + encodeURIComponent(id) + (opts.cid ? '&cid=' + opts.cid : '') + '&q=' + encodeURIComponent(q.key) }))
  };
}

async function subtitles(bvid, cid) {  const r = await bili('/x/player/v2', { bvid, cid });
  const d = (r.data && r.data.data) || {};
  const list = (d.subtitle && d.subtitle.subtitles) || [];
  let sub = list.find(s => /zh-CN|zh-Hans|中文/i.test(s.lan || '')) || list[0];
  if (!sub && d.subtitle && d.subtitle.ai_subtitle) sub = d.subtitle.ai_subtitle;
  if (!sub || !sub.subtitle_url) return { code: 0, lines: [], lan: '' };
  let url = String(sub.subtitle_url);
  if (url.startsWith('//')) url = 'https:' + url;
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' } });
    const txt = await resp.text();
    const obj = JSON.parse(txt);
    const body = obj.body || [];
    const lines = body.map(b => ({ t: Number(b.from) || 0, text: String(b.content || '').replace(/<[^>]*>/g, '') })).filter(x => x.text);
    return { code: 0, lan: sub.lan_doc || sub.lan || '', lines };
  } catch (e) { return { code: 0, lines: [], lan: '', message: '字幕读取失败' }; }
}
async function favFolders() {
  if (!isLogged()) return { code: -1, message: '请先登录' };
  const mid = cookies.DedeUserID;
  const r = await bili('/x/v3/fav/folder/created/list-all', { up_mid: mid, jsonp: 'jsonp' });
  if (r.code !== 0) return { code: r.code, message: r.message || '收藏夹读取失败' };
  const list = ((r.data && r.data.list) || []).map(f => ({ id: f.id, name: f.title, count: f.media_count, cover: picUrl(f.cover) }));
  return { code: 0, list };
}
async function favSongs(mediaId, page = 1) {
  if (!isLogged()) return { code: -1, message: '请先登录' };
  const r = await bili('/x/v3/fav/resource/list', { media_id: mediaId, pn: page, ps: 20, platform: 'web' });
  if (r.code !== 0) return { code: r.code, message: r.message || '收藏夹内容读取失败' };
  const list = ((r.data && r.data.medias) || []).filter(m => m.bvid).map(m => ({
    id: m.bvid, bvid: m.bvid, title: stripTags(m.title), author: stripTags(m.owner && m.owner.name),
    pic: picUrl(m.cover), duration: secToStr(m.duration), durationSec: m.duration
  }));
  return { code: 0, list, hasMore: !!(r.data && r.data.has_more) };
}

/* ---------- 评论（B 站） ---------- */
function fmtDate(sec) {
  const n = Number(sec) || 0;
  if (!n) return '';
  const d = new Date(n * 1000);
  const p = v => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
async function comments(bvid, page = 1) {
  const info = await videoInfo(bvid);
  if (info.code !== 0 || !info.aid) return { code: info.code || -1, message: info.message || '视频信息读取失败', list: [] };
  const r = await bili('/x/v2/reply', { oid: info.aid, type: 1, ps: 20, pn: page, sort: 2, nohot: 0 });
  if (r.code !== 0) return { code: r.code, message: r.message || '评论读取失败（可能是充电专属/已关闭评论区）', list: [] };
  const d = r.data || {};
  const mapOne = c => ({
    id: c.rpid || c.rpid_str,
    user: stripTags((c.member && (c.member.uname || c.member.name)) || 'B 站用户'),
    avatar: picUrl((c.member && c.member.avatar) || ''),
    text: stripTags((c.content && (c.content.message || c.content.jump_url)) || '').replace(/\[[^\]]{1,8}\]/g, '').trim(),
    like: c.like || 0,
    time: fmtDate(c.ctime),
    replies: ((c.replies || []).filter(x => x && x.content).slice(0, 3)).map(x => ({
      user: stripTags((x.member && x.member.uname) || ''),
      text: stripTags(x.content.message || '').replace(/\[[^\]]{1,8}\]/g, '').trim()
    }))
  });
  let list = [];
  if (Number(page) === 1) list = (d.hots || []).map(c => Object.assign(mapOne(c), { hot: 1 }));
  const seen = new Set(list.map(x => x.id));
  list = list.concat((d.replies || []).filter(c => !seen.has(c.rpid)).map(mapOne));
  const total = (d.page && d.page.acount) || list.length;
  return { code: 0, list, total, page: Number(page), more: list.length >= 20 && list.length < total };
}

function getLibrary() { return readJSON(LIB_FILE, { favorites: [], history: [], playlists: [], settings: { theme: 'dark', quality: 'high' } }); }function saveLibrary(body) { writeJSON(LIB_FILE, body); return { ok: true }; }

/* ---------- HTTP 服务（静态 + API + 音频代理） ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' };
function sendJSON(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

/* ---------- 结构化异常日志 ----------
 * 前端 JS 报错 / 接口失败统一落到 data/app-error.log，便于定位"没生效"类问题。
 * 单文件上限 512KB，超出时保留后半段，避免长期运行撑爆磁盘。 */
const ERROR_LOG = path.join(DATA_DIR, 'app-error.log');
const ERROR_LOG_MAX = 512 * 1024;
function logError(level, source, message, detail) {
  try {
    ensureDir();
    const ts = new Date().toISOString();
    const safe = s => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, 500);
    const line = '[' + ts + '] [' + safe(level) + '] [' + safe(source) + '] ' + safe(message)
      + (detail ? ' | ' + safe(typeof detail === 'string' ? detail : JSON.stringify(detail)) : '') + '\n';
    let stat = 0;
    try { stat = fs.statSync(ERROR_LOG).size; } catch (e) {}
    let content = line;
    if (stat > ERROR_LOG_MAX) {
      try {
        const buf = fs.readFileSync(ERROR_LOG);
        const tail = buf.slice(Math.floor(ERROR_LOG_MAX / 2)).toString('utf8');
        const nl = tail.indexOf('\n');
        content = (nl >= 0 ? tail.slice(nl + 1) : tail) + line;
      } catch (e) {}
    }
    fs.appendFileSync(ERROR_LOG, content, 'utf8');
  } catch (e) {}
}

function serveStatic(res, pathname) {
  let file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(SRC_DIR, file);
  if (!full.startsWith(SRC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}
/* 音源降级：图床挂了/防盗链/URL 失效时返回的统一占位封面（音符），
 * 保证封面永不白屏。SVG 内嵌，零外部依赖。 */
const COVER_PLACEHOLDER_SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'>" +
  "<rect width='240' height='240' fill='#241c17'/>" +
  "<circle cx='120' cy='120' r='46' fill='none' stroke='#7a6353' stroke-width='9'/>" +
  "<circle cx='120' cy='120' r='10' fill='#7a6353'/></svg>";
function sendPlaceholderImage(res) {
  res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
  res.end(COVER_PLACEHOLDER_SVG);
}
/* 封面本地缓存：抓过的图落盘，断网/图床挂了也能显示旧图。
 * 目录 data/cache/img，文件名 = md5(url)，另存 .type 记录 content-type。 */
const IMG_CACHE_DIR = path.join(DATA_DIR, 'cache', 'img');
const IMG_CACHE_TTL = 7 * 24 * 3600 * 1000;   // 7 天
function imgCachePath(url) { return path.join(IMG_CACHE_DIR, md5(url)); }
function readImgCache(url, allowStale) {
  try {
    const f = imgCachePath(url);
    const stat = fs.statSync(f);
    if (!allowStale && Date.now() - stat.mtimeMs > IMG_CACHE_TTL) return null;
    const buf = fs.readFileSync(f);
    if (!buf.length) return null;
    let type = 'image/jpeg';
    try { type = fs.readFileSync(f + '.type', 'utf8') || type; } catch (e) {}
    return { buf, type };
  } catch (e) { return null; }
}
function writeImgCache(url, buf, type) {
  try {
    fs.mkdirSync(IMG_CACHE_DIR, { recursive: true });
    const f = imgCachePath(url);
    fs.writeFileSync(f, buf);
    fs.writeFileSync(f + '.type', type || 'image/jpeg');
  } catch (e) {}
}
function sendImgBuf(res, buf, type, maxAge) {
  res.writeHead(200, { 'Content-Type': type || 'image/jpeg', 'Cache-Control': 'public, max-age=' + (maxAge || 86400) });
  res.end(buf);
}
async function proxyImage(req, res, target) {
  // 白名单要覆盖所有音源的图床：B 站（hdslb/bilivideo）、网易云（126.net）、QQ 音乐（gtimg/qqmusic）
  // 与 QQ 头像（qlogo.cn）。漏一个域名，封面就会整片空白，且页面不报错。
  // 降级：URL 非法也返回占位图而非 400，避免前端 <img> 拿到错误响应后空白。
  if (!target || !/^https?:\/\/(?:[\w-]+\.)?(?:hdslb\.com|bilivideo\.com|bilibili\.com|music\.126\.net|gtimg\.cn|qqmusic\.qq\.com|qlogo\.cn|y\.qq\.com|qq\.com)\//i.test(target)) {
    return sendPlaceholderImage(res);
  }
  // 1) 命中未过期缓存 → 直接返回
  const cached = readImgCache(target, false);
  if (cached) return sendImgBuf(res, cached.buf, cached.type);
  try {
    const ref = /126\.net/.test(target) ? 'https://music.163.com/'
      : (/(gtimg|qlogo|qq)\.(cn|com)/i.test(target) ? 'https://y.qq.com/' : 'https://www.bilibili.com/');
    const r = await fetch(target, { headers: { 'User-Agent': UA, 'Referer': ref }, redirect: 'follow' });
    if (!r.ok) {
      // 2) 抓取失败 → 退回旧缓存（哪怕过期），再没有才用占位图
      const stale = readImgCache(target, true);
      return stale ? sendImgBuf(res, stale.buf, stale.type, 300) : sendPlaceholderImage(res);
    }
    const type = r.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await r.arrayBuffer());
    writeImgCache(target, buf, type);
    return sendImgBuf(res, buf, type);
  } catch (e) {
    const stale = readImgCache(target, true);
    if (!res.headersSent) return stale ? sendImgBuf(res, stale.buf, stale.type, 300) : sendPlaceholderImage(res);
    res.end();
  }
}
async function proxyAudio(req, res, id) {
  const token = audioTokens.get(id);
  if (!token) { res.writeHead(404); res.end('音源不存在或已过期'); return; }
  const isNC = !!token.netease;
  const referer = token.qq ? 'https://y.qq.com/' : (isNC ? 'https://music.163.com/' : 'https://www.bilibili.com/');
  const headers = { 'User-Agent': UA, 'Referer': referer };
  if (req.headers.range) headers.Range = req.headers.range;

  let dead = false;
  let upstream = null;
  let nodeStream = null;
  const kill = () => {
    if (dead) return;
    dead = true;
    try { if (nodeStream) nodeStream.destroy(); } catch (e) {}
    try { if (upstream) upstream.destroy(); } catch (e) {}
  };
  // 播放器暂停/切歌/拖进度都会断开连接：把上游一起掐掉，
  // 否则每次拖动都留一个挂着的连接，攒多了会把引擎连接池占满 —— 表现就是越听越卡。
  res.on('close', () => { if (!res.writableEnded) kill(); });

  try {
    upstream = await fetch(token.url, { headers, redirect: 'follow' });
    if (dead) { try { upstream.body && upstream.body.cancel(); } catch (e) {} return; }
    if (!upstream.ok && upstream.status !== 206) {
      res.writeHead(upstream.status); res.end('音源请求失败 ' + upstream.status); return;
    }
    const out = {
      'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600'
    };
    const len = upstream.headers.get('content-length'); if (len) out['Content-Length'] = len;
    const cr = upstream.headers.get('content-range'); if (cr) out['Content-Range'] = cr;
    res.writeHead(upstream.status === 206 ? 206 : 200, out);
    if (!upstream.body) { res.end(); return; }

    // ⚠️ 关键：用 pipeline 代替 pipe。
    // 纯 pipe 不处理背压，上游会一口气把数据推给下游，node 缓冲撑爆后表现为
    // 「播放一卡一卡、偶尔停住」，弱网和长音频尤其明显。
    // pipeline 会把下游的背压传回上游，让下载速度跟着播放速度走。
    nodeStream = Readable.fromWeb(upstream.body);
    await new Promise((resolve) => {
      pipeline(nodeStream, res, (err) => {
        if (err && !dead) { try { if (!res.headersSent) res.writeHead(502); res.end(); } catch (e) {} }
        resolve();
      });
    });
  } catch (e) {
    if (!res.headersSent) res.writeHead(502);
    try { res.end('音源代理失败: ' + e.message); } catch (x) {}
  }
}
/* 视频代理：MV 动辄几十 MB，必须原样转发 Range 才能拖动进度条。
 * <video> 在切换/关闭时会主动中止请求，这里要把上游请求一起取消，
 * 否则每次拖动都留一个挂着的连接，多了会把引擎的连接池占满。 */
async function proxyVideo(req, res, id) {
  const tk = videoTokens.get(id);
  if (!tk) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('视频不存在或已过期'); return; }
  const headers = { 'User-Agent': UA, 'Referer': tk.referer || 'https://www.bilibili.com/' };
  if (req.headers.range) headers.Range = req.headers.range;
  let dead = false;
  let upstream = null;   // 上游 body 的可读流，用来主动断流
  const kill = () => {
    if (dead) return;
    dead = true;
    try { if (upstream) upstream.destroy(); } catch (e) {}
  };
  // 前端只是暂停/切歌就会断开：这里把上游一起掐掉，避免连接一直挂着。
  res.on('close', () => { if (!res.writableEnded) kill(); });
  try {
    const r = await fetch(tk.url, { headers, redirect: 'follow' });
    if (dead || res.writableEnded) { try { if (r.body) r.body.cancel(); } catch (e) {} return; }
    if (!r.ok && r.status !== 206) {
      res.writeHead(r.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('视频请求失败 ' + r.status);
      return;
    }
    const out = {
      'Content-Type': r.headers.get('content-type') || tk.mime || 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    };
    for (const k of ['content-length', 'content-range']) {
      const v = r.headers.get(k);
      if (v) out[k === 'content-length' ? 'Content-Length' : 'Content-Range'] = v;
    }
    res.writeHead(r.status === 206 ? 206 : 200, out);
    if (!r.body) { res.end(); return; }
    upstream = Readable.fromWeb(r.body);
    upstream.on('error', () => {});   // 断流是正常路径，别让它变成未捕获异常
    upstream.pipe(res);
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    try { res.end('视频代理失败: ' + e.message); } catch (x) {}
  }
}
/* 登记一个视频流，返回给前端用的本地地址 */
function addVideoToken(url, opts) {
  const id = crypto.randomBytes(12).toString('hex');
  videoTokens.set(id, Object.assign({ url, at: Date.now() }, opts || {}));
  const cutoff = Date.now() - 4 * 3600 * 1000;
  for (const [k, v] of videoTokens) if (v.at < cutoff) videoTokens.delete(k);
  return '/video/' + id;
}

function createServer() {  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    try {
      if (p.startsWith('/audio/')) return await proxyAudio(req, res, decodeURIComponent(p.slice(7)));
      if (p.startsWith('/video/')) return await proxyVideo(req, res, decodeURIComponent(p.slice(7)));
      if (p === '/img') return await proxyImage(req, res, u.searchParams.get('url'));
      if (p === '/api/status') {
        const prof = await getProfile();
        return sendJSON(res, { logged: isLogged(), profile });
      }
      // 当前版本（供设置页显示 / 更新检查比对）
      if (p === '/api/version') {
        let v = '';
        for (const f of [path.join(__dirname, 'version.txt'), path.join(__dirname, '..', 'version.txt')]) {
          try { v = fs.readFileSync(f, 'utf8').trim(); if (v) break; } catch (e) {}
        }
        return sendJSON(res, { version: v || '0.0.0.0' });
      }
      // 检查 GitHub Releases 是否有新版本（repo 格式 owner/name，由设置页传入）
      if (p === '/api/update/check') {
        const repo = String(u.searchParams.get('repo') || '').trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return sendJSON(res, { ok: false, message: '仓库格式应为 owner/repo' });
        try {
          const r = await fetch('https://api.github.com/repos/' + encodeURI(repo) + '/releases/latest', {
            headers: { 'User-Agent': 'OrangeJuiceMusic-Updater', 'Accept': 'application/vnd.github+json' }
          });
          if (r.status === 404) {
            // 仓库存在但没发过 Release → 区分提示，避免用户以为填错地址
            try {
              const rr = await fetch('https://api.github.com/repos/' + encodeURI(repo), {
                headers: { 'User-Agent': 'OrangeJuiceMusic-Updater', 'Accept': 'application/vnd.github+json' }
              });
              if (rr.ok) return sendJSON(res, { ok: false, message: '仓库已找到，但还没有发布版本（暂无 Release）' });
            } catch (e) {}
            return sendJSON(res, { ok: false, message: '仓库不存在或无法访问' });
          }
          if (!r.ok) return sendJSON(res, { ok: false, message: 'GitHub 返回 ' + r.status });
          const rel = await r.json();
          const tag = String(rel.tag_name || '').replace(/^v/i, '');
          const asset = (rel.assets || []).find(a => /\.msix$/i.test(a.name || ''));
          return sendJSON(res, {
            ok: true, tag, name: rel.name || '',
            body: String(rel.body || '').slice(0, 2000),
            page: rel.html_url,
            downloadUrl: asset ? asset.browser_download_url : '',
            publishedAt: rel.published_at
          });
        } catch (e) { return sendJSON(res, { ok: false, message: '网络异常：' + e.message }); }
      }
      // 自动更新：启动后台下载 / 查进度 / 重置 / 打开已下载的安装包
      if (p === '/api/update/download') {
        const repo = String(u.searchParams.get('repo') || '').trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return sendJSON(res, { ok: false, message: '仓库格式应为 owner/repo' });
        return sendJSON(res, { ok: true, state: updater.startDownload(repo) });
      }
      if (p === '/api/update/progress') return sendJSON(res, { ok: true, state: updater.getState() });
      if (p === '/api/update/reset') { updater.setIdle(); return sendJSON(res, { ok: true }); }
      if (p === '/api/update/install') {
        const s = updater.getState();
        if (s.status !== 'ready' || !s.file || !fs.existsSync(s.file))
          return sendJSON(res, { ok: false, message: '安装包尚未就绪' });
        // 只交给宿主打开，宿主负责 ShellExecute（会弹 UAC，属于 Windows 安全机制）
        return sendJSON(res, { ok: true, file: s.file });
      }
      if (p === '/api/qr/generate') return sendJSON(res, await qrGenerate());
      if (p === '/api/qr/poll') return sendJSON(res, await qrPoll(u.searchParams.get('key')));
      if (p === '/api/logout') return sendJSON(res, await logout());
      if (p === '/api/search') return sendJSON(res, await search(u.searchParams.get('keyword') || '', Number(u.searchParams.get('page')) || 1, 30));
      if (p === '/api/suggest') return sendJSON(res, await suggest(u.searchParams.get('keyword') || ''));
      // 换源：按歌名+歌手+时长在 B 站找替代音源（网易云/QQ 没版权时用）
      if (p === '/api/fallback') return sendJSON(res, await findByTitle(
        u.searchParams.get('title') || '',
        u.searchParams.get('artist') || '',
        Number(u.searchParams.get('duration')) || 0,
        Number(u.searchParams.get('want')) || 3
      ).catch(e => ({ code: -1, message: e.message, list: [] })));
      if (p === '/api/radio') return sendJSON(res, await radio(u.searchParams.get('refresh') === '1'));
      if (p === '/api/recommend') return sendJSON(res, await recommend());
      if (p === '/api/video') return sendJSON(res, await videoInfo(u.searchParams.get('bvid')));
      if (p === '/api/playurl') return sendJSON(res, await playurl(u.searchParams.get('bvid'), u.searchParams.get('cid'), Number(u.searchParams.get('qn')) || 80));
      if (p === '/api/mv') {
        const q = u.searchParams;
        return sendJSON(res, await mvInfo(q.get('source') || 'bili', {
          id: q.get('id') || '', mid: q.get('mid') || '', vid: q.get('vid') || '',
          mvid: q.get('mvid') || '', cid: q.get('cid') || '', q: q.get('q') || ''
        }).catch(e => ({ code: -1, available: false, message: e.message })));
      }
      if (p === '/api/subtitle') return sendJSON(res, await subtitles(u.searchParams.get('bvid'), u.searchParams.get('cid')));
      if (p === '/api/fav/folders') return sendJSON(res, await favFolders());
      if (p === '/api/fav/songs') return sendJSON(res, await favSongs(u.searchParams.get('media_id'), Number(u.searchParams.get('page')) || 1));
      // 评论：按音源分流（B 站 / 网易云 / QQ 音乐）
      if (p === '/api/comments') {
        const src = String(u.searchParams.get('source') || 'bili').toLowerCase();
        const id = u.searchParams.get('id') || '';
        const page = Number(u.searchParams.get('page')) || 1;
        if (!id) return sendJSON(res, { code: -1, message: '缺少歌曲标识' });
        if (src === 'qq') return sendJSON(res, await qq.comments(id, page, u.searchParams.get('cursor') || '')
          .catch(e => ({ code: -1, message: e.message, list: [] })));
        return sendJSON(res, src === 'nc' ? await netease.comments(id, page) : await comments(id, page));
      }
      // 网易云源
      const ncHandled = await netease.handle(p, u, o => sendJSON(res, o));
      if (ncHandled !== false) return;
      // QQ 音乐源（扫码登录 + 我的歌单 + 播放地址）
      if (p === '/api/qq/stream') {
        const mid = String(u.searchParams.get('id') || '').replace(/^qq-/, '');
        const r = await qq.songUrl(mid);
        if (r.code !== 0) return sendJSON(res, r);
        const id = crypto.randomBytes(12).toString('hex');
        audioTokens.set(id, { url: r.url, at: Date.now(), qq: true });
        return sendJSON(res, { code: 0, src: '/audio/' + id, quality: r.quality });
      }
      const qqHandled = await qq.handle(p, u, o => sendJSON(res, o));
      if (qqHandled !== false) return;
      // 网易云音源统一代理：设置一个短期 token
      if (p === '/api/nc/stream') {
        const r = await netease.songUrl(u.searchParams.get('id'), u.searchParams.get('level'));
        if (r.code !== 0) return sendJSON(res, r);
        const id = crypto.randomBytes(12).toString('hex');
        audioTokens.set(id, { url: r.url, at: Date.now(), netease: true });
        return sendJSON(res, { code: 0, src: '/audio/' + id, quality: r.quality });
      }
      // 结构化日志上报（前端 JS 异常 / 接口失败）
      if (p === '/api/log' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { if (body.length < 8192) body += c; });
        req.on('end', () => {
          try {
            const o = JSON.parse(body);
            logError(o.level || 'error', o.source || 'frontend', o.message || '', o.detail);
          } catch (e) {}
          sendJSON(res, { ok: true });
        });
        return;
      }
      if (p === '/api/log' && req.method === 'GET') {
        let text = '';
        try { text = fs.readFileSync(ERROR_LOG, 'utf8'); } catch (e) {}
        return sendJSON(res, { ok: true, text: text.slice(-60000) });
      }
      // 下载管理
      const dlSend = o => sendJSON(res, o);
      const dlHandled = await download.handle(p, u, req, res, dlSend, audioTokens);
      if (dlHandled !== false) return;
      if (p === '/api/library' && req.method === 'GET') return sendJSON(res, getLibrary());
      if (p === '/api/library' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => { try { sendJSON(res, saveLibrary(JSON.parse(body))); } catch (e) { sendJSON(res, { ok: false, message: '保存失败' }); } });
        return;
      }
      if (p.startsWith('/api/')) return sendJSON(res, { code: -404, message: '接口不存在' }, 404);
      return serveStatic(res, p);
    } catch (e) {
      logError('error', 'server', p + ' → ' + (e && e.message || '服务异常'), e && e.stack);
      if (!res.headersSent) sendJSON(res, { code: -500, message: e.message || '服务异常' }, 500);
      else res.end();
    }
  });
  return server;
}
module.exports = { createServer, getLibrary, API, isLogged, logError };
