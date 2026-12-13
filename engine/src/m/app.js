/* 橙汁音乐 · 移动端独立界面逻辑
 * 只走本地引擎的 /api/*，与桌面端共用同一套后端。
 * 状态持久化到 localStorage：Activity 重建/页面重载后恢复播放，根治 P0。 */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const audio = $('#audio');

/* ---------- 常量与工具 ---------- */
const COVER_PH = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#ffc061'/><stop offset='.5' stop-color='#ff8a3d'/><stop offset='1' stop-color='#f4681c'/></linearGradient></defs><rect width='240' height='240' fill='#2a211b'/><circle cx='120' cy='126' r='66' fill='url(#g)'/><ellipse cx='96' cy='98' rx='20' ry='12' fill='#fff' opacity='.3' transform='rotate(-34 96 98)'/><path d='M121 62c6-26 32-38 55-32-3 26-26 46-55 41z' fill='#4fb763'/></svg>");
document.addEventListener('error', e => {
  const el = e.target;
  if (el && el.tagName === 'IMG' && el.src !== COVER_PH) {
    el.src = COVER_PH;
    queueMicrotask(() => { el.style.opacity = '1'; el.style.visibility = 'visible'; el.style.display = ''; });
  }
}, true);

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function ico(name) { return '<svg class="ico"><use href="#i-' + name + '"/></svg>'; }
function pic(u) {
  const s = String(u || '');
  if (!s) return COVER_PH;
  return /hdslb\.com|bilivideo\.com|music\.126\.net|gtimg\.cn|qqmusic\.qq\.com|qlogo\.cn|y\.qq\.com/i.test(s)
    ? '/img?url=' + encodeURIComponent(s) : s;
}
function secStr(s) { s = Math.max(0, Math.floor(Number(s) || 0)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }
function songSource(s) {
  if (!s) return 'bili';
  const o = String(s.originSource || s.source || '').toLowerCase();
  if (o === 'netease' || o === 'nc') return 'netease';
  if (o === 'qq') return 'qq';
  if (o === 'bili' || o === 'bilibili') return 'bili';
  const id = String(s.id || '');
  if (id.startsWith('nc-')) return 'netease';
  if (id.startsWith('qq-')) return 'qq';
  return 'bili';
}
const srcName = s => s === 'netease' ? '网易云' : (s === 'qq' ? 'QQ' : 'B站');

let toastTimer = null;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
}
async function api(path, opts) {
  try { const r = await fetch(path, opts); return await r.json(); }
  catch (e) { toast('网络异常'); return { code: -1, message: e.message }; }
}

/* ---------- 状态 ---------- */
const store = {
  get(k, def) { try { const v = localStorage.getItem('cz_' + k); return v == null ? def : JSON.parse(v); } catch (e) { return def; } },
  set(k, v) { try { localStorage.setItem('cz_' + k, JSON.stringify(v)); } catch (e) {} }
};
let library = store.get('library', null) || { favorites: [], history: [], playlists: [], settings: {} };
let queue = store.get('queue', []);
let qIndex = store.get('qIndex', -1);
let current = store.get('current', null);
let mode = store.get('mode', 0);              // 0 顺序 1 单曲 2 随机
let lyricLines = [], lyricActive = -1;
let searchSrc = 'bili', rankSrc = 'bili';
let rankCache = [], recCache = [];
let searchResults = [], searchKeyword = '', searchReq = 0;
let lyricReq = 0, playReq = 0;
let playerOpen = false, seekDragging = false;
let backStack = [];
// 偏好设置：主题 + 推荐音源（对齐 PC 端 library.settings）
library.settings = Object.assign({ theme: 'dark', radioSource: ['bili', 'nc', 'qq'] }, library.settings || {});
if (!Array.isArray(library.settings.radioSource) || !library.settings.radioSource.length) library.settings.radioSource = ['bili', 'nc', 'qq'];
const LOGIN_SOURCES = [
  { k: 'nc',   name: '网易云', statusApi: '/api/nc/status' },
  { k: 'qq',   name: 'QQ音乐', statusApi: '/api/qq/status' },
  { k: 'bili', name: 'B站',    statusApi: '/api/status' }
];

const MODE_ICON = ['repeat', 'repeat1', 'shuffle'];

/* ---------- 持久化 ---------- */
function saveLibrary() { store.set('library', library); }
function saveQueue() { store.set('queue', queue); store.set('qIndex', qIndex); store.set('current', current); }
function isLiked(id) { return library.favorites.some(s => s.id === id); }
function toggleLike(song) {
  if (!song) return;
  const i = library.favorites.findIndex(s => s.id === song.id);
  if (i >= 0) { library.favorites.splice(i, 1); toast('已取消收藏'); }
  else { library.favorites.unshift({ ...song }); toast('已加入我喜欢的'); }
  saveLibrary(); refreshLikeUI(); renderListPage();
}
function addHistory(song) {
  if (!song) return;
  library.history = [song, ...library.history.filter(s => s.id !== song.id)].slice(0, 100);
  saveLibrary();
}

/* ============ 发现页 ============ */
let rankAll = [];          // 榜单全量数据
let rankOffset = 0;        // 换一批偏移
let rankLimit = 20;        // 当前展示条数（加载更多递增）
let recBatch = 0;          // 推荐换一批轮转计数
async function loadRank(src, keepOffset) {
  rankSrc = src;
  if (!keepOffset) { rankOffset = 0; rankLimit = 20; }
  const el = $('#rankList');
  el.innerHTML = '<div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div>';
  let list = [];
  try {
    if (src === 'qq') { const r = await api('/api/qq/toplist?id=26&n=100'); list = (r && (r.list || r.songs)) || []; }
    else if (src === 'nc') { const r = await api('/api/nc/toplist?id=3778678'); list = (r && (r.list || r.songs)) || []; }
    else {
      const r = await api('/api/recommend');
      // 合并 popular + rank + newlist 并去重，凑出更长的榜单供换一批/加载更多
      const seen = new Set();
      list = [];
      for (const key of ['popular', 'rank', 'newlist']) {
        const arr = (r && r[key]) || [];
        for (const s of arr) { if (!seen.has(s.id)) { seen.add(s.id); list.push(s); } }
      }
    }
  } catch (e) {}
  if (rankSrc !== src) return;
  rankAll = list;
  applyRankOffset();
}
// 换一批：在全量榜单里换个起点截取，形成新的一批
function applyRankOffset() {
  if (!rankAll.length) { $('#rankList').innerHTML = '<div class="empty">暂时没有内容，稍后重试</div>'; $('#rankMore').style.display = 'none'; return; }
  const span = Math.min(rankLimit, rankAll.length);
  const maxStart = Math.max(0, rankAll.length - span);
  if (rankOffset > maxStart) rankOffset = 0;
  rankCache = rankAll.slice(rankOffset, rankOffset + span);
  renderRank(rankCache);
  $('#rankMore').style.display = (rankOffset + span < rankAll.length) ? '' : 'none';
}
function renderRank(list) {
  const el = $('#rankList');
  if (!list.length) { el.innerHTML = '<div class="empty">暂时没有内容，稍后重试</div>'; return; }
  el.innerHTML = list.map((s, i) => rankRow(s, i)).join('');
}
function rankNextBatch() {
  if (rankAll.length <= rankLimit) { toast('已经是全部内容了'); return; }
  const span = Math.min(rankLimit, rankAll.length);
  rankOffset = (rankOffset + span) % Math.max(1, rankAll.length - span + 1);
  if (rankOffset === 0) rankOffset = Math.min(span, Math.max(0, rankAll.length - span));
  applyRankOffset();
  toast('换了一批');
}
function rankRow(s, i) {
  const liked = isLiked(s.id);
  return '<div class="rank-row" data-play="' + esc(s.id) + '" data-i="' + i + '">' +
    '<div class="rank-idx">' + (i + 1) + '</div>' +
    '<div class="rank-thumb"><img src="' + esc(pic(s.pic)) + '" alt=""></div>' +
    '<div class="rank-info"><div class="rank-name">' + esc(s.title) + '</div><div class="rank-sub">' + esc(s.author || '') + ' · ' + srcName(songSource(s)) + '</div></div>' +
    '<button class="rank-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart') + '</button></div>';
}

async function loadRec(force) {
  const picked = (library.settings.radioSource && library.settings.radioSource.length) ? library.settings.radioSource : ['bili', 'nc', 'qq'];
  recBatch = (force ? recBatch + 1 : recBatch);
  const merged = [];
  const seen = new Set();
  // 按用户勾选的推荐音源取歌；多源时轮转起点，让"换一批"真的换到不同内容
  for (const src of picked) {
    let list = [];
    try {
      if (src === 'nc') { const r = await api('/api/nc/recommend'); list = (r && (r.list || r.songs)) || []; }
      else if (src === 'qq') { const r = await api('/api/qq/toplist?id=26&n=60'); list = (r && (r.list || r.songs)) || []; }
      else {
        const r = await api('/api/recommend');
        const seenB = new Set(); list = [];
        for (const key of ['popular', 'rank', 'newlist']) for (const s of ((r && r[key]) || [])) {
          if (!seenB.has(s.id)) { seenB.add(s.id); list.push(s); }
        }
      }
    } catch (e) {}
    if (list.length) {
      const off = (recBatch * 6) % list.length;
      const rotated = list.slice(off).concat(list.slice(0, off));
      for (const s of rotated) { if (!seen.has(s.id)) { seen.add(s.id); merged.push(s); } }
    }
  }
  if (!merged.length) {
    // 兜底：所有源都失败时用每日推荐缓存
    try {
      const r = await api('/api/library');
      if (r && r.dailyRec && r.dailyRec.list) recCache = r.dailyRec.list;
    } catch (e) {}
  } else recCache = merged;
  renderRec(recCache);
}
function renderRec(list) {
  const el = $('#recTrack');
  if (!list.length) { el.innerHTML = '<div class="empty">暂无推荐</div>'; return; }
  el.innerHTML = list.slice(0, 12).map((s, i) =>
    '<div class="rec-card" data-play="' + esc(s.id) + '" data-i="' + i + '" style="animation-delay:' + (i * 30) + 'ms">' +
      '<div class="rec-cover-wrap"><img src="' + esc(pic(s.pic)) + '" alt=""><span class="rec-badge">' + (i === 0 ? '每日推荐' : (i + 1)) + '</span><span class="rec-play">' + ico('play') + '</span></div>' +
      '<div class="rec-name">' + esc(s.title) + '</div><div class="rec-artist">' + esc(s.author || '') + '</div></div>').join('');
}

/* ============ 搜索页 ============ */
async function doSearch() {
  const kw = searchKeyword.trim();
  if (!kw) return;
  searchResults = [];
  const myReq = ++searchReq;
  const el = $('#searchList');
  el.innerHTML = '<div class="loading-tip">正在搜索…</div>';
  const r = await api('/api/' + (searchSrc === 'nc' ? 'nc/search' : searchSrc === 'qq' ? 'qq/search' : 'search') + '?keyword=' + encodeURIComponent(kw) + '&page=1');
  if (myReq !== searchReq) return;
  searchResults = (r && (r.list || r.songs)) || [];
  $('#hotWords').innerHTML = '';
  renderSearch();
}
function renderSearch() {
  const el = $('#searchList');
  if (!searchResults.length) { el.innerHTML = '<div class="empty">没有找到相关歌曲</div>'; return; }
  el.innerHTML = searchResults.map((s, i) => resultRow(s, i)).join('');
}
function resultRow(s, i) {
  const playing = current && current.id === s.id;
  const liked = isLiked(s.id);
  return '<div class="result-row' + (playing ? ' playing' : '') + '" data-play="' + esc(s.id) + '" data-i="' + i + '">' +
    '<div class="result-thumb"><img src="' + esc(pic(s.pic)) + '" alt=""></div>' +
    '<div class="result-info"><div class="result-name">' + esc(s.title) + '</div><div class="result-meta"><span>' + esc(s.author || '') + '</span><span class="src-pill">' + srcName(songSource(s)) + '</span></div></div>' +
    '<button class="result-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart') + '</button></div>';
}

/* ============ 列表页 ============ */
let listKind = 'favorite';
function openList(kind) {
  listKind = kind;
  $('#listTitle').textContent = kind === 'favorite' ? '我喜欢的' : '最近播放';
  $('#listClear').style.display = kind === 'history' ? '' : 'none';
  renderListPage();
  showPage('list', true);
}
function renderListPage() {
  const list = listKind === 'favorite' ? library.favorites : library.history;
  const el = $('#listContent');
  if (!list.length) { el.innerHTML = '<div class="empty">' + (listKind === 'favorite' ? '还没有收藏的歌曲' : '还没有播放记录') + '</div>'; return; }
  el.innerHTML = list.map((s, i) => resultRow(s, i)).join('');
}

/* ============ 播放核心 ============ */
function playFrom(view, id) {
  let list = [];
  if (view === 'rec') { list = recCache; }
  else if (view === 'rank') { list = rankCache; }
  else if (view === 'search') { list = searchResults; }
  else if (view === 'list') { list = listKind === 'favorite' ? library.favorites : library.history; }
  else if (view === 'queue') { list = queue; }
  const idx = list.findIndex(s => s.id === id);
  if (idx < 0) { toast('未找到歌曲'); return; }
  playSong(list[idx], list.slice(), idx);
}
async function playSong(song, list, index) {
  if (!song || !song.id) return;
  const myReq = ++playReq;
  if (list && list.length) { queue = list.slice(); qIndex = index == null ? queue.findIndex(s => s.id === song.id) : index; }
  else if (qIndex < 0 || !queue[qIndex] || queue[qIndex].id !== song.id) { queue = [song]; qIndex = 0; }
  current = song;
  addHistory(song);
  saveQueue();
  updatePlayerUI();
  renderQueue();
  toast('正在解析音源…');
  audio.pause();

  const src = songSource(song);
  let res = null, cid = song.cid || 0;
  try {
    if (src === 'qq') {
      const mid = song.mid || String(song.id).replace(/^qq-/, '');
      res = await api('/api/qq/stream?id=' + encodeURIComponent(mid));
    } else if (src === 'netease') {
      res = await api('/api/nc/stream?id=' + encodeURIComponent(song.id) + '&level=exhigh');
    } else {
      const info = await api('/api/video?bvid=' + encodeURIComponent(song.id));
      cid = song.cid || (info && info.cid);
      if (cid) res = await api('/api/playurl?bvid=' + encodeURIComponent(song.id) + '&cid=' + cid + '&qn=80');
    }
    // 原平台放不了 → B 站换源兜底
    if (!res || res.code !== 0) {
      const f = await api('/api/fallback?title=' + encodeURIComponent(song.title || '') + '&artist=' + encodeURIComponent(song.author || '') + '&duration=' + Math.round(parseDur(song.duration) || 0));
      if (f && (f.candidates || f.list || []).length) {
        const c = (f.candidates || f.list)[0];
        const info = await api('/api/video?bvid=' + encodeURIComponent(c.bvid || c.id));
        const c2 = await api('/api/playurl?bvid=' + encodeURIComponent(c.bvid || c.id) + '&cid=' + (info && info.cid || '') + '&qn=80');
        if (c2 && c2.code === 0) { res = c2; current._alt = true; }
      }
    }
  } catch (e) { res = null; }
  if (myReq !== playReq) return;
  if (!res || res.code !== 0 || !res.src) {
    toast('这首歌暂时放不出来，点下一首试试');
    $('#qualityTag').textContent = '';
    return;
  }
  audio.src = res.src;
  audio.currentTime = 0;
  audio.play().then(() => setPlaying(true)).catch(() => { toast('点播放键开始'); setPlaying(false); });
  $('#qualityTag').textContent = res.quality || '';
  $('#sourceTag').textContent = srcName(src) + (current._alt ? '换源' : '');
  loadLyrics(song, cid);
  saveQueue();
}
function parseDur(d) {
  const s = String(d || '');
  if (/^\d+$/.test(s)) return Number(s);
  const p = s.split(':').map(Number);
  return p.length === 2 ? p[0] * 60 + p[1] : 0;
}

function setPlaying(on) {
  $('#playerSheet').classList.toggle('playing', on);
  $('#coverDisc').classList.toggle('spinning', on);
  $('#coverDisc').classList.toggle('paused', !on);
  const icon = on ? 'pause' : 'play';
  $('#btnPlay').innerHTML = ico(icon);
  $('#miniPlay').innerHTML = ico(icon);
}
function togglePlay() {
  if (!audio.src) { if (current) playSong(current, queue, qIndex); else toast('先选一首歌'); return; }
  if (audio.paused) audio.play().then(() => setPlaying(true)).catch(() => toast('播放失败'));
  else { audio.pause(); setPlaying(false); }
}
function next(manual) {
  if (!queue.length) return;
  let i;
  if (mode === 2 && manual) i = Math.floor(Math.random() * queue.length);
  else i = qIndex + 1;
  if (i >= queue.length) {
    if (mode === 1 && !manual) { audio.currentTime = 0; audio.play(); return; }
    i = 0;
  }
  playSong(queue[i], queue, i);
}
function prev() {
  if (!queue.length) return;
  const i = (qIndex - 1 + queue.length) % queue.length;
  playSong(queue[i], queue, i);
}
function cycleMode() {
  mode = (mode + 1) % 3;
  $('#btnMode').innerHTML = ico(MODE_ICON[mode]);
  $('#btnMode').classList.toggle('active', mode !== 0);
  store.set('mode', mode);
  toast(['顺序播放', '单曲循环', '随机播放'][mode]);
}

/* ============ 歌词 ============ */
/* B站标题形如「【Hi-Res】《晴天》- 周杰伦 -‘副标题’」：
 * 歌名取《》内，歌手取《》后紧跟的一段，而不是上传者名（author 字段是上传者）。 */
function cleanTitle(t) {
  const s = String(t || '').trim();
  const m = s.match(/《([^》]+)》/);
  if (m) return m[1].trim();
  return s.replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, '')
    .split(/\s*[-–—|｜]\s*/)[0].trim();
}
function cleanArtist(title, fallback) {
  const s = String(title || '');
  const after = s.split('》')[1] || s;
  const part = after.split(/[-–—|｜]/).map(x => x.trim()).find(x => x && x.length <= 20);
  if (part && !/^(完整版|官方|MV|高清|无损|纯音乐)/.test(part)) return part.replace(/^[''"']|[''"']$/g, '');
  return fallback || '';
}
async function loadLyrics(song, cid) {
  const myReq = ++lyricReq;
  lyricLines = []; lyricActive = -1;
  const el = $('#lyricScroll');
  el.innerHTML = '<div class="lyric-empty">正在读取歌词…</div>';
  el.style.transform = 'translateY(0)';
  const src = songSource(song);
  let r;
  try {
    if (src === 'qq') r = await api('/api/qq/lyric?id=' + encodeURIComponent(String(song.id).replace(/^qq-/, '')));
    else if (src === 'netease') r = await api('/api/nc/lyric?id=' + encodeURIComponent(String(song.id).replace(/^nc-/, '')));
    else r = await api('/api/subtitle?bvid=' + encodeURIComponent(song.id) + '&cid=' + (cid || 0));
    if (!((r && r.lines) || []).length && song.title) {
      const title = cleanTitle(song.title);
      const artist = cleanArtist(song.title, song.author);
      const durMs = Math.round((isFinite(audio.duration) ? audio.duration : parseDur(song.duration)) * 1000);
      r = await api('/api/nc/lyric-match?title=' + encodeURIComponent(title) + '&author=' + encodeURIComponent(artist) + '&duration=' + durMs);
    }
  } catch (e) {}
  if (myReq !== lyricReq) return;
  lyricLines = (r && r.lines) || [];
  if (!lyricLines.length) { el.innerHTML = '<div class="lyric-empty">这首歌没有歌词<br>好好听歌吧 ♪</div>'; return; }
  el.innerHTML = lyricLines.map((l, i) => '<div class="lyric-line" data-i="' + i + '" data-t="' + (Number(l.t) || 0) + '">' + esc(l.text || '') + '</div>').join('');
}
function updateLyric(curSec) {
  if (!lyricLines.length || !playerOpen) return;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) {
    if ((Number(lyricLines[i].t) || 0) <= curSec + 0.15) idx = i; else break;
  }
  if (idx === lyricActive) return;
  lyricActive = idx;
  const lines = $$('#lyricScroll .lyric-line');
  lines.forEach((el, i) => el.classList.toggle('active', i === idx));
  if (idx >= 0 && lines[idx]) {
    const wrap = $('#playerLyric');
    const target = lines[idx].offsetTop - wrap.clientHeight / 2 + lines[idx].offsetHeight / 2;
    $('#lyricScroll').style.transform = 'translateY(' + (-Math.max(0, target)) + 'px)';
  }
}

/* ============ 播放页 ============ */
function updatePlayerUI() {
  const s = current;
  const cover = s ? pic(s.pic) : COVER_PH;
  $('#miniTitle').textContent = s ? s.title : '还没有播放的歌曲';
  $('#miniArtist').textContent = s ? (s.author || '') : '选一首歌开始吧';
  $('#miniCoverImg').src = cover;
  $('#playerCover').src = cover;
  $('#pttName').textContent = s ? s.title : '正在播放';
  $('#pttSub').textContent = s ? (s.author || '') : '—';
  $('#miniLike').classList.toggle('liked', !!(s && isLiked(s.id)));
  $('#btnFav').classList.toggle('liked', !!(s && isLiked(s.id)));
  $('#btnFav').classList.toggle('active', !!(s && isLiked(s.id)));
  // 播放页背景用封面主色近似：直接叠一层半透明封面
  const bg = $('#playerBg');
  bg.style.background = 'linear-gradient(180deg, #3a2a1f 0%, #1c1611 45%, #14100d 100%)';
  if (!s) { $('#miniLike').style.display = 'none'; } else { $('#miniLike').style.display = ''; }
}
function refreshLikeUI() {
  $('#miniLike').classList.toggle('liked', !!(current && isLiked(current.id)));
  $('#btnFav').classList.toggle('liked', !!(current && isLiked(current.id)));
  $('#btnFav').classList.toggle('active', !!(current && isLiked(current.id)));
}
function openPlayer() {
  if (!current) { toast('先选一首歌'); return; }
  playerOpen = true;
  $('#playerSheet').classList.add('open');
  setPlaying(!audio.paused);
  setTimeout(() => updateLyric(audio.currentTime), 100);
}
function closePlayer() {
  playerOpen = false;
  $('#playerSheet').classList.remove('open');
}

/* ============ 队列抽屉 ============ */
function renderQueue() {
  $('#queueCount').textContent = queue.length ? queue.length + ' 首' : '';
  $('#queueList').innerHTML = queue.length ? queue.map((s, i) =>
    '<div class="queue-row' + (current && current.id === s.id ? ' playing' : '') + '" data-qi="' + i + '">' +
    '<div class="qi">' + (i === qIndex ? '♪' : (i + 1)) + '</div>' +
    '<div class="qn"><b>' + esc(s.title) + '</b><small>' + esc(s.author || '') + ' · ' + srcName(songSource(s)) + '</small></div></div>').join('')
    : '<div class="empty">播放队列是空的</div>';
}
function openQueue() { renderQueue(); $('#queueMask').classList.add('open'); $('#queueSheet').classList.add('open'); }
function closeQueue() { $('#queueMask').classList.remove('open'); $('#queueSheet').classList.remove('open'); }

/* ============ 登录 ============ */
function openLogin() { $('#loginMask').classList.add('open'); $('#loginSheet').classList.add('open'); loadLogin('nc'); }
function closeLogin() { clearInterval(qrTimer); $('#loginMask').classList.remove('open'); $('#loginSheet').classList.remove('open'); syncLogin(); }
let qrTimer = null;
let curLoginSrc = 'nc';
async function loadLogin(src) {
  clearInterval(qrTimer);
  curLoginSrc = src;
  const body = $('#loginBody');
  renderLoginStatus();
  body.innerHTML = '<div class="qr-box"><img src="' + COVER_PH + '" alt=""><div class="qr-tip">正在生成二维码…</div></div>';
  const prefix = src === 'nc' ? '/api/nc' : src === 'qq' ? '/api/qq' : '/api';
  const r = await api(prefix + '/qr/generate');
  // 引擎直接返回 png（dataUrl）和 key，无需前端再画二维码
  const png = (r && r.png) || '';
  const key = (r && (r.key || r.unikey || r.qrKey)) || '';
  if (!png) { body.innerHTML = '<div class="empty">' + esc((r && r.message) || '二维码生成失败，请稍后重试') + '</div>' + altLoginHtml(src); bindAltLogin(src); return; }
  body.innerHTML = '<div class="qr-box"><img src="' + esc(png) + '" alt="扫码登录"><div class="qr-tip" id="qrTip">用手机扫一扫 · 登录后自动关闭</div></div>' + altLoginHtml(src);
  bindAltLogin(src);
  let n = 0;
  qrTimer = setInterval(async () => {
    if (++n > 90) { clearInterval(qrTimer); const tip = $('#qrTip'); if (tip) tip.textContent = '二维码已过期，请重新打开登录'; return; }
    const p = await api(prefix + '/qr/poll?key=' + encodeURIComponent(key));
    const tip = $('#qrTip');
    if (tip && p && p.message && p.status !== 'ok') tip.textContent = p.message;
    if (p && (p.status === 'ok' || p.logged === true || p.success === true)) {
      clearInterval(qrTimer);
      body.innerHTML = '<div class="login-done">登录成功 ✓</div>';
      syncLogin();
      setTimeout(() => { closeLogin(); }, 900);
    } else if (p && p.status === 'risk') {
      // 8821 风控：扫码被账号级拦截，停轮询，摊开兜底入口（对齐 PC 端）
      clearInterval(qrTimer);
      if (tip) tip.textContent = p.message || '扫码被风控拦截';
      showAltLogin(src, p.message);
    } else if (p && (p.status === 'error')) {
      // 扫码已确认但换凭证失败：摊开 Cookie 兜底
      clearInterval(qrTimer);
      if (tip) tip.textContent = p.message || '凭证换取失败';
      showAltLogin(src, p.message);
    } else if (p && p.status === 'expired') {
      clearInterval(qrTimer);
      if (tip) tip.textContent = '二维码已过期，请重新打开登录';
    }
  }, 2000);
}
// 风控/失败时的兜底区：网易云额外给「浏览器登录」，两家都可粘贴 Cookie
function altLoginHtml(src) {
  const isBili = src === 'bili';
  let h = '<div class="qr-alt"><div class="qr-alt-title">扫码不便？试试下面的方式</div>';
  if (src === 'nc') h += '<button class="alt-btn" id="altBrowser">在浏览器登录网易云</button>';
  if (!isBili) {
    h += '<div class="alt-paste"><div class="alt-hint" id="altHint">' +
      (src === 'qq'
        ? '浏览器打开 y.qq.com 登录 → F12 → Network → 复制整段 Cookie（含 qm_keyst=）'
        : '浏览器登录 music.163.com → F12 → Network → 复制整段 Cookie（含 MUSIC_U=）') +
      '</div><textarea id="altCookie" placeholder="粘贴浏览器 Cookie…"></textarea><button class="alt-save" id="altSave">使用 Cookie 登录</button></div>';
  }
  h += '</div>';
  return h;
}
function bindAltLogin(src) {
  const browser = $('#altBrowser');
  if (browser) browser.onclick = () => ncBrowserLogin();
  const save = $('#altSave');
  if (save) save.onclick = () => importCookie(src);
}
function showAltLogin(src, msg) {
  const body = $('#loginBody');
  const hint = $('#altHint');
  if (hint && msg) hint.textContent = msg + ' · ' + hint.textContent;
  const alt = body.querySelector('.qr-alt');
  if (alt) return; // 兜底区已在，直接露出提示即可
  body.insertAdjacentHTML('beforeend', altLoginHtml(src));
  bindAltLogin(src);
}
async function loginDone(name) {
  clearInterval(qrTimer);
  const body = $('#loginBody');
  body.innerHTML = '<div class="login-done">登录成功 ✓</div>';
  await syncLogin();
  toast('登录成功' + (name ? '：' + name : ''));
  setTimeout(() => closeLogin(), 800);
}
async function ncBrowserLogin() {
  const body = $('#loginBody');
  body.innerHTML = '<div class="qr-box"><div class="qr-tip">已打开登录窗口，完成后窗口会自动关闭…</div></div>';
  let r = null;
  try { r = await api('/api/nc/browser-login'); } catch (e) { r = null; }
  const s = await api('/api/nc/status').catch(() => null);
  if ((r && (r.ok || r.logged)) || (s && s.logged)) {
    loginDone((r && r.profile && r.profile.name) || (s && s.profile && s.profile.name));
  } else {
    body.innerHTML = '<div class="empty">' + esc((r && r.message) || '未获取到登录凭证，请用 Cookie 登录') + '</div>' + altLoginHtml('nc');
    bindAltLogin('nc');
  }
}
async function importCookie(src) {
  const ta = $('#altCookie');
  const raw = (ta && ta.value || '').trim();
  if (!raw) { toast('请先粘贴 Cookie'); return; }
  const save = $('#altSave'); if (save) { save.disabled = true; save.textContent = '校验中…'; }
  const ep = src === 'qq' ? '/api/qq/import-cookie' : '/api/nc/import-cookie';
  let r = null;
  try { r = await api(ep + '?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  if (save) { save.disabled = false; save.textContent = '使用 Cookie 登录'; }
  if (r && r.ok) {
    loginDone((r.profile && (r.profile.name || r.profile.nickname)) || src);
  } else {
    toast((r && r.message) || 'Cookie 无效');
  }
}
let loginStates = { nc: false, qq: false, bili: false };
async function syncLogin() {
  // 并发查询三源登录态，避免"登录成功后重开还是二维码"的错觉
  const results = await Promise.all(LOGIN_SOURCES.map(s => api(s.statusApi).catch(() => null)));
  LOGIN_SOURCES.forEach((s, i) => {
    const r = results[i];
    loginStates[s.k] = !!(r && (r.logged === true || r.profile || r.name));
  });
  renderLoginStatus();
  const onCount = Object.values(loginStates).filter(Boolean).length;
  const firstOn = LOGIN_SOURCES.find(s => loginStates[s.k]);
  if (firstOn) {
    const r = results[LOGIN_SOURCES.indexOf(firstOn)];
    const p = (r && (r.profile || r.user)) || {};
    $('#profileName').textContent = p.nickname || p.name || (firstOn.name + '已登录');
    $('#profileTip').textContent = onCount > 1 ? ('已连接 ' + onCount + ' 个平台账号') : (firstOn.name + '账号已连接');
    $('#btnLogin').textContent = '已登录';
  } else {
    $('#profileName').textContent = '未登录';
    $('#profileTip').textContent = '登录可同步歌单';
    $('#btnLogin').textContent = '登录';
  }
}
function renderLoginStatus() {
  const el = $('#loginStatus');
  if (!el) return;
  el.innerHTML = LOGIN_SOURCES.map(s =>
    '<span class="login-state' + (loginStates[s.k] ? ' on' : '') + '"><i class="dot"></i>' + s.name + (loginStates[s.k] ? ' 已登录' : ' 未登录') + '</span>'
  ).join('');
}

/* ============ 偏好设置 ============ */
const SRC_LABEL = { bili: 'B站', nc: '网易云', qq: 'QQ音乐' };
function applyTheme() {
  const th = library.settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = th;
  const v = $('#themeVal'); if (v) v.textContent = th === 'light' ? '浅色' : '深色';
  saveLibrary();
}
function toggleTheme() {
  library.settings.theme = library.settings.theme === 'light' ? 'dark' : 'light';
  applyTheme();
  toast('已切换到' + (library.settings.theme === 'light' ? '浅色' : '深色') + '主题');
}
function showSourceSetting() {
  // 轻量轮转：点一次在 [三源, 仅B站, 仅网易云, 仅QQ音乐] 间循环，够用且直观
  const picked = library.settings.radioSource;
  const presets = [
    { list: ['bili', 'nc', 'qq'], label: '三源' },
    { list: ['bili'], label: '仅B站' },
    { list: ['nc'], label: '仅网易云' },
    { list: ['qq'], label: '仅QQ音乐' }
  ];
  let idx = presets.findIndex(p => p.list.slice().sort().join() === picked.slice().sort().join());
  idx = (idx + 1) % presets.length;
  library.settings.radioSource = presets[idx].list.slice();
  saveLibrary();
  const v = $('#sourceVal'); if (v) v.textContent = presets[idx].label;
  toast('推荐音源：' + presets[idx].label);
  loadRec(true); // 立即按新音源刷新推荐
}
async function checkUpdate() {
  const v = $('#updateVal');
  if (v) { v.textContent = '检查中…'; }
  let r = null;
  try { r = await api('/api/update/check?repo=' + encodeURIComponent('huazhuangwuhui/orange-music')); } catch (e) { r = null; }
  if (r && r.ok && r.tag) {
    const local = (await api('/api/version').catch(() => null)) || {};
    const localTag = String(local.version || '').replace(/^v/i, '');
    const remoteTag = String(r.tag).replace(/^v/i, '');
    const hasNew = localTag && remoteTag && localTag !== remoteTag;
    if (v) v.textContent = hasNew ? ('有新版本 ' + r.tag) : '已是最新';
    toast(hasNew ? ('发现新版本 ' + r.tag) : '已是最新版本');
    // 有更新时把下载页地址挂到版本行，方便用户跳转
    if (hasNew && r.page) window.open && window.open(r.page, '_blank');
  } else {
    if (v) v.textContent = '检查失败';
    toast((r && r.message) || '检查更新失败，请稍后重试');
  }
}

/* ============ 页面导航 ============ */
function showPage(name, push) {
  $$('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.page === name));
  if (push && backStack[backStack.length - 1] !== name) backStack.push(name);
  if (name === 'home' || name === 'search' || name === 'mine') backStack = [name];
  const scroller = $('#page-' + name + (name === 'home' ? '' : '') + ' .page-scroll') || $('#homeScroll');
}
function goBack() {
  if (playerOpen) { closePlayer(); return; }
  if ($('#queueSheet').classList.contains('open')) { closeQueue(); return; }
  if ($('#loginSheet').classList.contains('open')) { closeLogin(); return; }
  const active = $('.page.active');
  if (active && active.id !== 'page-home' && active.id !== 'page-search' && active.id !== 'page-mine') {
    showPage('home'); return;
  }
  window.czDoubleBack && window.czDoubleBack();
}

/* ============ 音频事件 ============ */
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  if (!seekDragging) {
    $('#seekCur').textContent = secStr(c);
    $('#seekBar').value = d ? Math.round(c / d * 1000) : 0;
  }
  $('#miniProgressFill').style.width = (d ? c / d * 100 : 0) + '%';
  if (Math.floor(c) % 2 === 0) updateLyric(c);
});
audio.addEventListener('loadedmetadata', () => { $('#seekDur').textContent = secStr(audio.duration); });
audio.addEventListener('play', () => setPlaying(true));
audio.addEventListener('pause', () => setPlaying(false));
audio.addEventListener('ended', () => next(false));
audio.addEventListener('error', () => { if (audio.src) toast('音频加载失败'); });

/* ============ 事件绑定 ============ */
function bind() {
  // 底部 tab
  $$('.tab').forEach(t => t.onclick = () => showPage(t.dataset.page));
  // 返回
  $$('[data-back]').forEach(b => b.onclick = () => showPage('home'));
  // 搜索
  $('#heroSearch').onclick = () => { showPage('search'); setTimeout(() => $('#searchInput').focus(), 200); };
  $('#searchInput').addEventListener('input', e => {
    searchKeyword = e.target.value;
    $('#searchClear').classList.toggle('show', !!searchKeyword);
    if (!searchKeyword) { searchResults = []; $('#hotWords').innerHTML = ''; renderSearch(); }
  });
  $('#searchInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });
  $('#searchClear').onclick = () => { $('#searchInput').value = ''; searchKeyword = ''; $('#searchClear').classList.remove('show'); searchResults = []; renderSearch(); };
  $$('#searchSrc button').forEach(b => b.onclick = () => {
    $$('#searchSrc button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    searchSrc = b.dataset.src; if (searchKeyword) doSearch();
  });
  // 榜单 tab
  $$('#rankTabs button').forEach(b => b.onclick = () => {
    $$('#rankTabs button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    loadRank(b.dataset.src);
  });
  $('#rankRefresh').onclick = rankNextBatch;
  $('#rankMoreBtn').onclick = () => { rankLimit += 20; applyRankOffset(); };
  // 推荐换一批
  $('#recRefresh').onclick = () => { toast('已刷新推荐'); loadRec(true); };
  // 快捷入口
  $$('[data-go]').forEach(b => b.onclick = () => openList(b.dataset.go));
  $('#quickRandom').onclick = randomPlay;
  $('#mineRandom').onclick = randomPlay;
  $('#mineRefresh').onclick = () => { toast('已刷新推荐'); loadRec(true); showPage('home'); };
  // 列表清空
  $('#listClear').onclick = () => {
    if (listKind !== 'history') return;
    library.history = []; saveLibrary(); renderListPage(); toast('已清空播放记录');
  };
  // 迷你播放条
  $('#miniPlay').onclick = togglePlay;
  $('#miniLike').onclick = () => toggleLike(current);
  $('#miniList').onclick = openQueue;
  $('#miniCover').onclick = openPlayer;
  $('.mini-info').onclick = openPlayer;
  // 播放页
  $('#playerClose').onclick = closePlayer;
  $('#btnPlay').onclick = togglePlay;
  $('#btnPrev').onclick = prev;
  $('#btnNext').onclick = () => next(true);
  $('#btnMode').onclick = cycleMode;
  $('#btnFav').onclick = () => toggleLike(current);
  $('#playerMore').onclick = openQueue;
  $('#playerLyric').onclick = e => {
    const line = e.target.closest('.lyric-line');
    if (line && audio.duration) { audio.currentTime = Number(line.dataset.t) || 0; toast('已跳转'); }
  };
  // 进度拖动
  const seek = $('#seekBar');
  seek.addEventListener('input', () => { seekDragging = true; $('#seekCur').textContent = secStr(audio.duration * seek.value / 1000); });
  seek.addEventListener('change', () => { if (audio.duration) audio.currentTime = audio.duration * seek.value / 1000; seekDragging = false; });
  // 队列
  $('#miniList').onclick = openQueue;
  $('#queueClose').onclick = closeQueue;
  $('#queueMask').onclick = closeQueue;
  $('#queueList').onclick = e => {
    const row = e.target.closest('[data-qi]'); if (!row) return;
    const i = Number(row.dataset.qi); playSong(queue[i], queue, i);
  };
  // 登录
  $('#btnUser').onclick = openLogin;
  $('#btnLogin').onclick = openLogin;
  $('#loginClose').onclick = closeLogin;
  $('#loginMask').onclick = closeLogin;
  $$('#loginTabs button').forEach(b => b.onclick = () => {
    $$('#loginTabs button').forEach(x => x.classList.remove('active')); b.classList.add('active'); loadLogin(b.dataset.src);
  });
  // 偏好设置：换肤 / 推荐音源 / 检查更新
  $('#settingTheme').onclick = toggleTheme;
  $('#settingSource').onclick = showSourceSetting;
  $('#settingUpdate').onclick = checkUpdate;
  // 播放列表点击（事件委托到页面容器）
  $('#pages').addEventListener('click', e => {
    const likeBtn = e.target.closest('[data-like]');
    if (likeBtn) {
      e.stopPropagation();
      const id = likeBtn.dataset.like;
      const s = findSong(id) || { id };
      toggleLike(s);
      // 就地刷新所有同名 like 按钮
      $$('[data-like="' + CSS.escape(id) + '"]').forEach(b => b.classList.toggle('liked', isLiked(id)));
      return;
    }
    const row = e.target.closest('[data-play]');
    if (row) {
      const id = row.dataset.play;
      let view = 'queue';
      if (row.closest('#recTrack')) view = 'rec';
      else if (row.closest('#rankList')) view = 'rank';
      else if (row.closest('#searchList')) view = 'search';
      else if (row.closest('#listContent')) view = 'list';
      playFrom(view, id);
    }
  });
}
function findSong(id) {
  return [current, ...queue, ...recCache, ...rankCache, ...searchResults, ...library.favorites, ...library.history].find(s => s && s.id === id);
}
function randomPlay() {
  const pool = rankCache.length ? rankCache : (library.favorites.length ? library.favorites : queue);
  if (!pool.length) { toast('还没有可播放的歌曲'); return; }
  const i = Math.floor(Math.random() * pool.length);
  playSong(pool[i], pool.slice(), i);
}

/* ============ 启动 ============ */
function restore() {
  // P0 核心：页面重建后，若之前在播放，恢复 current 并续播到上次的进度
  const savedTime = store.get('time', 0);
  if (current) {
    updatePlayerUI();
    renderQueue();
    if (savedTime > 0 && audio.src) { /* src 会被重新解析，见下 */ }
  }
  $('#btnMode').innerHTML = ico(MODE_ICON[mode]);
  $('#btnMode').classList.toggle('active', mode !== 0);
}
async function boot() {
  bind();
  restore();
  applyTheme();
  // 设置项初始值
  const sv = $('#sourceVal');
  if (sv) {
    const p = library.settings.radioSource.slice().sort().join();
    sv.textContent = p === ['bili','nc','qq'].sort().join() ? '三源'
      : (library.settings.radioSource.length === 1 ? (SRC_LABEL[library.settings.radioSource[0]] || '自定义') : '自定义');
  }
  // 缓存推荐/榜单供点击播放用（推荐按用户设置的音源取）
  await loadRec(false);
  await loadRank('bili');
  syncLogin();
  api('/api/version').then(v => { if (v && v.version) $('#versionTip').textContent = '橙汁音乐 · 安卓版 ' + v.version; }).catch(() => {});
  $('#mineFavNum').textContent = library.favorites.length;
  $('#mineHistNum').textContent = library.history.length;
  // 若上次的歌还在，重建音源并续播到上次进度（P0 根治）
  if (current && store.get('wasPlaying', false)) {
    const saved = store.get('time', 0);
    const wasCurrent = current;
    playSong(current, queue, qIndex);
    // 等音源解析完成后跳到上次进度
    const wait = setInterval(() => {
      if (audio.readyState >= 1 && isFinite(audio.duration)) {
        if (saved > 0 && saved < audio.duration - 1) audio.currentTime = saved;
        clearInterval(wait);
      }
    }, 200);
    setTimeout(() => clearInterval(wait), 8000);
  }
  setTimeout(() => { $('#boot').classList.add('hide'); }, 200);
}
// 保存播放进度 + 是否在播，供页面重建恢复
setInterval(() => {
  if (current) { store.set('time', audio.currentTime || 0); store.set('wasPlaying', !audio.paused); }
}, 2000);
window.addEventListener('pagehide', () => {
  store.set('time', audio.currentTime || 0);
  store.set('wasPlaying', !audio.paused);
  store.set('queue', queue); store.set('qIndex', qIndex); store.set('current', current);
});
// 供安卓返回键调用
window.czAndroidBack = function () { goBack(); return true; };
window.czDoubleBack = function () {};
boot();
