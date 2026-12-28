/* 音理 PC · 前端逻辑 */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const audio = $('#audio');

/* ---------- 音源降级契约：封面/图片永不白屏 ----------
 * 第三方图床随时可能变更域名、防盗链或返回空 URL，接口层再稳也挡不住图片 404。
 * 统一占位图 + onerror 兜底，保证任何来源的封面加载失败时都退回音符占位，而不是空白塌陷。
 * 用全局事件捕获，一次覆盖所有 <img>（含未来动态渲染的），无需逐个改 onerror 属性。 */
const COVER_PH = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'>" +
  "<rect width='240' height='240' fill='#241c17'/>" +
  "<circle cx='120' cy='120' r='46' fill='none' stroke='#7a6353' stroke-width='9'/>" +
  "<circle cx='120' cy='120' r='10' fill='#7a6353'/></svg>");
document.addEventListener('error', e => {
  const el = e.target;
  if (el && el.tagName === 'IMG' && el.src !== COVER_PH) {
    el.classList.add('img-fallback');
    el.src = COVER_PH;
    // 原代码里的内联 onerror（opacity=0 / display:none）在捕获之后才执行，
    // 会误把占位图也藏掉。用微任务在它们之后恢复可见性。
    queueMicrotask(() => {
      if (el.src === COVER_PH) {
        el.style.opacity = '1';
        el.style.visibility = 'visible';
        el.style.display = '';
      }
    });
  }
}, true);

/* ---------- 结构化异常上报 ----------
 * 全局 JS 错误 / Promise 拒绝统一上报到引擎落盘，便于回溯"没生效"问题。
 * 上报失败静默忽略，绝不影响主流程。限流：同类错误 5 秒内只报一次。 */
function reportError(source, message, detail) {
  try {
    fetch('/api/log', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'error', source, message: String(message || '').slice(0, 400), detail })
    }).catch(() => {});
  } catch (e) {}
}
const _errLast = {};
function reportErrorThrottled(source, message, detail) {
  const key = source + '|' + String(message).slice(0, 80);
  const now = Date.now();
  if (_errLast[key] && now - _errLast[key] < 5000) return;
  _errLast[key] = now;
  reportError(source, message, detail);
}
window.addEventListener('error', e => {
  // 图片加载错误已在上面的捕获 handler 处理，不重复上报
  if (e.target && e.target.tagName === 'IMG') return;
  reportErrorThrottled('js', e.message, (e.filename || '') + ':' + (e.lineno || '') + ':' + (e.colno || ''));
});
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  reportErrorThrottled('promise', r && r.message || String(r), r && r.stack);
});

let library = {
  favorites: [], history: [], playlists: [],
  /* 播放行为统计：songId -> { plays, sec, dur, done, skips, last }
   * 为什么需要它：网易云/QQ 音乐的排序模型核心信号就是"完播/收藏/跳过"，
   * 只有听歌列表（history 是去重的最近 100 首）没法区分"听了 3 秒跳掉"和"完整听了五遍"。
   * 这是每日推荐算子的主要输入。 */
  behavior: {},
  /* 每日推荐缓存：{ date: 'YYYY-MM-DD', list: [...] }，同一天刷新不变 */
  dailyRec: null,
  settings: { theme: 'dark', quality: 80 }
};
let source = 'bili';
let presetSong = null;   // 启动时随机挑的待播歌曲：只展示，不播放
let presetPool = [];     // 待播候选池，用户点播放时顺着播
let queue = [], qIndex = -1, current = null, mode = 0, lyricLines = [], lyricActive = -1;
/* 「重新匹配歌词」已经试过的候选 id：点一次换一个，换完自动清空（见 rematchLyric） */
let lyricExclude = [];
/* 用户是否希望"有声音在放"。开 MV 时音频被暂停但意图未变，从 MV 返回时据此恢复播放；
 * 用户主动点暂停才置 false。必须声明在文件顶部：stopVideo 里会读它。 */
let wantPlay = false;
/* 「待播」：已经解析好地址、但没自动出声的一首（见 armPendingPlay）。
 * 浏览器的自动播放策略会拦掉非用户手势触发的 play()，这时不能失效——用户再点一次
 * 播放/切歌键，从头走正常播放流程。 */
let pendingPlay = null;
/* 用户对「切歌后是否出声」的意图：
 *   true  = 点了下一首/播放全部/列表行 -> 切歌后要出声（解析失败也不许放上一首）
 *   false = 自动下一首（播完自动换）-> 只准备不出声
 * 与 wantPlay 区分：wantPlay 记录 MV 让位期间是否要恢复音频。 */
let userWantsPlay = true;
/* 正在解析音源（playSong 的 await 期间）：播放键先保持"播放"图标，别在还没出声时显示成"暂停中" */
let resolvingPlay = false;
/* ---- 「用户意图」总闸：没收到用户的暂停指令，就不许安静下来 ----
 * 只有用户亲手点暂停、按全局快捷键暂停、或在 MV 里点暂停，才会置 wantOn=false；
 * 其余一切（音源解析失败、播放中断、被浏览器/系统拦掉、卡住）都只算"故障"，不算暂停，
 * 由下面 ensurePlaying() 想办法继续放。 */
let wantOn = false;          // true=用户要它在放；false=用户没要求（还没点过歌，或主动暂停）
let wasPlaying = false;      // 上一拍是否在放（用来判断"从在放掉到暂停"是故障还是用户暂停）
let audioFailSongId = '';    // 当前 audio.src 对应的歌（出错时据此重解析当前歌，绝不回到上一首）
let stallTimer = 0;          // 卡顿看门狗
let recoveryBusy = false;    // 正在自动恢复，防止重入
let recoveryFailSongId = ''; // 哪首歌已经自动恢复失败过（避免同一首无限重试）
let recoveryCount = 0;       // 连续自动恢复次数
let recoveryResetTimer = 0;
let lastRecoverAt = 0;
let lastRecoverNote = 0;
const STALL_MS = 15000;      // 在放但 15 秒不动 = 卡住了
const RECOVER_MIN_GAP = 2500;

/* 用户的暂停指令：唯一能让 wantOn 变 false 的地方 */
function userPause() { wantOn = false; if (resolvingPlay) resolvingPlay = false; }
/* 标记「这次切歌来自 MV 页的上一首/下一首，需要跟着跳到新歌的 MV」。
 * 必须声明在 playSong 之前读取它，否则会 TDZ 报错。
 * 单独用变量而不是直接看 view==='mv'，是为了让歌单点歌不触发自动进 MV。 */
let mvFollow = false;
let viewStack = [], viewPos = 0, view = 'discover';
let searchKeyword = '', searchPage = 1;
let loginTimer = null, qrKey = '', toastTimer = null, saveTimer = null;
/* 歌单详情（二级页面）状态 */
let pdState = { kind: 'nc', id: '', name: '', cover: '', count: 0, creator: '', desc: '', play: null, list: [] };

/* ---------- 工具 ---------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function ico(name, cls) { return '<svg class="ico' + (cls ? ' ' + cls : '') + '"><use href="#i-' + name + '"/></svg>'; }
function setIco(sel, name, cls) { const el = $(sel); if (el) el.innerHTML = ico(name, cls); }
function fmtNum(n) { n = Number(n) || 0; return n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n); }
function pic(u) {
  const s = String(u || '');
  // 降级契约：没有封面 URL 时给占位图，避免 <img src=""> 空白塌陷
  if (!s) return COVER_PH;
  // QQ 的头像/封面是 http，走本地代理统一转成 https，避免混合内容被内核拦掉
  return /hdslb\.com|bilivideo\.com|music\.126\.net|gtimg\.cn|qqmusic\.qq\.com|qlogo\.cn|y\.qq\.com/i.test(s)
    ? '/img?url=' + encodeURIComponent(s) : s;
}
function secStr(s) { s = Math.max(0, Math.floor(Number(s) || 0)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }
function toast(msg) {
  const t = $('#toast'); if (!t) return;
  t.textContent = msg; t.classList.add('show');
  t.onclick = () => { t.classList.remove('show'); clearTimeout(toastTimer); };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
async function api(path, opts) {
  try {
    const r = await fetch(path, opts);
    const j = await r.json();
    // 接口级失败（code 为负且非"预期内的空结果"）上报，便于定位音源/服务异常
    if (j && typeof j.code === 'number' && j.code < 0 && j.code !== -404) {
      reportErrorThrottled('api', path, 'code=' + j.code + ' ' + (j.message || ''));
    }
    return j;
  } catch (e) {
    reportErrorThrottled('network', path, e.message);
    return { code: -1, message: '网络异常：' + e.message };
  }
}
function saveLibrary() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(library) }).catch(() => {}); }, 200);
}
/* 立刻落盘（不等 200ms 防抖）：改快捷键后外壳/进程可能马上退出，防抖没跑就丢了 */
function saveLibraryNow() {
  clearTimeout(saveTimer);
  return fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(library) }).catch(() => {});
}
function isLiked(id) { return library.favorites.some(s => s.id === id); }
function toggleLike(song) {
  if (!song) return;
  const i = library.favorites.findIndex(s => s.id === song.id);
  if (i >= 0) { library.favorites.splice(i, 1); toast('已取消收藏'); }
  else { library.favorites.unshift({ ...song }); toast('已加入我喜欢的'); }
  _knownCache = null;   // 收藏变了，已知库要重建，否则刚收藏的歌还会被推荐
  saveLibrary(); updateLikeUI(); renderCurrentViews();
}
/* ==================== 每日推荐 ====================
 * 设计依据（QQ 音乐算法备案 + Spotify Discover Weekly）：
 *
 * 1) 「必须过滤掉已经播放/收藏过的曲目」—— Spotify 的硬约束，也是用户最直接的诉求：
 *    推了一堆《七里香》《发如雪》这种听烂的老歌，等于没推荐。
 * 2) 「相似歌手召回」—— QQ 音乐备案里明确的一路召回：
 *    用用户歌单里的歌手，扩展到"相似歌手"，而不是原歌手本人的热门老歌。
 * 3) 「头部热门需要干预」—— QQ 音乐自己承认的问题，解法是「听感相似」优先于「热度」。
 * 4) 排序目标是「是否收藏/完播」，不是「是否热门」。
 *
 * 因此本实现的三路召回是：
 *   路 A 相似歌手：从偏好歌手扩展出"不是一个歌手但风格接近"的人（QQ 相似歌手召回）
 *   路 B 相似歌曲 i2i：拿收藏歌的名字去找"同类型但不同曲"（QQ 歌曲 i2i）
 *   路 C 热门兜底：排行榜热门，但必须过「已知库」过滤（Spotify 的新鲜度约束）
 * 三路召回结果统一过 knownSongs 硬过滤 → 排序（相似度+热度+探索）→ 多样性配额
 */

const REC_SIZE = 80;            // 每日 80 首
const REC_ARTIST_CAP = 3;       // 同一歌手最多 3 首
const REC_RECENT_DAYS = 14;     // 14 天内播过的不再推（已知库已挡住所有听过的，这里只是加强）
const REC_HALF_LIFE_DAYS = 21;  // 画像时间衰减半衰期
/* 80 首的来源配额（QQ + 网易云为主，曲库为辅，不含 B 站）
 *   QQ 34 + 网易云 26 = 60 首（75%），曲库 20 首（25%）。
 *   QQ/网易云 能取到多少算多少，缺的由另一方 + 曲库补齐（顺序：QQ → 网易云 → 曲库）。 */
const REC_QUOTA = { qq: 34, nc: 26, catalog: 20 };

/* ---------- 伪随机（当天结果稳定） ---------- */
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* ---------- 歌手名归一 ---------- */
function normArtist(name) {
  return String(name || '')
    .split(/\s*\/\s*|\s*&\s*|、|,|feat\.?|ft\.?/i)
    .map(x => x.trim())
    .filter(Boolean)[0] || '';
}
function songArtists(song) {
  return String(song && song.author || '')
    .split(/\s*\/\s*|\s*&\s*|、|,|feat\.?|ft\.?/i)
    .map(x => x.trim()).filter(Boolean);
}

/* ============ 已知库（Spotify 的新鲜度硬约束） ============
 * 收藏 + 播放历史 + 有行为记录的 + 自建歌单里的，全都算"已知"，一首都不推。
 * 归一：歌名去括号/标点/大小写，再和歌手拼 key，能挡掉 Live/重制/不同专辑的同一首。 */
let _knownCache = null;
function normTitle(title) {
  return String(title || '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    .toLowerCase();
}
function songKey(title, artist) {
  const a = String(artist || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  return normTitle(title) + '|' + a;
}
function buildKnownSongs() {
  if (_knownCache) return _knownCache;
  const titleSet = new Set();   // 只按歌名（跨歌手也算见过）
  const keySet = new Set();     // 歌名+主歌手
  const artists = new Set();    // 听过的歌手（用于降权，不完全排除）
  const collect = song => {
    if (!song) return;
    const nt = normTitle(song.title);
    if (nt && nt.length > 1) titleSet.add(nt);
    const k = songKey(song.title, songArtists(song)[0] || '');
    if (k.length > 1) keySet.add(k);
    songArtists(song).forEach(a => { const na = normArtist(a); if (na) artists.add(na); });
  };
  (library.favorites || []).forEach(collect);
  (library.history || []).forEach(collect);
  Object.keys(library.behavior || {}).forEach(id => {
    const sg = (library.favorites || []).find(x => x.id === id)
      || (library.history || []).find(x => x.id === id);
    if (sg) collect(sg);
  });
  (library.playlists || []).forEach(pl => (pl.songs || []).forEach(collect));
  _knownCache = { titleSet, keySet, artists };
  return _knownCache;
}
function isKnown(song) {
  const { titleSet, keySet } = buildKnownSongs();
  const nt = normTitle(song && song.title);
  if (nt && nt.length > 1 && titleSet.has(nt)) return true;
  return keySet.has(songKey(song && song.title, songArtists(song)[0] || ''));
}

/* ============ 画像：歌手权重 ============ */
function buildProfile() {
  const now = Date.now();
  const halfLife = REC_HALF_LIFE_DAYS * 86400000;
  const artistScore = {};
  const add = (name, w) => {
    const k = normArtist(name);
    if (!k) return;
    artistScore[k] = (artistScore[k] || 0) + w;
  };
  const decay = ts => (ts ? Math.pow(0.5, Math.max(0, now - ts) / halfLife) : 0.55);

  // 收藏是最强信号
  (library.favorites || []).forEach(song => songArtists(song).forEach(a => add(a, 3.0)));

  // 行为：完播 +2 / 一般 +0.6 / 跳过 -0.8
  Object.keys(library.behavior || {}).forEach(id => {
    const b = library.behavior[id] || {};
    const song = (library.favorites || []).find(s => s.id === id)
      || (library.history || []).find(s => s.id === id);
    if (!song) return;
    const d = decay(b.last);
    const done = Number(b.done) || 0, plays = Number(b.plays) || 0, skips = Number(b.skips) || 0;
    const partial = Math.max(0, plays - done - skips);
    const w = (done * 2.0 + partial * 0.6 - skips * 0.8) * d;
    songArtists(song).forEach(a => add(a, w));
  });

  // 历史兜底
  (library.history || []).forEach((song, i) => {
    const pos = 1 - i / Math.max(20, (library.history || []).length);
    songArtists(song).forEach(a => add(a, 0.8 * pos));
  });

  // 自建歌单
  (library.playlists || []).forEach(pl => {
    const songs = pl.songs || [];
    const w = songs.length > 60 ? 0.25 : 0.45;
    songs.forEach(song => songArtists(song).forEach(a => add(a, w)));
  });

  Object.keys(artistScore).forEach(k => { if (artistScore[k] <= 0.2) delete artistScore[k]; });
  const sorted = Object.keys(artistScore).sort((a, b) => artistScore[b] - artistScore[a]);
  return { artistScore, topArtists: sorted.slice(0, 24) };
}

/* ============ 路 A：相似歌手召回（QQ 音乐「相似歌手」） ============
 * 关键点：只推"相似歌手本人的歌"，不推偏好歌手自己的（那些早听腻了）。
 * 相似歌手来源（本地可得，不依赖需要登录的 simi 接口）：
 *   ① 歌单/收藏里的合唱歌手（合作者往往风格接近）
 *   ② 偏好歌手搜索结果里"同曲不同人"的翻唱/合作者
 *   ③ 用歌手名 + 风格词搜索出来的其他歌手
 */
const STYLE_WORDS = ['经典 华语', '流行 金曲', '粤语 经典', '民谣', '摇滚', 'R&B 华语', '国风 歌曲'];

function buildCoArtists(profile, limit = 20) {
  const co = {};
  const bump = (name, w) => {
    const k = normArtist(name);
    if (!k || !k.length) return;
    // 偏好歌手本尊不做"相似歌手"（避免自己推自己）
    if (profile.artistScore[k] > 1.5) return;
    co[k] = (co[k] || 0) + w;
  };
  const tops = profile.topArtists.slice(0, 10);

  // ① 歌单 / 收藏里的合唱、同现歌手
  const groups = [];
  (library.playlists || []).forEach(pl => {
    const set = new Set();
    (pl.songs || []).forEach(song => songArtists(song).forEach(a => set.add(normArtist(a))));
    if (set.size >= 2) groups.push(set);
  });
  const favArts = new Set();
  (library.favorites || []).forEach(song => songArtists(song).forEach(a => favArts.add(normArtist(a))));
  if (favArts.size >= 2) groups.push(favArts);
  tops.forEach(t => {
    groups.forEach(g => { if (g.has(t)) g.forEach(b => { if (b !== t) bump(b, 1); }); });
  });

  // ② 合唱曲里的合作者：查历史/收藏里 author 含多个人的歌
  [...(library.favorites || []), ...(library.history || [])].forEach(song => {
    const arts = songArtists(song).map(normArtist).filter(Boolean);
    if (arts.length > 1) {
      arts.forEach(a => bump(a, 1.2));   // 合唱伙伴权重更高
    }
  });

  return Object.keys(co).sort((a, b) => co[b] - co[a]).slice(0, limit);
}

/* ============ 通用：按音源搜索 ============ */
async function searchBySource(src, keyword, page = 1) {
  const kw = encodeURIComponent(keyword);
  if (src === 'qq') {
    const r = await fetchSafe(() => api('/api/qq/search?keyword=' + kw + '&page=' + page));
    return (r && (r.list || r.songs)) || [];
  }
  // 推荐来源已固定为 QQ + 网易云（不再从 B 站取推荐）
  const r = await fetchSafe(() => api('/api/nc/search?keyword=' + kw + '&page=' + page));
  return (r && r.list) || [];
}

/* 单源取热门（今日推荐按来源配额组装用）：
 *   qq  → QQ 音乐巅峰榜·热歌（未登录也能取，最多 50 首；播放需要登录）
 *   nc  → 网易云热歌榜（未登录也能取；免费歌可播）
 * 失败/空返回 []，由上层用其它来源补齐。 */
async function fetchHotBySource(src, limit) {
  try {
    if (src === 'qq') {
      const r = await fetchSafe(() => api('/api/qq/toplist?id=26&n=' + (limit || 50)));
      return ((r && r.list) || []).filter(s => s && s.id);
    }
    if (src === 'nc') {
      const r = await fetchSafe(() => api('/api/nc/toplist?id=3778678'));
      return ((r && (r.list || r.songs)) || []).filter(s => s && s.id);
    }
  } catch (e) { }
  return [];
}

/* 按勾选音源取热门（路 C 兜底用） */
async function fetchHotBySources(srcs, limit) {
  const jobs = srcs.map(async src => {
    try {
      if (src === 'qq') {
        const r = await fetchSafe(() => api('/api/qq/toplist?id=26&n=' + limit));
        return (r && r.list) || [];
      }
      // 推荐来源固定为 QQ + 网易云（不再从 B 站取）
      const r = await fetchSafe(() => api('/api/nc/toplist?id=3778678'));
      return (r && (r.list || r.songs)) || [];
    } catch (e) { return []; }
  });
  const groups = await Promise.all(jobs);
  const out = []; const seen = new Set();
  const maxLen = Math.max(0, ...groups.map(g => g.length));
  for (let i = 0; i < maxLen && out.length < limit; i++) {
    for (const g of groups) {
      const x = g[i];
      if (!x || !x.id || seen.has(x.id)) continue;
      seen.add(x.id);
      out.push(x);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/* ============ 三路召回 ============ */
async function recallCandidates(profile, coArtists, seed) {
  const rnd = mulberry32(seed);
  const pickSome = (arr, n) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a.slice(0, n);
  };
  const srcs = radioSourceKeys();
  let rr = 0;
  const nextSrc = () => srcs[(rr++) % srcs.length];
  const jobs = [];

  /* 路 A：相似歌手 —— 只搜"相似歌手"，搜到后取其歌曲，
   * 并且过滤掉用户熟悉的歌手（避免又推本人） */
  const knownArts = buildKnownSongs().artists;
  pickSome(coArtists, 16).forEach(artist => {
    jobs.push((async () => {
      const list = await searchBySource(nextSrc(), artist, 1);
      return list.slice(0, 20).map(x => ({
        ...x,
        _reason: '风格接近 ' + artist,
        _src: 'similarArtist',
        _affinity: 1.0,
        _fromKnownArtist: knownArts.has(normArtist(artist))
      }));
    })());
  });

  /* 路 A2：偏好歌手 + 风格词 —— 搜"周杰伦 经典 华语"这类，
   * 拿到的是同风格的其他人/合唱，而不是他本人的热门老歌 */
  pickSome(profile.topArtists, 10).forEach(artist => {
    const style = STYLE_WORDS[Math.floor(rnd() * STYLE_WORDS.length)];
    jobs.push((async () => {
      const list = await searchBySource(nextSrc(), artist + ' ' + style, 1);
      return list.slice(0, 20).map(x => ({
        ...x,
        _reason: '和你常听的 ' + artist + ' 同类',
        _src: 'styleSearch',
        _affinity: 0.95
      }));
    })());
  });

  /* 路 B：相似歌曲 i2i —— 拿收藏歌名搜索，
   * 结果里把原曲本身过滤掉，留下"同类型不同曲" */
  const seeds = (library.favorites || []).slice(0, 6);
  pickSome(seeds, 6).forEach(song => {
    jobs.push((async () => {
      const kw = String(song.title || '').replace(/[（(【\[].*?[）)】\]]/g, '').trim();
      if (!kw || kw.length < 2) return [];
      const list = await searchBySource(nextSrc(), kw, 1);
      return list.slice(0, 16).map(x => ({
        ...x,
        _reason: '和《' + kw.slice(0, 12) + '》听感相近',
        _src: 'songI2I',
        _affinity: 1.1
      }));
    })());
  });

  const groups = await Promise.all(jobs.map(p => Promise.resolve(p).catch(() => [])));
  const all = [];
  groups.forEach(g => (g || []).forEach(x => all.push(x)));

  // 路 C：热门兜底（也进池子，靠排序和过滤决定去留）
  const hot = await fetchHotBySources(srcs, 300);
  hot.forEach(x => all.push({
    ...x, _reason: '近期热门', _src: 'hot', _affinity: 0.45
  }));

  return all;
}

/* ============ 排序 ============
 * score = 召回路径分 + 歌手亲和 + 热度 + 探索
 * 注意：这里不给"已知歌手"额外加分，反而轻微降权 ——
 * 因为用户已经听过这个人很多歌了，再推同一个人惊喜感为零。
 */
function hotScore(cand) {
  const p = Number(cand.play || cand.playCount || 0);
  if (!p) return 0;
  return Math.min(1, Math.log10(p + 1) / 7);    // 百万级播放≈0.86
}
function scoreCandidate(cand, profile, rnd) {
  const arts = songArtists(cand);
  const aff = arts.reduce((n, a) => n + (profile.artistScore[normArtist(a)] || 0), 0);
  const affN = Math.log1p(aff) / 4;             // 压到 ~0~1
  const pathW = Number(cand._affinity) || 0.5;
  const hot = hotScore(cand);
  const explore = rnd() * 0.8;

  // 已知歌手轻微降权：优先"你没怎么听过的人"
  const penalty = cand._fromKnownArtist ? -0.15 : 0;

  return pathW * 0.35 + affN * 0.30 + hot * 0.20 + explore * 0.15 + penalty;
}

/* 粗略判断内容类型，用于多样性配额（防止某一类内容占满推荐位）。
 * 重写算法时这个函数被误删过，导致 buildDailyRecommend 抛 contentKind is not defined，
 * 整个推荐流程走异常兜底 → 一直是旧缓存（用户看到满屏老歌的直接原因之一）。 */
/* 只有这些「非正常歌曲」类型才限流（防止一场景把 80 首占满）；
 * 普通流行歌（song）不限 —— 以前 song 也被卡在 6 首，80 首根本凑不满。 */
const REC_KIND_CAP = { sleep: 4, kids: 4, inst: 6, dance: 6, live: 6 };
function contentKind(song) {
  const t = String((song && song.title) || '') + ' ' + String((song && song.author) || '');
  if (/催眠|哄睡|白噪音|助眠|睡眠|入睡|sleep|摇篮|胎教|脑波/i.test(t)) return 'sleep';
  if (/儿歌|童谣|宝宝|儿童|动画|奥特曼|小猪佩奇/.test(t)) return 'kids';
  if (/伴奏|纯音乐|钢琴曲|BGM|Instrumental|inst\./i.test(t)) return 'inst';
  if (/DJ|Remix|摇摆|蹦迪|电音/i.test(t)) return 'dance';
  if (/Live|演唱会|现场/i.test(t)) return 'live';
  return 'song';
}

/* ============ 阶段 4：去重与多样性 ============ */
function insideRecent(song) {
  const cutoff = Date.now() - REC_RECENT_DAYS * 86400000;
  const b = (library.behavior || {})[song.id];
  if (b && b.last && b.last > cutoff) return true;                 // 最近听过
  // 没有埋点数据时退回"最近 30 条历史"
  return (library.history || []).slice(0, 30).some(h => h.id === song.id);
}
function clearFinalize(picked) {
  return picked.map(x => {
    const o = { ...x };
    delete o._affinity; delete o._sources; delete o._fromKnownArtist;
    return o;
  });
}

/* ============ 曲库推荐（免登录，首选） ============
 * 后端 /api/catalog/recommend 用本地播放行为 + 开放曲库热度/曲风/探索度打分，
 * 不依赖任何平台登录态；曲库未就绪（code!=0 或空）返回 null，由旧算法兜底。 */
/* 只取曲库推荐（今日推荐里的「曲库一部分」，n 通常 = REC_QUOTA.catalog）。
 * 返回歌曲数组（带 ._reason），失败返回 null。 */
async function fetchCatalogPicks(force, n) {
  let r = null;
  try {
    r = await api('/api/catalog/recommend?n=' + (n || REC_QUOTA.catalog) + (force ? '&force=1&_=' + Date.now() : '&_=' + Date.now()));
  } catch (e) { return null; }
  if (!r || r.code !== 0 || !Array.isArray(r.list) || !r.list.length) return null;
  return r.list.filter(x => x && x.id);
}

/* ============ 主入口 ============ */
let _recBuilding = null;
/* 「换一批」预生成用：已经推给过用户的歌曲 id，避免几批之间重复推同一首 */
let recSeenIds = new Set();
/* 今日推荐缓存版本：曲目映射/封面规则改了以后要让旧缓存作废，
   否则用户当天看到的还是旧数据（例如封面空着）。改规则就把这个数 +1。 */
const REC_CACHE_V = 4;

async function buildDailyRecommend(force = false, opts) {
  const keepCache = !!(opts && opts.keepCache);
  const today = todayStr();
  // 同一天已有缓存且不是强制重建 → 直接用
  if (!force && library.dailyRec && library.dailyRec.date === today
      && library.dailyRec.v === REC_CACHE_V
      && Array.isArray(library.dailyRec.list) && library.dailyRec.list.length) {
    return library.dailyRec;
  }
  if (_recBuilding) return _recBuilding;

  _recBuilding = (async () => {
    /* 今日推荐 = QQ 音乐 + 网易云 为主（各按配额取），本地曲库只占一部分（默认 20/80）。
     * B 站不作为推荐来源（只做换源兜底）。
     * 取法：先把 QQ 巅峰榜 + 网易云热歌榜各拉一份（免登录可得的榜单），
     * 再叠加偏好歌手/相似歌的搜索召回（同样只走 QQ/网易云），最后把曲库推荐掺进来，
     * 统一过敏滤（已知歌/近 14 天听过/当日已推）→ 打分散排序 → 按来源配额取。
     * 某一源取不到就由其它源补齐（QQ → 网易云 → 曲库 → 热门保底），保证总是 80 首。 */
    const seed = hashSeed(today + '|' + (force ? String(Date.now()) : 'daily'));
    const rnd = mulberry32(seed);

    const profile = buildProfile();
    const coArtists = buildCoArtists(profile);
    const noData = !profile.topArtists.length;

    // ① 三路召回（QQ + 网易云；已固定不含 B 站） + ② 各源榜单热门
    const [recalled, hotQQ, hotNC, catPicks] = await Promise.all([
      noData ? Promise.resolve([]) : recallCandidates(profile, coArtists, seed).catch(() => []),
      fetchHotBySource('qq', 50),
      fetchHotBySource('nc', 100),
      fetchCatalogPicks(force, REC_QUOTA.catalog).catch(() => null),
    ]);

    // 打上来源标记：推荐素材统一用 song.source（qq- / nc- / cat- 前缀）区分
    const tagSrc = (x) => {
      if (!x || !x.id) return null;
      const id = String(x.id);
      if (x.source === 'qq' || id.startsWith('qq-')) return 'qq';
      if (x.source === 'netease' || id.startsWith('nc-')) return 'nc';
      if (x.source === 'catalog' || id.startsWith('cat-')) return 'catalog';
      return '';
    };
    const hotQQs = hotQQ.map((x, i) => ({ ...x, _reason: i < 3 ? 'QQ 热歌榜' : '近期热门', _src: 'hot', _affinity: 0.45 }));
    const hotNCs = hotNC.map((x, i) => ({ ...x, _reason: i < 3 ? '网易云热歌榜' : '近期热门', _src: 'hot', _affinity: 0.45 }));

    /* ③ 合并候选池（QQ + 网易云召回 + 两榜 + 曲库）。
     * 曲库歌（_altBvid 换源播）的 _reason 用曲库给的理由。 */
    const catList = (catPicks || []).map(x => ({ ...x, _reason: x._reason || '按你的口味探索', _src: 'catalog', _affinity: 0.6 }));
    const pool = [...recalled, ...hotQQs, ...hotNCs, ...catList].filter(x => x && x.id);

    // 去重（同一首歌只留一次，保留亲和度更高的那条理由）
    const byId = new Map();
    pool.forEach(x => {
      const id = String(x.id);
      const prev = byId.get(id);
      if (!prev || (x._affinity || 0) > (prev._affinity || 0)) byId.set(id, x);
    });
    let uniq = Array.from(byId.values());

    /* 必须过滤掉「已知歌曲」+ 近 14 天听过 + 当日已推（换一批不重复）。
     * 注意：曲库歌在 isKnown 里判断（收藏/历史/歌单里出现过的都排掉）。 */
    const fresh = uniq.filter(x => !isKnown(x) && !insideRecent(x) && !recSeenIds.has(x.id));

    // 打分排序（曲库给个基础分，让 QQ/网易云的主流歌优先）
    const scored = fresh.map(x => {
      let s = scoreCandidate(x, profile, rnd);
      if (tagSrc(x) === 'catalog') s *= 0.85;   // 曲库只占一小部分，排序稍微靠后
      return { x, s };
    }).sort((a, b) => b.s - a.s);

    /* 按来源配额取：QQ 34 / 网易云 26 / 曲库 20，谁不够谁补。
     * 多样性：同一歌手最多 REC_ARTIST_CAP 首 + 内容类型分桶上限 REC_KIND_CAP。 */
    const artistCount = {};
    const kindCount = {};
    const picked = [];
    const takenBySrc = { qq: 0, nc: 0, catalog: 0, '': 0 };
    const quota = { qq: REC_QUOTA.qq, nc: REC_QUOTA.nc, catalog: REC_QUOTA.catalog, '': REC_SIZE };
    const pickedIds = new Set();
    const tryTake = (x) => {
      if (!x || pickedIds.has(x.id)) return false;
      const keys = songArtists(x).map(normArtist).filter(Boolean);
      if (keys.some(k => (artistCount[k] || 0) >= REC_ARTIST_CAP)) return false;
      const kind = contentKind(x);
      const kindLimit = REC_KIND_CAP[kind];
      if (kind !== 'song' && kindLimit && (kindCount[kind] || 0) >= kindLimit) return false;
      keys.forEach(k => { artistCount[k] = (artistCount[k] || 0) + 1; });
      if (kind) kindCount[kind] = (kindCount[kind] || 0) + 1;
      picked.push(x); pickedIds.add(x.id);
      takenBySrc[tagSrc(x)] = (takenBySrc[tagSrc(x)] || 0) + 1;
      return true;
    };
    // 第一轮：严格按配额取（QQ→网易云→曲库）
    for (const src of ['qq', 'nc', 'catalog']) {
      for (const item of scored) {
        if (picked.length >= REC_SIZE) break;
        if ((takenBySrc[src] || 0) >= (quota[src] || 0)) break;
        if (tagSrc(item.x) !== src) continue;
        tryTake(item.x);
      }
    }
    // 第二轮：按「剩余配额」补齐（仍按 qq → nc → catalog 顺序，轮到哪边不够就继续往下找），
    // 多样性限额不变。这样不会出现「QQ 先占满空位、把网易云和曲库挤掉」。
    if (picked.length < REC_SIZE) {
      for (const src of ['qq', 'nc', 'catalog']) {
        if (picked.length >= REC_SIZE) break;
        if ((takenBySrc[src] || 0) >= (quota[src] || 0)) continue;   // 这个源已经取够配额
        for (const item of scored) {
          if (picked.length >= REC_SIZE) break;
          if ((takenBySrc[src] || 0) >= (quota[src] || 0)) break;
          if (tagSrc(item.x) !== src || pickedIds.has(item.x.id)) continue;
          tryTake(item.x);
        }
      }
    }
    // 第三轮：还有空位（某源实在不够配额）→ 不限来源顺序，按 scored 顺序补满
    if (picked.length < REC_SIZE) {
      for (const item of scored) {
        if (picked.length >= REC_SIZE) break;
        if (pickedIds.has(item.x.id)) continue;
        tryTake(item.x);
      }
    }
    // 第四轮：仍不够（曲库/榜单都少）→ 放宽歌手/类型限额再补（但仍不许重复当日已推的）
    if (picked.length < REC_SIZE) {
      const lazy = (x) => { if (x && x.id && !pickedIds.has(x.id)) { picked.push(x); pickedIds.add(x.id); } };
      for (const src of ['qq', 'nc', 'catalog']) {
        if (picked.length >= REC_SIZE) break;
        const extra = src === 'catalog' ? catList : (src === 'qq' ? hotQQs : hotNCs);
        for (const x of extra) {
          if (picked.length >= REC_SIZE) break;
          if (isKnown(x) || insideRecent(x) || recSeenIds.has(x.id)) continue;
          lazy(x);
        }
      }
    }
    // 第五轮（最后兜底）：今日源实在不够（换过很多批 / 榜单被推完）→ 允许当日重复，但绝不推已听过的
    if (picked.length < REC_SIZE) {
      const lazy2 = (x) => { if (x && x.id && !pickedIds.has(x.id)) { picked.push(x); pickedIds.add(x.id); } };
      for (const src of ['qq', 'nc', 'catalog']) {
        if (picked.length >= REC_SIZE) break;
        const extra = src === 'catalog' ? catList : (src === 'qq' ? hotQQs : hotNCs);
        for (const x of extra) {
          if (picked.length >= REC_SIZE) break;
          if (isKnown(x) || insideRecent(x)) continue;
          lazy2(x);
        }
      }
    }

    const list = clearFinalize(picked);
    picked.forEach(x => { if (x && x.id) recSeenIds.add(x.id); });
    const rec = {
      date: today,
      v: REC_CACHE_V,
      list,
      cold: noData,
      artists: profile.topArtists.slice(0, 8),
      builtAt: Date.now(),
      source: 'mixed'
    };
    /* 预生成的批次不写 dailyRec：那是「当前展示的这一批」的缓存，
     * 让预生成覆盖它会导致重启后又看到队列里的其它批。 */
    if (!keepCache) { library.dailyRec = rec; saveLibrary(); }
    return rec;
  })().finally(() => { _recBuilding = null; });

  return _recBuilding;
}

/* ============ 播放行为埋点 ============
 * 记录"听了多久 / 是否听完 / 是否跳过 / 听了几次"，用于每日推荐的画像与排序。
 * 只在真正开始播放后累计；切歌时把上一首的结算落盘。
 */
let _playTrack = null;   // { id, start, maxSec, dur }

function behaviorOf(id) {
  if (!library.behavior) library.behavior = {};
  let b = library.behavior[id];
  if (!b) {
    b = library.behavior[id] = { plays: 0, sec: 0, dur: 0, done: 0, skips: 0, last: 0 };
  }
  return b;
}

/* 开始播放一首歌：登记起点。真正的累加在 settles 里做。 */
function beginTrack(song) {
  if (!song || !song.id) return;
  _playTrack = { id: song.id, start: 0, maxSec: 0, dur: 0 };
}

/* 播放中定时累计"听了多长"（按真实播放进度推进，拖动进度条不算偷听） */
function tickTrack(t) {
  if (!_playTrack) return;
  const cur = Number(t) || 0;
  const d = Number(audio.duration) || 0;
  if (d > 0) _playTrack.dur = d;
  // 只累计正向小步进，避免 seek 造成一次性大跳
  const delta = cur - _playTrack.start;
  if (delta > 0 && delta < 5) _playTrack.maxSec += delta;
  _playTrack.start = cur;
}

/* 结算：把这一首的播放结果写进 behavior。
 * ratio = 实际听的比例。>=0.85 记完播；<0.25 记一次跳过（用户不要这首歌）。 */
function settleTrack(ended) {
  const t = _playTrack;
  if (!t) return;
  _playTrack = null;
  const b = behaviorOf(t.id);
  const dur = t.dur || 0;
  const heard = Math.max(0, t.maxSec);
  const ratio = dur > 0 ? Math.min(1, heard / dur) : 0;

  b.plays += 1;
  b.sec += heard;
  if (dur > 0) b.dur = dur;
  b.last = Date.now();
  if (ended || ratio >= 0.85) b.done += 1;
  else if (ratio > 0 && ratio < 0.25) b.skips += 1;

  saveLibrary();
}

function addHistory(song) {
  library.history = (library.history || []).filter(s => s && s.id !== song.id);
  library.history.unshift({ ...song });
  library.history = library.history.slice(0, 100);
  _knownCache = null;   // 播放记录变了，已知库要重建
  saveLibrary();
}
function updateLikeUI() {
  const btn = $('#btnLike');
  const liked = !!(current && isLiked(current.id));
  btn.classList.toggle('liked', liked);
  btn.innerHTML = ico('heart', liked ? 'fill' : '');
  btn.title = liked ? '取消收藏' : '收藏';
}

/* ---------- 视图切换 ---------- */
const views = ['discover', 'search', 'favorite', 'history', 'playlists', 'bili-fav', 'nc-fav', 'qq-fav', 'pl-detail', 'comments', 'mv', 'downloads', 'eq', 'settings'];
let viewBefore = '';   // 记录上一个视图，用来判断「离开 MV 页」要不要停视频
let cloudTab = 'qq-fav';   // 云端歌单页内当前分类：qq-fav = QQ 音乐歌单 / nc-fav = 网易云歌单
function go(v, push = true) {
  // 侧栏「云端歌单」是合并入口：落到页内当前分类（默认 QQ 音乐歌单），
  // 内部仍复用原来的 qq-fav / nc-fav 两个视图 id，登录态刷新等既有逻辑无需改动。
  if (v === 'cloud') v = cloudTab || 'qq-fav';
  if (!views.includes(v)) return;
  if (push && v !== view) { viewStack = viewStack.slice(0, viewPos + 1); viewStack.push(v); viewPos = viewStack.length - 1; }
  // 离开 MV 页必须停视频（否则会一直后台播放、还占着带宽）
  // 离开 MV 页：默认不停视频，用户去翻评论/看歌单时 MV 应该继续放。
  // 只有三种情况要停：① 离开的原因是要播别的歌（由 playSong 处理）
  // ② 进入搜索以外的"换场景"操作时也不停 —— 真正的停止由用户点暂停或切歌触发。
  if (view === 'mv' && v !== 'mv' && typeof leaveMvStage === 'function') leaveMvStage();
  view = v;
  if (v === 'qq-fav' || v === 'nc-fav') cloudTab = v;
  views.forEach(x => { const el = $('#view-' + x); if (el) el.style.display = x === v ? '' : 'none'; });
  $$('.nav-item').forEach(b => {
    const on = b.dataset.view === ((v === 'qq-fav' || v === 'nc-fav') ? 'cloud' : v);
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  toggleLyric(false);              // 切视图时收起全屏歌词，避免浮层挡住内容看起来“点了没反应”
  $('#content').scrollTop = 0;
  if (v === 'favorite') renderSimple($('#favoriteList'), library.favorites, '还没有收藏的歌曲，点歌曲右侧 ♡ 即可收藏');
  if (v === 'history') renderSimple($('#historyList'), library.history, '还没有播放记录');
  if (v === 'playlists') { renderPlaylists(); }
  if (v === 'bili-fav') loadFolders();
  if (v === 'nc-fav') loadNcFolders();
  if (v === 'qq-fav') loadQqFolders();
  if (v === 'pl-detail') renderPdHead();
  if (v === 'comments') renderComments();
  if (v === 'downloads') renderDownloads();
  if (v === 'eq') renderEq();
  if (v === 'settings') syncSettings();
}
function back() { if (viewPos > 0) { viewPos--; go(viewStack[viewPos], false); } }
function forward() { if (viewPos < viewStack.length - 1) { viewPos++; go(viewStack[viewPos], false); } }

/* ---------- 列表渲染 ---------- */
function songRow(s, i, listName) {
  const playing = current && current.id === s.id;
  const liked = isLiked(s.id);
  // 来源小标签：让用户一眼看出这首歌来自哪个平台（B 站源不标，避免满屏都是）
  const src = songSource(s);
  const alt = s._altBvid ? '<span class="src-tag alt" title="原平台放不了，已换到B站">换源</span>' : '';
  const tagText = src === 'netease' ? '网易云' : (src === 'qq' ? 'QQ' : (src === 'catalog' ? (String(s.id || '').startsWith('idx-') ? '索引' : '曲库') : ''));
  const tagCls = src === 'netease' ? ' src-tag-nc' : (src === 'qq' ? ' src-tag-qq' : (src === 'catalog' ? ' src-tag-cat' : ''));
  const tag = tagText ? '<span class="src-tag' + tagCls + '">' + tagText + '</span>' : '';
  const icAttr = (!s.pic && String(s.id || '').startsWith('idx-')) ? ' data-ic="' + esc(s.id) + '"' : '';
  return '<div class="song-row' + (playing ? ' playing' : '') + '" data-id="' + esc(s.id) + '" data-list="' + listName + '" data-i="' + i + '">' +
    '<div class="idx">' + (playing ? ico('music') : String(i + 1).padStart(2, '0')) + '</div>' +
    '<div class="thumb"><img' + icAttr + ' src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"></div>' +
    '<div class="name"><span class="txt">' + esc(s.title) + '</span>' + tag + alt + '</div>' +
    '<div class="artist">' + artistLinks(s.author) + '</div>' +
    '<div class="playnum">' + (s.play && s.play > 1000 ? fmtNum(s.play) + ' 次播放' : '') + '</div>' +
    '<div class="dur">' + esc(s.duration || '') + '</div>' +
    '<div class="row-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart', liked ? 'fill' : '') + '</div>' +
    '</div>';
}
function renderSimple(el, list, emptyText) {
  if (!el) return;
  if (!list || !list.length) { el.innerHTML = '<div class="empty">' + esc(emptyText) + '</div>'; return; }
  const key = el.id;
  el.innerHTML = '<div class="row-head"><span class="rh-idx">#</span>'
    + '<span class="rh-name">标题</span><span class="rh-artist">歌手</span>'
    + '<span class="rh-play"></span><span class="rh-dur">时长</span><span></span>'
    + '</div>' + list.map((s, i) => songRow(s, i, key)).join('');
  hydrateIndexCovers(el);
}
function renderSongCards(el, list) {
  if (!el) return;
  if (!list || !list.length) { el.innerHTML = '<div class="empty">暂时没有内容，稍后重试</div>'; return; }
  el.innerHTML = list.slice(0, 12).map((s, i) =>
    '<div class="song-card" data-id="' + esc(s.id) + '" data-list="' + el.id + '" data-i="' + i + '">' +
    '<div class="song-cover"><img' + ((!s.pic && String(s.id || '').startsWith('idx-')) ? ' data-ic="' + esc(s.id) + '"' : '') + ' src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"><span class="rank-badge">' + (i + 1) + '</span><span class="play-overlay">▶</span></div>' +
    '<div class="t">' + esc(s.title) + '</div><div class="a">' + artistLinks(s.author) + '</div></div>').join('');
  hydrateIndexCovers(el);
}

/* 发现页「排行榜」卡片：矮卡（52px 封面 + 榜名 + 一句话描述 + 曲数），点进完整榜单 */
function renderChartCards(el, charts) {
  if (!el) return;
  if (!charts || !charts.length) { el.innerHTML = '<div class="empty">排行榜同步中，稍后重试</div>'; return; }
  el.innerHTML = charts.map(c => {
    const desc = String(c.desc || '每日更新');
    return '<div class="chart-card" role="button" tabindex="0" data-chart-id="' + esc(c.id) + '" aria-label="' + esc(c.name + '，' + desc) + '">'
      + '<div class="chart-cover">'
      + (c.cover ? '<img src="' + esc(pic(c.cover)) + '" alt="" loading="lazy" onerror="this.style.opacity=0">' : '')
      + '<span class="chart-badge">榜</span></div>'
      + '<div class="chart-body"><div class="chart-name">' + esc(c.name) + '</div>'
      + '<div class="chart-sub">' + esc(desc) + ' · ' + (c.count || 0) + ' 首</div>'
      + '</div></div>';
  }).join('');
  el.querySelectorAll('.chart-card').forEach(card => {
    const open = () => {
      const c = charts.find(x => x.id === card.dataset.chartId);
      if (c) openCatalogPlaylist(c.id, c);
    };
    card.onclick = open;
    card.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
  });
}
function renderCurrentViews() {
  if (view === 'favorite') renderSimple($('#favoriteList'), library.favorites, '还没有收藏的歌曲');
  if (view === 'history') renderSimple($('#historyList'), library.history, '还没有播放记录');
  if (view === 'search') {
    if (searchType === 'song' && searchAggregate()
      && (mixState.catalog.length + mixState.qq.length + mixState.nc.length + mixState.bili.length)) renderMixColumns();
    else renderSimple($('#searchList'), window._searchResults || [], '没有找到相关歌曲');
  }
  if (view === 'pl-detail') renderSimple($('#pdList'), pdState.list, '这个歌单还没有歌曲');
  // 歌词页的音源/专辑/时长也要跟着刷新，否则换源后仍显示原平台
  try { updatePlayerUI(); } catch (e) {}
  updateLikeUI();
}
function getList(name) {
  if (name === 'rankGrid') return window._rank || [];
  if (name === 'hotList') return window._hot || [];
  if (name === 'newList') return window._newlist || [];
  if (name === 'popularList') return window._popular || [];
  if (name === 'searchList') return window._searchResults || [];
  if (name === 'dailyRecList') return window._dailyRecList || [];   // 今日推荐列表
  if (name === 'favoriteList') return library.favorites;
  if (name === 'historyList') return library.history;
  if (name === 'pdList') return pdState.list || [];
  if (name && name.startsWith('pl-')) { const p = library.playlists.find(x => x.id === name.slice(3)); return p ? p.songs : []; }
  return queue;
}

/* ---------- 歌曲来源判定（唯一入口，别在别处另写一套） ---------- *
 * 每首歌都带「原始来源」，播放时**永远优先用原平台的源**：
 *   原平台能播 → 直接用，画质/歌词/音质都是原生的；
 *   原平台放不了（没版权/没会员/下架）→ 才用歌名去B 站找替代（playViaBiliFallback）。
 * 判定优先级：originSource（导入时显式写的）> source > id 前缀 > 默认 bili。
 */
function songSource(song) {
  if (!song) return 'bili';
  const o = String(song.originSource || song.source || '').toLowerCase();
  if (o === 'netease' || o === 'nc') return 'netease';
  if (o === 'qq') return 'qq';
  if (o === 'bili' || o === 'bilibili') return 'bili';
  if (o === 'catalog' || o === 'index') return 'catalog';
  // 兜底看 id 前缀（老数据可能没有 source 字段）
  const id = String(song.id || '');
  if (id.startsWith('cat-') || id.startsWith('idx-')) return 'catalog';
  if (id.startsWith('nc-')) return 'netease';
  if (id.startsWith('qq-')) return 'qq';
  return 'bili';
}
function sourceLabel(src) {
  if (src === 'catalog') return '曲库（公开音源）';
  return src === 'netease' ? '网易云' : (src === 'qq' ? 'QQ 音乐' : 'B 站');
}

/* ---------- 换源：原平台放不了就去B 站找 ---------- *
 * 私人使用场景：网易云/QQ 歌单里没版权、没会员的歌，用歌名去B 站找同款播放。
 * 引擎侧用「书名号 + 歌名/歌手 + 时长」综合评分挑选（见 bili-core.js findByTitle），
 * 这里只负责：请求候选 → 逐个试能否拿到音源 → 成功就换过去。
 * 换源结果会记在 song 上（_altBvid），同一首重复播放就不用再搜一次。
 */
/* 判断一条 B 站视频标题是否「对得上」曲库歌名（与引擎 SourceB 的 TitleTier 同口径）：
 *   归一化后完全相同 / 标题包含完整歌名 / 顺序包含且多出字数受控（缺字、错字）。
 * 用于核对旧版换源缓存是否还被新算法认可——比如旧缓存把《我想牵你的手》换到了
 * 《沉沦与遐想》（标题里只有一句歌词），这里会判为对不上并重新搜。 */
function _normSong(s) {
  return String(s || '').toLowerCase()
    .replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, '')
    .replace(/[【】\[\]（）()《》"'、,，.。!！?？~～\-—–_/\\|:：;；*#@&+≈·•…]/g, '');
}
function _isSubseq(needle, hay) {
  if (!needle || !hay) return false;
  let i = 0;
  for (const c of hay) if (c === needle[i] && ++i === needle.length) return true;
  return false;
}
function _cleanTitle(title) {
  let t = String(title || '').trim();
  if (!t) return '';
  t = t.replace(/[（(【\[][^（()）【】\[\]]*[)）】\]]/g, '');
  t = t.replace(/\s*(插曲|主题曲|片头曲|片尾曲|推广曲|宣传曲|概念曲|背景音乐|BGM|配乐|原声)\s*$/i, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t.length >= 2 ? t : String(title || '').trim();
}
/* 与引擎 SourceB 的 TitleTier/IsNear 同口径：
 *   书名号后紧跟「插曲/主题曲/…」的是作品名（不算歌名，也不能用来否决）；
 *   其余书名号里出现「别的歌名」→ 直接否决（避免歌词含搜索词的另一首歌）。 */
function _titleTier(keys, norm) {
  if (!norm) return 0;
  let best = 0;
  for (const k of keys) {
    if (!k) continue;
    if (k === norm) return 3;
    // 与后端一致：整条标题包含短歌名只在歌名够长(≥5)时才算完整命中；
    // 短歌名（如「广寒光」）靠下面的「顺序包含 + 多出字数受控」走近似档
    if (norm.length >= 5 && k.includes(norm)) return 3;
    const extra = Math.abs(k.length - norm.length);
    if (norm.length < 5 && k.length > norm.length) {
      // 短歌名 + 很长的标题：歌名片段出现在标题里且附近没有「别的《歌名》」佐证之外的内容
      // （视频站正片标题常把整段简介塞进标题；此时 2 的额外字数上限对短歌名过严）
      if (k.includes(norm)) best = Math.max(best, 2);
    }
    const maxExtra = Math.max(1, Math.ceil(Math.min(k.length, norm.length) / 4));
    if (k.length >= norm.length && norm.length >= 3 && _isSubseq(norm, k) && extra <= maxExtra) best = Math.max(best, 2);
    if (k.length >= 4 && _editDist(k, norm, norm.length >= 7 ? 2 : 1) <= (norm.length >= 7 ? 2 : 1)) best = Math.max(best, 1);
  }
  return best;
}
function _editDist(a, b, cap) {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j), cur = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i; let rowMin = cur[0];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > cap) return cap + 1;
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}
function _isNear(b, norm) { return _titleTier([b], norm) >= 2; }
function _isNearLike(b, norm) { return _titleTier([b], norm) >= 1; }
function biliTitleMatches(videoTitle, songTitle) {
  const raw = String(videoTitle || '');
  const vt = _normSong(raw), st = _normSong(songTitle);
  if (!vt || !st) return false;
  const sc = _normSong(_cleanTitle(songTitle));
  const targets = [st, ...(sc && sc !== st ? [sc] : [])];
  const all = [...raw.matchAll(/《([^》]{1,50})》/g)];
  const other = [], work = [];
  for (const m of all) {
    const after = raw.slice(m.index + m[0].length);
    if (/^\s*(插曲|主题曲|片头曲|片尾曲|推广曲|宣传曲|概念曲|背景音乐|BGM|配乐|原声)/i.test(after)) work.push(_normSong(m[1]));
    else other.push(_normSong(m[1]));
  }
  const ann = (b) => {
    for (const m of raw.matchAll(/[（(【\[][^（()）【】\[\]]*[)）】\]]/g)) {
      if (_normSong(m[0]).includes(b) || _normSong(m[0].replace(/[（()）【】\[\]]/g, '')).includes(b)) return true;
    }
    return false;
  };
  // 标题里写了《别的歌名》→ 这是另一首歌（搜索词只是它的歌词），一律不认
  if (other.some(b => b.length >= 2 && !targets.some(t => _isNear(b, t)) && !ann(b))) return false;
  const keys = [vt, ...other];
  for (const w of work) if (targets.some(t => _isNearLike(w, t))) keys.push(w);
  // 每个钥匙单独比、合在一起也比；命中任一歌名口径即算对得上
  for (const tg of targets) {
    if (_titleTier(keys, tg) > 0) return true;
    for (const k of keys) if (k && _titleTier([k], tg) > 0) return true;
  }
  return false;
}

async function playViaBiliFallback(song) {
  if (!song || !song.id) return false;
  let fbWeak = false;   // 这次是不是"没找到原曲、退回最接近的"
  // 本来就是B 站源的不用换（B 站自己放不出来说明视频本身有问题）
  if (songSource(song) === 'bili') return false;

  try {
    // 缓存：同一首换过源就直接复用，省一次搜索。
    // ⚠️ 但缓存是「上一次换源时」算的：旧版算法可能把它换到了错误的歌（例如《我想牵你的手》
    //    曾被换到《沉沦与遐想》）。换源算法升级后，复用的缓存在这里先核对一次：
    //    取回视频标题，只有标题里仍能对上歌名（精确/近似）才沿用，否则作废并重新搜。
    let candidates = [];
    if (song._altBvid && song._altCid) {
      let okCache = false;
      try {
        const info = await api('/api/video?bvid=' + encodeURIComponent(song._altBvid));
        const realTitle = (info && info.title) || '';
        if (realTitle && biliTitleMatches(realTitle, song.title)) {
          okCache = true;
          song._altTitle = realTitle;
          candidates = [{ id: song._altBvid, bvid: song._altBvid, cid: song._altCid, title: realTitle, author: song.author, cid: song._altCid }];
        } else {
          // 旧缓存对不上 → 作废，重新走 /api/fallback
          delete song._altBvid; delete song._altCid; delete song._altTitle; delete song._altScore;
        }
      } catch (e) { okCache = false; }
      if (!okCache) {
        const dur = Number(song.durationSec)
          || (song.durationMs ? Math.round(song.durationMs / 1000) : 0)
          || (song.duration ? parseDurToSec(song.duration) : 0);
        const r = await api('/api/fallback?title=' + encodeURIComponent(song.title || '')
          + '&artist=' + encodeURIComponent(song.author || '')
          + '&duration=' + (dur || 0)
          + '&want=3');
        candidates = (r && r.list) || [];
      }
    } else {
      const dur = Number(song.durationSec)
        || (song.durationMs ? Math.round(song.durationMs / 1000) : 0)
        || (song.duration ? parseDurToSec(song.duration) : 0);
      const r = await api('/api/fallback?title=' + encodeURIComponent(song.title || '')
        + '&artist=' + encodeURIComponent(song.author || '')
        + '&duration=' + (dur || 0)
        + '&want=3');
      candidates = (r && r.list) || [];
      fbWeak = !!(r && r.weak);
    }
    if (!candidates.length) return false;

    /* 并行预取所有候选的 cid 与音源地址（而不是一个一个串行等）。
     * 串行的话 3 个候选最坏要等 6 次往返，用户会明显感觉到"点了半天才出声"；
     * 并行之后总耗时 ≈ 最慢的那一个，起播快很多。 */
    const q = library.settings.quality || 80;
    const resolved = await Promise.all(candidates.map(async c => {
      try {
        let cid = c.cid || 0;
        if (!cid) {
          const info = await api('/api/video?bvid=' + encodeURIComponent(c.bvid || c.id));
          cid = info && info.cid;
        }
        if (!cid) return null;
        const pr = await api('/api/playurl?bvid=' + encodeURIComponent(c.bvid || c.id)
          + '&cid=' + cid + '&qn=' + (Number(q) || 80));
        if (!pr || pr.code !== 0 || !pr.src) return null;
        return { c, cid, pr };
      } catch (e) { return null; }
    }));

    // 按原候选评分顺序取第一个可用的（Promise.all 保持顺序，所以还是最优优先）
    const hit = resolved.find(x => x);
    if (!hit) return false;

    {
      const { c, cid, pr } = hit;
      // 命中：记账 + 播放
      song._altBvid = c.bvid || c.id;
      song._altCid = cid;
      song._altTitle = c.title;
      song._altScore = c._score;
      audio.src = pr.src;
      audio.currentTime = 0;
      $('#qualityTag').textContent = fmtQuality(pr.quality) + '·B 站';
      resolvingPlay = false;
      if (wantPlay) { startPlay(song); } else { armPendingPlay(song, true); }
      updatePlayerUI();
      // 歌词改用这首B 站视频的（原平台歌词可能对不上，B 站这边按标题重新匹配）
      loadLyrics(c.bvid || c.id, cid, c.title, c.author, false, (c.durationSec || 0) * 1000, false);
      renderCurrentViews();
      refreshCommentCount(song);   // 评论/评论数跟着换到的这条B 站视频走
      toast(fbWeak
        ? '没找到原曲，已给你放了最接近的一条：' + String(c.title || '').slice(0, 24)
        : '已切换 B 站音源：' + String(c.title || '').slice(0, 24));
      return true;
    }
  } catch (e) { }
  // 彻底没找到：把上一首的 audio.src 清掉，否则用户点播放会继续放上一首
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
  return false;
}

/* 「这次播放由用户手势发起」标记：点击委托/播放键在调用 playSong 前打开 armedGesture，
 * 异步解析返回、真正调 audio.play() 时据此判断能不能直接出声（最多保活 15 秒）。
 * 浏览器自动播放策略只认同步的用户手势，Promise 回调里再 play() 会被拦；
 * 所以要记住意图，而不是等 catch 里猜。 */
let armedGesture = false;
let armedAt = 0;
function withGesture(fn) {
  armedGesture = true;
  armedAt = Date.now();
  userWantsPlay = true;      // 只要是用户点出来的操作，切歌后就要出声
  wantOn = true;             // 用户任何一次点击都算"要求出声"（暂停键除外，它在 togglePlay 里显式 userPause）
  let r;
  try { r = fn(); }
  finally {
    // 同步部分跑完就落下：之后 await 回来时不再是"用户手势进行中"，
    // 解析慢 / 窗口切回来 / 后台恢复这些情况都不会被误判成"刚点过"
    const t = setTimeout(() => { armedGesture = false; }, 0);
    if (t && t.unref) t.unref();
  }
  return r;
}
function gestureFresh() { return armedGesture && (Date.now() - armedAt < 15000); }
/* 重新武装手势窗口（不包调用，只标记）：用户在待播态亲手点击时用，让这一次点击算"用户手势" */
function armGestureNow() { armedGesture = true; armedAt = Date.now(); userWantsPlay = true; }

/* ================= 「没暂停就继续放」恢复引擎 =================
 * 统一处理所有"音乐莫名其妙安静了"的情况：解析失败/超时、播放出错、播放被浏览器或系统拦住、
 * 缓冲卡死、窗口切回来没声音、系统媒体键被忽略……只要用户没下过暂停指令（wantOn=true），
 * 就自动重试/重解析/切源，直到真的出声；同一首连续失败超过次数就换下一首，绝不静默停摆。 */
function noteRecover(text) {
  const now = Date.now();
  if (now - lastRecoverNote < 4000) return;   // 同一条提示 4 秒内不刷屏
  lastRecoverNote = now;
  toast(text);
}
function bumpRecovery() {
  recoveryCount++;
  clearTimeout(recoveryResetTimer);
  recoveryResetTimer = setTimeout(() => { recoveryCount = 0; }, 30000);
}
function clearStallWatch() { clearTimeout(stallTimer); stallTimer = 0; }
/* 在放时挂上卡顿看门狗：到点还没往前走（或已暂停）就重新拉起 */
function armStallWatch() {
  clearStallWatch();
  const t0 = Date.now(), p0 = audio.currentTime || 0, id = current && current.id;
  stallTimer = setTimeout(() => {
    stallTimer = 0;
    if (!wantOn || !audio.src || audio.ended || mvActive() || resolvingPlay) return;
    if (!current || current.id !== id) return;
    if (!audio.paused && (Date.now() - t0 < STALL_MS) && (audio.currentTime !== p0 || audio.readyState >= 3)) {
      armStallWatch();   // 还在动：续挂
      return;
    }
    // 卡住了（没动 / 被暂停 / 出错）→ 走统一恢复，能续播就原地续播，不行就重解析
    ensurePlaying('stall');
  }, STALL_MS);
}
/* 统一恢复入口：用户意图=要放，但媒体没在放（或出错）→ 想办法让它放起来。
 * reason: play-reject / play-error / resolve-fail / timeout / source-error / kick / stall / manual / visibility */
function ensurePlaying(reason) {
  if (!wantOn) return false;
  if (resolvingPlay) return true;            // 已经在解析，解析完会自动起播
  if (mvActive() || mvBusy()) return true;   // MV 接管中，不抢
  if (audio.paused === false && !audio.ended) return true;  // 已经在响
  if (Date.now() - lastRecoverAt < RECOVER_MIN_GAP) return true;  // 防抖：同一瞬间多个事件只处理一次
  if (recoveryBusy) return true;
  if (recoveryCount > 8) {                   // 连续恢复太多次：先别死循环
    return false;
  }
  // 同一首歌自动恢复已失败两次 → 不再死磕它，换下一首（列表循环/随机交给 next 处理）
  if (recoveryFailSongId && current && current.id === recoveryFailSongId && recoveryCount >= 2) {
    if (queue.length > 1) {
      recoveryFailSongId = ''; recoveryCount = 0; recoveryBusy = true; lastRecoverAt = Date.now();
      noteRecover('这首试了几次都没声，先换下一首');
      setTimeout(() => { recoveryBusy = false; if (wantOn) next(false); }, 1200);
      return true;
    }
    return false;
  }
  const s = current || (idlePreset() && idlePreset().song) || null;
  if (!s || !s.id) return false;
  clearStallWatch();
  if (!audio.src || reason === 'resolve-fail' || reason === 'timeout' || reason === 'source-error') {
    // 没音源 / 源已失效 / 解析失败 / 卡死 → 重新解析这首歌（重走换源匹配，有弱分兜底）
    recoveryBusy = true; lastRecoverAt = Date.now(); bumpRecovery();
    if (reason === 'resolve-fail') noteRecover('没拿到音源，正在重试：' + String(s.title || '').slice(0, 18));
    else noteRecover('播放中断，正在重新加载：' + String(s.title || '').slice(0, 18));
    const pool = queue.length ? queue.slice() : [s];
    let i = pool.findIndex(x => x && x.id === s.id);
    if (i < 0) { pool.unshift(s); i = 0; }
    try { playSong(s, pool, i).finally(() => { recoveryBusy = false; lastRecoverAt = 0; }); }
    catch (e) { recoveryBusy = false; lastRecoverAt = 0; }
    return true;
  }
  // 有音源、只是没在放 → 直接续播；被浏览器拦了（非用户手势）就转待播由用户手势续上
  recoveryBusy = true; lastRecoverAt = Date.now();
  const p = audio.play();
  if (p && p.then) {
    return p.then(() => { recoveryBusy = false; lastRecoverAt = 0; recoveryFailSongId = ''; wasPlaying = true; clearTimeout(stallTimer); armStallWatch(); return true; })
      .catch(err => {
        recoveryBusy = false; lastRecoverAt = 0;
        if (err && err.name === 'AbortError') return true;
        // 被拦：换源（重解析）一次，源本身没问题但播放被策略挡住
        bumpRecovery();
        noteRecover('被系统拦了一下，正在重新加载：' + String((current && current.title) || '').slice(0, 18));
        const s2 = current || s, pool2 = queue.length ? queue.slice() : [s2];
        let i2 = pool2.findIndex(x => x && x.id === s2.id); if (i2 < 0) { pool2.unshift(s2); i2 = 0; }
        try { playSong(s2, pool2, i2); } catch (e) {}
        return false;
      });
  }
  recoveryBusy = false;
  return true;
}

/* 播放失败提示的节流：同一首每 8 秒最多弹一次 */
let lastRecoverNoteAt = 0;
function notePlayProblem(text) {
  const now = Date.now();
  if (now - lastRecoverNoteAt < 8000) return;
  lastRecoverNoteAt = now;
  toast(text);
}

/* 解析看门狗：任何一次解析 fail/挂起（接口超时、异常被吞、await 永不返回），
 * resolvingPlay 卡在 true 就会让「点播放键」全被当成"取消解析"而毫无反应。
 * 所以每次置 resolvingPlay=true 都挂一个兜底定时器：到点还没落位就强制收尾，
 * 并把界面拨回可点状态（待播），保证用户再点一定能重试。 */
let resolveWatch = 0;
const RESOLVE_STUCK_MS = 45000;
function armResolveWatch(song) {
  clearTimeout(resolveWatch);
  const id = song && song.id;
  resolveWatch = setTimeout(() => {
    if (!resolvingPlay) return;
    if (current && id && current.id !== id) return;   // 已经换歌了，不打扰新歌
    armPendingPlay(current || { id: id || '' }, true);
    // 用户没要求暂停过：解析超时只是故障，不只是提示点重试，直接自动再来一次
    if (wantOn) { recoveryFailSongId = ''; ensurePlaying('timeout'); }
    else toast('音源解析超时，点播放键重试');
  }, RESOLVE_STUCK_MS);
}
function clearResolveWatch() { clearTimeout(resolveWatch); resolveWatch = 0; }

/* 待播：音源已经解析好，但不立刻出声（浏览器不让无手势自动播放时，不让用户以为卡住）。
 * 保留已解析的地址（audio.src），这样用户再点一次播放时能秒起，不用重新解析/重新搜。 */
function armPendingPlay(song, silent) {
  audio.pause();
  clearResolveWatch();
  clearStallWatch();
  wantPlay = false;
  resolvingPlay = false;
  // 待播不是用户暂停：wantOn 保持原样，下次用户手势/系统媒体键来了立刻起播
  pendingPlay = { id: song.id };
  if (typeof updatePlayerUI === 'function') updatePlayerUI();
  if (!silent) toast('已准备好：' + String(song.title || '').slice(0, 20) + '，点播放开始');
}

/* 真正起播：成功则清掉待播标记；被自动播放策略拦掉就转为待播（用户再点一次即可）。 */
function startPlay(song) {
  const wantId = song && song.id;
  clearResolveWatch();
  resolvingPlay = false;
  const p = audio.play();
  if (!p || !p.then) { pendingPlay = null; return; }
  return p.then(() => {
    if (pendingPlay && (!wantId || pendingPlay.id === wantId)) pendingPlay = null;
    recoveryFailSongId = '';   // 起播成功，清掉"连续失败"标记
    const bp = $('#btnPlay'); if (bp) bp.title = '';
    armStallWatch();           // 挂卡顿看门狗：在放但卡死了也会自动重拉
    return true;
  }).catch(err => {
    // AbortError：播放过程中又被换掉 src，属正常打断，不要误报成"被浏览器拦了"
    if (err && err.name === 'AbortError') return;
    /* 就是这一下点「播放全部/点歌」被浏览器策略拦住：
     * 不是让用户"再点一次"，而是**立刻用同一次点击的手势窗口重试**（保留已解析地址，不重新解析）。
     * 重试成功就正常出声；仍不行才转「待播」并留提示，状态机不乱。 */
    const p2 = audio.play();
    if (p2 && p2.then) {
      return p2.then(() => {
        if (pendingPlay && (!wantId || pendingPlay.id === wantId)) pendingPlay = null;
        recoveryFailSongId = '';
        const bp = $('#btnPlay'); if (bp) bp.title = '';
        armStallWatch();
        return true;
      }).catch(err2 => {
        armPendingPlay(song, true);
        // 用户没要求暂停：这只是被系统/浏览器拦了，等窗口切回或系统媒体键到来时 ensurePlaying 会再试
        if (wantOn && err2 && err2.name !== 'NotAllowedError') {
          setTimeout(() => { if (wantOn) ensurePlaying('play-reject'); }, 800);
        }
        return false;
      });
    }
    armPendingPlay(song, true);
    return false;
  });
}

/* "03:26" → 206 */
function parseDurToSec(s) {
  const m = String(s || '').match(/(\d+):(\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

/* ---------- 播放器 ---------- */
async function playSong(song, list, index) {
  if (!song || !song.id) return;
  // 换歌 = 旧 MV 必须停（不管当前在哪个页面，MV 可能正在后台播）
  const vPrev = $('#mvVideo');
  if (vPrev && mvState && mvState.src && !vPrev.paused) { try { stopVideo(true); } catch (e) {} }
  // 用户是在 MV 页点「下一首/上一首」的：新歌若有 MV 就直接切到新歌的 MV，
  // 若没有 MV 就退回听歌页，绝不把上一首的 MV 画面留在那儿。
  // 只有「切歌按钮」才自动跟随 MV；从歌单点歌仍按老规矩停在听歌页。
  const fromMv = view === 'mv';
  const followMv = fromMv && mvFollow;   // mvFollow 由 next/prev 置位，见下方
  mvFollow = false;
  const hadMv = !!(mvState && mvState.available && mvState.src);
  if (hadMv) { try { stopVideo(true); } catch (e) {} }
  mvState = { song: null, source: '', id: '', available: false, src: '', qualities: [], activeKey: '', seekTo: 0, opening: false };
  mvReq++;                                          // 作废上一首还没回来的 MV 解析
  // 立刻离开 MV 页，避免新歌解析的那几百毫秒里还盯着旧 MV 画面
  // 注意：首页视图名是 'discover'，不是 'home'（写错会导致 go() 直接 return，页面卡在 MV）
  if (fromMv) go('discover', false);
  // 记下"传进来的这张列表"是不是跟当前队列同一批歌（同一批 = 只是切歌，不算换队列）
  const sameList = !!(list && list.length && list.length === queue.length &&
    list.every((s, k) => s && queue[k] && s.id === queue[k].id));
  if (list && list.length) { queue = Array.prototype.slice.call(list); qIndex = index == null ? queue.findIndex(s => s.id === song.id) : index; }
  else if (qIndex < 0 || !queue[qIndex] || queue[qIndex].id !== song.id) { queue = [song]; qIndex = 0; }
  // 换了一张完全不同的列表（换歌单/换榜单）→ 旧的随机历史不再对应这条时间线，清掉
  if (!sameList && list && list.length) clearShuffleHistory();
  // 切歌前先把上一首的播放结果结算掉，否则"听到一半切掉"这条信号会丢
  settleTrack(false);
  /* 换歌：先把上一首的声音停下来、把它的地址清掉。
   * 否则解析失败时 audio.src 还指着上一首，用户再点播放键会"回到上一首"。 */
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
  pendingPlay = null;   // 换歌了，旧歌的待播标记作废
  clearStallWatch();    // 换歌了，旧歌的卡顿看门狗作废
  resolvingPlay = true; // 解析期间播放键先保持"播放"，解析完再切成"播放中"或"待播"
  armResolveWatch(song);    // 解析看门狗：超时强制收尾，避免永久"解析中"
  wantPlay = userWantsPlay;   // 用户主动切歌 -> 要出声；自动下一首 -> 只准备，不出声
  if (userWantsPlay) wantOn = true;   // 用户要出声 = 用户意图"在放"，之后的任何故障都自动恢复
  audioFailSongId = song.id;
  current = song;
  const cmBadge = $('#cmCount');
  if (cmBadge) { cmBadge.textContent = ''; cmBadge.title = ''; }   // 切歌先清掉上一首的评论数，等新歌查完再填
  updatePlayerUI();
  if (!song.pic) ensureIndexCover(song.id);   // 索引歌缺封面：补取后回填到 current 并刷新播放页/播放条封面
  addHistory(song);
  beginTrack(song);
  // 应用这首歌的响度增益（没测过就先按 1 播，后台采样后自动修正）
  applyLoudGain(song);
  toast('正在解析音源：' + String(song.title || '').slice(0, 20));
  // 统一按「原始来源」判定：网易云的歌优先用网易云解析，QQ 的优先用 QQ，
  // 只有原平台解析失败才在下面走B 站换源
  const src = songSource(song);
  const isNC = src === 'netease';
  const isQQ = src === 'qq';
  let res, cid = song.cid || 0;
  const q = library.settings.quality || 80;
  if (src === 'catalog') {
    /* 曲库只提供元数据；播放统一按「歌名 + 歌手」去B 站找同款音源（用户本意就是走B 站）。
     * playViaBiliFallback 会记住换源结果，同一首之后直接复用。 */
    probeMv(song);
    renderDrawer(); renderCurrentViews();
    const ok = await playViaBiliFallback(song);
    resolvingPlay = false; clearResolveWatch();
    if (!ok) {
      // 彻底没有音源：当前歌停在没声音，audio.src 已清空，绝不回退去放上一首
      pendingPlay = null;
      updatePlayerUI();
      const failId = song.id;
      notePlayProblem('这首歌没找到可用音源：' + String(song.title || '').slice(0, 20));
      // 用户没要求暂停：自动重搜（每次重新走换源匹配）；同一首连续失败到上限就换下一首
      if (wantOn && current && current.id === failId) {
        bumpRecovery(); recoveryFailSongId = failId;
        if (recoveryCount > 3) { recoveryCount = 0; setTimeout(() => { if (wantOn && !mvActive()) { noteRecover('这首一直找不到可用音源，换下一首'); next(false); } }, 1500); }
      }
    }
    return;
  }
  if (isQQ) {
    const mid = song.mid || String(song.id).replace(/^qq-/, '');
    res = await api('/api/qq/stream?id=' + encodeURIComponent(mid));
  } else if (isNC) {
    const level = ['exhigh', 'lossless', 'higher'].includes(q) ? q : 'exhigh';
    res = await api('/api/nc/stream?id=' + encodeURIComponent(song.id) + '&level=' + level);
  } else {
    const info = await api('/api/video?bvid=' + encodeURIComponent(song.id));
    cid = song.cid || (info && info.cid);
    if (!cid) {
      resolvingPlay = false;
      toast('无法获取视频信息：' + ((info && info.message) || '未知错误'));
      loadLyrics(song.id, 0, song.title, song.author, isNC, song.durationMs, isQQ);
      renderDrawer(); renderCurrentViews();
      // 用户没要求暂停：过几秒自动再解析一次（取不到 cid 多半是接口抖动/视频限制）
      if (wantOn && current && current.id === song.id) {
        if (recoveryCount >= 3) { recoveryCount = 0; setTimeout(() => { if (wantOn && !mvActive()) next(false); }, 1500); }
        else setTimeout(() => { if (wantOn && current && current.id === song.id) ensurePlaying('resolve-fail'); }, 2000);
      }
      return;
    }
    res = await api('/api/playurl?bvid=' + encodeURIComponent(song.id) + '&cid=' + cid + '&qn=' + (Number(q) || 80));
  }
  if (!res || res.code !== 0) {
    // ⭐ 音源放不出来（没版权/没会员/已下架）→ 自动去B 站找同名歌曲替代
    resolvingPlay = false;
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
    // 原平台放不出来（没登录/没版权/没会员）→ 先提示原因，再自动去 B 站找替代
    toast((res && res.message) || '音源解析失败，正在从 B 站找替代源…');
    loadLyrics(song.id, cid, song.title, song.author, isNC, song.durationMs, isQQ);
    refreshCommentCount(song);
    probeMv(song);
    renderDrawer(); renderCurrentViews();
    const ok = await playViaBiliFallback(song);
    // 换源成功时，playViaBiliFallback 自己会 toast「已切换 B 站音源…」并起播；
    // 这里不要再盖一句"需要登录"让人以为失败——只有确实没换到才提示。
    if (!ok) {
      pendingPlay = null;
      updatePlayerUI();
      const failId = song.id;
      notePlayProblem('这首歌没找到可用音源：' + String(song.title || '').slice(0, 20));
      // 用户没要求暂停：自动重搜 / 换源重试；同一首连续失败到上限就换下一首
      if (wantOn && current && current.id === failId) {
        bumpRecovery(); recoveryFailSongId = failId;
        if (recoveryCount > 3) { recoveryCount = 0; setTimeout(() => { if (wantOn && !mvActive()) { noteRecover('这首一直找不到可用音源，换下一首'); next(false); } }, 1500); }
      }
    }
    return;
  }
  audio.src = res.src;
  audio.currentTime = 0;
  $('#qualityTag').textContent = fmtQuality(res.quality);
  resolvingPlay = false;
  // 用户在解析期间按过「暂停」（wantPlay=false，togglePlay 的解析中分支会置 false）→ 只准备好不一出声
  if (wantPlay) { startPlay(song); } else { armPendingPlay(song, true); }
  updatePlayerUI();
  loadLyrics(song.id, cid, song.title, song.author, isNC, song.durationMs, isQQ);
  refreshCommentCount(song);
  const mvPromise = probeMv(song);
  renderDrawer(); renderCurrentViews();
  // MV 页切歌的收尾：等 MV 探测结果，有就跳新歌的 MV，没有就停在听歌页
  if (followMv) followMvAfterSwitch(song, mvPromise);
}

/* MV 页点「下一首/上一首」后，自动跟随新歌的 MV。
 * 与 playSong 分开放，是因为探测要联网，不能让切歌卡在等结果上。 */
async function followMvAfterSwitch(song, mvPromise) {
  let on = null;
  try { on = await mvPromise; } catch (e) { on = false; }
  // 探测期间用户又切歌了，就不接管（current 已经不是这首歌）
  if (current !== song) return;
  if (on) {
    // 有 MV：跳进新歌的 MV（openMv 内部会 go('mv')，重复调用也安全）
    if (view !== 'mv') openMv(song);
    return;
  }
  // 没 MV：确保停在听歌页，绝不把上一首的 MV 画面留在那儿
  if (view === 'mv') go('discover', false);
  returnToAudioIfNeeded();
  toast('这首歌没有 MV，已回到听歌页');
}
function updatePlayerUI() {
  const s = current;
  if (!s) { const b = $('#cmCount'); if (b) b.textContent = ''; }
  $('#pTitle').textContent = s ? s.title : '还没有播放的歌曲';
  $('#pArtist').innerHTML = s ? artistLinks(s.author) : '从 B 站发现好音乐';
  $('#pCover').style.backgroundImage = s && s.pic ? 'url("' + pic(s.pic) + '")' : '';
  $('#lyricTitle').textContent = s ? s.title : '—';
  $('#lyricArtist').innerHTML = s ? artistLinks(s.author) : '—';
  // 待播态：播放键显示为可点的"播放"，并给个提示（别让用户以为是暂停/卡住）
  try {
    const bp = $('#btnPlay');
    if (bp) {
      const isPending = !!(pendingPlay && s && pendingPlay.id === s.id);
      if (isPending) { setIco('#btnPlay', 'play', 'fill'); bp.title = '点这里开始播放'; }
      else if (wantOn) { setIco('#btnPlay', 'pause', 'fill'); bp.title = resolvingPlay ? '正在解析音源…' : ''; }
      else bp.title = '';
    }
  } catch (e) {}
  $('#lyricBg').style.backgroundImage = s && s.pic ? 'url("' + pic(s.pic) + '")' : '';
  $('#lyricCover').style.backgroundImage = s && s.pic ? 'url("' + pic(s.pic) + '")' : '';
  const lm = $('#lyricMeta');
  if (lm) {
    // 音源显示：优先标出「实际在播的来源」；换过源的额外注明原来属于哪个平台
    let srcName = '—';
    if (s) {
      const origin = songSource(s);
      if (s._altBvid) {
        srcName = sourceLabel(origin) + ' → B 站（换源）';
      } else {
        srcName = sourceLabel(origin);
      }
    }
    lm.innerHTML = s ? [
      ['音源', srcName],
      s.album ? ['专辑', s.album] : null,
      ['时长', s.duration || (s.durationSec ? secStr(s.durationSec) : '—')]
    ].filter(Boolean).map(x => '<span class="lm"><i>' + esc(x[0]) + '</i>' + esc(x[1]) + '</span>').join('') : '';
  }
  updateLikeUI();
  markPlayingRows();
}
/* 列表里的正在播放态：切歌/清空后同步所有已渲染行（发现页榜单、搜索结果等静态列表不会重绘） */
function markPlayingRows() {
  const id = current && current.id;
  $$('.song-row[data-id]').forEach(r => {
    const on = !!id && r.dataset.id === id;
    if (r.classList.contains('playing') === on) return;
    r.classList.toggle('playing', on);
    const idx = r.querySelector('.idx');
    if (!idx) return;
    if (on) { idx.dataset.old = idx.innerHTML; idx.innerHTML = ico('music'); }
    else if (idx.dataset.old != null) { idx.innerHTML = idx.dataset.old; delete idx.dataset.old; }
  });
}
/* ---------- 当前"活动媒体" ----------
 * 正常听歌时活动媒体是 <audio>；打开 MV 页后活动媒体换成 <video>。
 * 播放条（进度、时间、播放/暂停、上一首下一首）统一通过下面这几个函数取值，
 * 这样 MV 播放时底部进度条也会跟着动，而不是一直卡住不动。
 */
/* MV 是否"接管"播放条。
 * 两种情形都算接管：① 正在 MV 页；② 离开了 MV 页但视频还在放（比如去翻评论）。
 * 第二种必须也算，否则用户在评论页点底下的暂停键会去操作音频，MV 停不下来。 */
function mvActive() {
  if (!mvState || !mvState.available || !mvState.src) return false;
  if (view === 'mv') return true;
  const v = $('#mvVideo');
  return !!(v && !v.paused && !v.ended);
}
function activeMedia() { return mvActive() ? $('#mvVideo') : audio; }
/* 播放态/待播态切换后重刷播放键图标与提示（待播时显示"播放"并提示点这里）。
 * 注意：用户意图 wantOn=true 时（在放/正在想办法放），播放键显示成"暂停"= 点它才是要求停；
 * 不显示成"播放"会让用户以为没在放、又点一次，结果被当成暂停。 */
function refreshPlayBtn() {
  const bp = $('#btnPlay'); if (!bp) return;
  if (mvActive() || mvBusy()) return;
  if (wantOn && !pendingPlay) {
    // 刚点完暂停的 250ms 内不要被自动恢复把图标抢回"暂停"，让用户看到的是"已暂停"
    if (Date.now() - audioPauseAt < 250 && !activePlaying()) setIco('#btnPlay', 'play', 'fill');
    else setIco('#btnPlay', 'pause', 'fill');
    bp.title = resolvingPlay ? '正在解析音源…' : '';
    return;
  }
  if (activePlaying()) { setIco('#btnPlay', 'pause', 'fill'); bp.title = ''; return; }
  setIco('#btnPlay', 'play', 'fill');
  bp.title = (pendingPlay && current && pendingPlay.id === current.id) ? '点这里开始播放' : (resolvingPlay ? '正在解析音源…' : '');
}
function activePlaying() {
  if (resolvingPlay) return false;   // 正在解析音源：还没有声音，播放键不该显示成暂停
  const m = activeMedia();
  return !!(m && !m.paused && !m.ended);
}
function syncTransport() {
  const m = activeMedia();
  // 用户意图=在放时播放键显示"暂停"（点它才是要求停）；只有用户暂停/待播才显示"播放"
  setIco('#btnPlay', (wantOn && !mvActive() && !pendingPlay) || activePlaying() ? 'pause' : 'play', 'fill');
  // 进度条与时间
  const d = (m && isFinite(m.duration) && m.duration > 0) ? m.duration : 0;
  $('#seek').value = d ? Math.round((m.currentTime || 0) / d * 1000) : 0;
  $('#curTime').textContent = secStr((m && m.currentTime) || 0);
  $('#durTime').textContent = secStr(d);
  // 播放条加个视觉标记，明确现在拖的是 MV 进度
  const bar = $('.player');
  if (bar) bar.classList.toggle('is-mv', mvActive());
}
/* MV 播放时点播放条：别去操作已暂停的 audio，要在「继续放 MV / 重新放音频」之间选 */
/* 统一的「空闲预设」判断：播放条上是预设歌（或待播歌），但 audio 里什么都没有。
 * 此时按播放/快捷键必须先把歌解析出来，不能走「没有 audio.src 就提示先去选歌」那条路。 */
function idlePreset() {
  if (audio.src) return null;
  if (presetSong) return { song: presetSong, pool: presetPool.slice() };
  if (current && current.id) return { song: current, pool: queue.length ? queue.slice() : [current] };
  return null;
}


function togglePlay() {
  if (mvActive()) {
    const v = $('#mvVideo');
    if (v.paused) {
      // 音轨被音频接管过就先把音频停下，避免双声
      if (!audio.paused) audio.pause();
      wantPlay = true; wantOn = true;
      v.play().catch(() => toast('点击画面开始播放'));
    } else {
      wantPlay = false;          // 用户主动暂停：之后从 MV 返回也不要自动放音频
      userPause();               // 用户亲手暂停：唯一允许停止自动恢复的地方
      v.pause();
    }
    return;
  }
  /* ===== 用户意图优先 =====
   * 播放键/快捷键按下去时，先看此刻是否"该安静"：
   *   正在放着（或被系统挡着但用户意图是放）→ 这一次点击就是"用户要求暂停"，立刻安静；
   *   其余一切（解析中、待播、失败了、卡住、还没点过歌）→ 都是"用户要求出声"，
   *   按下去就置 wantOn=true 并想办法放起来，绝不允许"点了没反应"或误取消。 */
  const playingNow = !audio.paused && !audio.ended && !resolvingPlay;
  const pendingWaiting = !!(pendingPlay && audio.src && wantPlay === false);
  if (playingNow && !pendingWaiting) {
    wantPlay = false; userPause(); clearStallWatch(); audio.pause();
    return;
  }
  wantOn = true;          // 用户这一按 = 明确要出声，恢复引擎从此获准工作
  wantPlay = true;
  // 没有 audio.src 时按播放键：
  //   优先"当前歌 + 现在这个队列"（例如上一首解析失败、按播放键重试），
  //   再退到启动预设（首次打开还没点过歌）。
  if (!audio.src) {
    if (current && current.id) {
      const pool = queue.length ? queue.slice() : [current];
      let i = pool.findIndex(x => x && x.id === current.id);
      if (i < 0) { pool.unshift(current); i = 0; }
      presetSong = null;
      withGesture(() => playSong(current, pool, i));
      return;
    }
    const ip = idlePreset();
    if (ip) {
      const p = ip.song, pool = ip.pool, i = Math.max(0, pool.findIndex(x => x.id === p.id));
      presetSong = null;
      withGesture(() => playSong(p, pool.length ? pool : [p], i < 0 ? 0 : i));
      return;
    }
  }
  // 正在解析中：用户明确要出声 → 记下意图，解析完自动起播
  if (resolvingPlay) {
    toast('正在解析音源，马上开始播放…');
    return;
  }
  // 「待播」那首：用已解析好的地址直接起播，秒出声
  if (pendingWaiting) {
    const pid = pendingPlay.id;
    if (!current || current.id === pid) {
      pendingPlay = null;
      armGestureNow();   // 这次点击是真实用户手势，重新武装后起播（此前手势窗口已过期也没关系）
      const p0 = startPlay(current || { id: pid });
      const bp = $('#btnPlay'); if (bp && bp.title === '点这里开始播放') bp.title = '';
      if (p0 && p0.then) {
        p0.then(ok => {
          if (ok === false) {
            const s1 = current || { id: pid };
            withGesture(() => playSong(s1, queue.length ? queue.slice() : [s1], qIndex >= 0 ? qIndex : 0));
          } else {
            refreshPlayBtn();
          }
        });
      }
      return;
    }
    pendingPlay = null;
  }
  const ip2 = idlePreset();
  if (ip2) { const p2 = ip2.song, pool2 = ip2.pool, i2 = Math.max(0, pool2.findIndex(x => x.id === p2.id)); presetSong = null; withGesture(() => playSong(p2, pool2.length ? pool2 : [p2], i2 < 0 ? 0 : i2)); return; }
  if (audio.paused) {
    audio.play().then(() => armStallWatch()).catch(err => {
      // 直接 play 被拒（浏览器策略/源过期）：不要悄悄失败，转成"重新解析当前歌"的动作
      if (err && err.name === 'AbortError') return;
      const sNow = current;
      if (sNow && sNow.id) withGesture(() => playSong(sNow, queue.length ? queue.slice() : [sNow], qIndex >= 0 ? qIndex : 0));
    });
  }
}
let radioBusy = false;
/* 「随便听听」的音源策略，可在设置里改：
 *   mix 多源混合 / bili 仅B 站 / qq 仅QQ / nc 仅网易云
 * 混合模式下每次随机挑一个源，保证听感不会永远卡在同一个平台。 */
const RADIO_SOURCES = {
  nc: { name: '网易云', url: () => '/api/nc/recommend', pick: r => (r && r.songs) || [] },
  qq: { name: 'QQ 音乐', url: () => '/api/qq/toplist?id=26&n=30', pick: r => (r && r.list) || [] },
};
/* 取推荐的音源集合：固定只用 QQ 音乐 + 网易云，不进 B 站。
 * （原「推荐音源」勾选设置已删除；B 站只做换源兜底，不再作为推荐来源。） */
const RADIO_SRC_FIXED = ['qq', 'nc'];
function radioSourceKeys() {
  return RADIO_SRC_FIXED.slice();
}
/* 本次实际用哪个源：从勾选的源里随机挑一个，多选时听感不会卡在同一个平台 */
function radioSourceList() {
  const keys = radioSourceKeys();
  return [keys[Math.floor(Math.random() * keys.length)]];
}
/* 取一批推荐歌曲。返回 { list, from }，list 为空表示这个源没取到。 */
async function fetchRadioBatch() {
  const keys = radioSourceList();
  for (const k of keys) {
    const def = RADIO_SOURCES[k];
    if (!def) continue;
    try {
      const r = await api(def.url());
      const list = (def.pick(r) || []).filter(s => s && s.id);
      if (list.length) return { list: list, from: def.name };
    } catch (e) { /* 换下一个源 */ }
  }
  return { list: [], from: '' };
}
/* 队列播完后自动续播：向「随便听听」要一批音乐追加到队列末尾，避免永远只播一首 */
async function extendQueueByRadio() {
  if (radioBusy) return false;
  radioBusy = true;
  try {
    const batch = await fetchRadioBatch();
    const list = batch.list;
    if (!list.length) return false;
    const have = new Set(queue.map(s => s && s.id));
    const add = list.filter(s => s && s.id && !have.has(s.id));
    if (!add.length) return false;
    const at = queue.length;
    queue = queue.concat(add);
    renderDrawer();
    toast('自动续播：从「随便听听」补了 ' + add.length + ' 首（' + batch.from + '）');
    armedGesture = false;
    playSong(queue[at], queue, at);
    return true;
  } catch (e) {
    return false;
  } finally {
    radioBusy = false;
  }
}
/* 队列是空的但有"启动预选"歌曲时，把预选池装进队列，
 * 这样点下一首/上一首才有歌可切（之前队列空 → next() 直接 return，按钮像坏了）。 */
function ensureQueueFromPreset() {
  if (queue.length) return true;
  if (!presetSong && !presetPool.length) return false;
  const pool = presetPool.length ? presetPool.slice() : [presetSong];
  const cur = presetSong || pool[0];
  let i = pool.findIndex(x => cur && x.id === cur.id);
  if (i < 0) i = 0;
  queue = pool;
  qIndex = i;
  if (!current) current = pool[i];
  presetSong = null;
  return true;
}

async function next(manual = true) {
  // 用户点的下一首 -> 切歌后要出声；播完自动下一首 -> 只准备、不出声
  userWantsPlay = manual;
  // 用户点的下一首/上一首 = 明确要出声，自动播完切下一首不算（交给 wantOn 维持原状）
  if (manual) wantOn = true;
  if (!queue.length) { if (!ensureQueueFromPreset()) return; }
  else if (!current && presetSong) ensureQueueFromPreset();
  // 正在看 MV 时切歌：必须把视频停掉，否则旧 MV 会一直在后台播。
  // 停在 MV 页的「跳到新歌的 MV」由 playSong 里的 followMvAfterSwitch 兜住。
  const wasMv = view === 'mv';
  mvFollow = false;
  stopVideo(true);
  // 单曲循环（mode=1）只对「自动下一首」生效；
  // 用户主动点「下一首」时，不管是不是单曲循环都必须换歌。
  if (mode === 1 && !manual && !wasMv) { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  if (mode === 1 && manual && wasMv) { /* 单曲循环+MV页手动切歌：照常切到下一首 */ }
  if (wasMv) mvFollow = true;              // 在 MV 页切歌：新歌有 MV 就跟过去
  let i = qIndex + 1;
  if (mode === 2) {
    // 随机跳转前先把"当前这首"记进历史栈，这样「上一首」能回到它
    if (current && current.id) pushShuffleHistory(current, qIndex);
    i = Math.floor(Math.random() * queue.length);
    // 随机模式下列表第 2 项(队列短时)：绝不能随机到当前这首，否则「点了下一首却没反应」
    if (queue.length > 1) {
      let guard = 0;
      while (i === qIndex && guard++ < 20) i = Math.floor(Math.random() * queue.length);
    }
  }
  if (i >= queue.length) {
    // 队列放完了：优先自动续播推荐，拿不到再退回列表循环
    if (await extendQueueByRadio()) return;
    i = 0;
  }
  // 上面这一等可能过去好几秒，用户早离开了 MV 页，那就别再把人拽回去
  if (mvFollow && view !== 'mv') mvFollow = false;
  playSong(queue[i], queue, i);
}

/* 单曲循环且在 MV 页点「下一首」：重新播当前这首的 MV，不换歌 */
function replayMvHere() {
  const s = current;
  if (!s || !s.id) return;
  const p = mvParams(s);
  if (!p) { go('discover', false); return; }
  try { audio.currentTime = 0; } catch (e) {}
  audio.pause();
  openMv(s);
}
function isNCsong(s) { return !!(s && (s.source === 'netease' || String(s.id).startsWith('nc-'))); }
function isQQSong(s) { return !!(s && (s.source === 'qq' || String(s.id).startsWith('qq-'))); }
/* 码率标签压缩成单行短标签：'176 kbps' → '176K'，避免播放条被撑成两行 */
function fmtQuality(q) {
  const t = String(q || '').trim();
  if (!t) return '标准';
  const m = t.match(/(\d+(?:\.\d+)?)\s*kbps/i);
  if (m) return Math.round(Number(m[1])) + 'K';
  return t.length > 5 ? t.slice(0, 5) : t;
}
/* 从搜索里点歌：插播到当前队列的“正在播放”之后，放完自动回到原歌单；
   若当前没有队列，就以它起一个队列，末尾由 extendQueueByRadio 自动续播推荐 */
function playInsert(song) {
  if (!song || !song.id) return;
  if (!queue.length || qIndex < 0) {
    queue = [song]; qIndex = 0;
    playSong(song, queue, 0);
    return;
  }
  if (queue[qIndex] && queue[qIndex].id === song.id) {
    audio.play().catch(() => { });
    return;
  }
  const at = qIndex + 1;
  // 已经插过就不重复插，直接跳过去
  const exist = queue.findIndex((s, i) => i > qIndex && s && s.id === song.id);
  if (exist >= 0) { playSong(queue[exist], queue, exist); return; }
  queue.splice(at, 0, song);
  playSong(song, queue, at);
  renderDrawer();
  toast('已插播：播完继续原歌单');
}
function prev() {
  userWantsPlay = true;
  wantOn = true;   // 用户点上一首 = 明确要出声
  if (!queue.length) ensureQueueFromPreset();
  if (!queue.length) return;
  const wasMv = view === 'mv';
  mvFollow = wasMv;                        // 在 MV 页切上一首：同样跟着跳
  stopVideo(true);
  let i;
  if (mode === 2) {
    // 随机模式：上一首 = 刚才正在播放的那首（从历史栈弹回），不是队列里它前面那首
    i = popShuffleHistory();
    if (i < 0) {
      // 没有历史（刚进随机模式 / 被清过）：退回按顺序上一条，保证按钮总能切
      i = qIndex - 1; if (i < 0) i = queue.length - 1;
    }
  } else {
    i = qIndex - 1; if (i < 0) i = queue.length - 1;
  }
  playSong(queue[i], queue, i);
}
/* 播放模式：0 列表循环 / 1 单曲循环 / 2 随机播放。
 * 必须落盘到 library.settings.playMode —— 以前只存在 mode 这个内存变量里，
 * 重启后回到列表循环，用户每次都得重设一遍（用户反馈过这个问题）。 */
const MODE_NAMES = ['列表循环', '单曲循环', '随机播放'];

/* ---------- 随机播放历史栈 ----------
 * 随机模式下「下一首」是随机的，但「上一首」应该是**刚才正在播放的那首**。
 * 之前 prev() 只会 qIndex-1（队列里它前面那首），跟播过的完全对不上。
 * 这里记一条随机跳转的历史：随机 next 时把当前歌压栈，prev 时弹栈回去。
 * 用 { id, index } 记，队列被改动（插播/删除）后也能按 id 找回来；
 * 记录上限 100 条，防止无限增长。 */
let shuffleHistory = [];   // 栈顶是"上一首"，栈底更早
const SHUFFLE_HISTORY_MAX = 100;

function pushShuffleHistory(song, idx) {
  if (!song || !song.id) return;
  shuffleHistory.push({ id: song.id, index: typeof idx === 'number' ? idx : -1 });
  if (shuffleHistory.length > SHUFFLE_HISTORY_MAX) shuffleHistory.shift();
}
function popShuffleHistory() {
  // 找到栈里最后一个还在队列里的歌（队列被换过的话，旧的记录作废）
  while (shuffleHistory.length) {
    const e = shuffleHistory.pop();
    if (!e) continue;
    let idx = -1;
    if (e.index >= 0 && queue[e.index] && queue[e.index].id === e.id) idx = e.index;
    if (idx < 0) idx = queue.findIndex(x => x && x.id === e.id);
    if (idx >= 0) return idx;
  }
  return -1;
}
function clearShuffleHistory() { shuffleHistory = []; }
function applyMode(next, persist) {
  mode = ((Number(next) || 0) % 3 + 3) % 3;
  setIco('#btnMode', ['repeat', 'repeat1', 'shuffle'][mode]);
  const b = $('#btnMode');
  if (b) b.title = MODE_NAMES[mode];
  if (persist) { library.settings.playMode = mode; saveLibrary(); }
}
function cycleMode() {
  applyMode(mode + 1, true);
  toast('播放模式：' + MODE_NAMES[mode]);
}
audio.addEventListener('timeupdate', () => {
  // MV 播放中进度条归视频管，这里直接让位，避免两个时间源互相覆盖
  if (mvActive()) return;
  tickTrack(audio.currentTime);
  const d = audio.duration || 0;
  $('#seek').value = d ? Math.round(audio.currentTime / d * 1000) : 0;
  $('#curTime').textContent = secStr(audio.currentTime);
  $('#durTime').textContent = secStr(d);
  updateLyricHighlight();
  pushMediaState(false);   // SMTC 进度（内部限流 500ms）
});
/* mvState.opening：从点开 MV 到解析出地址这段"空窗期"。
 * 这期间 audio.pause() 会触发 pause 事件，若只看 mvActive() 会把图标错设成"播放"，
 * 所以要把它也算进"MV 占用中"。 */
function mvBusy() { return !!(mvState && mvState.opening); }
audio.addEventListener('play', () => {
  pendingPlay = null;
  resolvingPlay = false;
  wasPlaying = true;
  const bp0 = $('#btnPlay'); if (bp0) bp0.title = '';
  if (!mvActive() && !mvBusy()) setIco('#btnPlay', 'pause', 'fill');
  pushMediaState(true);
  armStallWatch();          // 每次起播/续播都挂卡顿看门狗
  // 开始播放后采样响度（延迟一点，等开头静音过去）
  if (current && library.settings.loudnessNormalize !== false) {
    setTimeout(() => { analyzeLoudness(current).catch(() => {}); }, 1200);
  }
});
audio.addEventListener('playing', () => {
  wasPlaying = true;
  clearTimeout(stallTimer);
  armStallWatch();
});
audio.addEventListener('waiting', () => { armStallWatch(); });   // 缓冲中：不额外处理，交给看门狗
audio.addEventListener('stalled', () => { armStallWatch(); });
let audioPauseAt = 0;
audio.addEventListener('pause', () => {
  const wasOn = wasPlaying; wasPlaying = false;
  audioPauseAt = Date.now();
  clearStallWatch();
  if (!mvActive() && !mvBusy()) {
    // 用户亲手点的暂停：播放键显示"播放"；其余情况按用户意图刷新（wantOn 时仍显示"暂停"）
    if (!wantOn) setIco('#btnPlay', 'play', 'fill');
    const bp = $('#btnPlay');
    if (bp) bp.title = (pendingPlay && current && current.id === pendingPlay.id) ? '点这里开始播放' : '';
    if (wantOn && !pendingPlay) setIco('#btnPlay', 'pause', 'fill');
  }
  pushMediaState(true);
  /* 用户意图总闸：用户没下过暂停指令却从"在放"掉到 paused，就是故障（被系统拦/源断/切走资源），
   * 立刻走统一恢复，绝不停在那儿。短暂延时是为了让紧随其后的 play() 或换歌先落位。 */
  if (wantOn && wasOn && !mvActive() && !mvBusy() && !resolvingPlay) {
    setTimeout(() => { if (wantOn && !mvActive() && !resolvingPlay) ensurePlaying('kick'); }, 350);
  }
});
audio.addEventListener('ended', () => { wasPlaying = false; clearStallWatch(); settleTrack(true); next(false); });
/* MV 的视频事件：进度同步到底部播放条，播完按音频同一套逻辑切下一首 */
(function bindMvVideo() {
  const v = $('#mvVideo');
  if (!v) return;
  v.addEventListener('timeupdate', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('durationchange', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('play', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('pause', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('ended', () => { if (mvActive()) next(false); });
  // 视频开始播放时兜底停掉音频，杜绝“MV 和歌曲同时出声”
  v.addEventListener('playing', () => { if (mvActive() && !audio.paused) audio.pause(); });
})();
audio.addEventListener('error', () => {
  if (!audio.src) return;
  wasPlaying = false;
  clearStallWatch();
  // 音源过期/拿不到：回到"没在播"，按钮给播放图标，并允许用户再点一次重试
  resolvingPlay = false;
  pendingPlay = current ? { id: current.id } : pendingPlay;
  refreshPlayBtn();
  pushMediaState(true);
  toast('音源播放失败，可能已过期，点播放键重试');
  // 用户没要求暂停：过期/拿不到只是故障 → 自动重新解析当前歌（重走换源），不指望用户自己点
  if (wantOn && current && current.id) {
    setTimeout(() => {
      if (!wantOn || mvActive() || resolvingPlay) return;
      if (current && current.id && recoveryFailSongId !== current.id) ensurePlaying('source-error');
    }, 600);
  }
});

/* ---------- 逐字歌词 ---------- */
let lyricType = '';
let lyricReq = 0;

/* ---------- 桌面歌词 ----------
 * 悬浮窗由 WinUI 外壳（LyricWindow）负责显示，网页只做两件事：
 *   ① 设置页开关 → 通知外壳建/关窗口
 *   ② 歌词换行 → 把「当前句 + 下一句」推给外壳
 * 用 hasWebView() 判断在真应用里还是普通浏览器（浏览器里没有桌面歌词）。
 */
let desktopLyricOn = false;
let dlLastIdx = -1;          // 上次推送的行号
let dlLastProgress = -1;     // 上次推送的进度（用于过滤微小变化，避免每帧都发）

/* 桌面歌词的样式参数，存进 library.settings.desktopLyric，可在设置里调 */
const DL_COLOR_DEFAULT = { text: '#FFFFFF', lit: '#FFC13C' };
function dlStyle() {
  const d = library.settings.desktopLyric || {};
  // 颜色支持两种写法：#RRGGBB；老数据可能没有，给默认白字/橙高亮
  const text = /^#[0-9a-fA-F]{6}$/.test(d.textColor || '') ? d.textColor : DL_COLOR_DEFAULT.text;
  const lit = /^#[0-9a-fA-F]{6}$/.test(d.litColor || '') ? d.litColor : DL_COLOR_DEFAULT.lit;
  return {
    fontSize: Number(d.fontSize) || 30,
    opacity: d.opacity == null ? 1 : Number(d.opacity),
    twoLines: d.twoLines !== false,        // 默认双行
    locked: !!d.locked,
    textColor: text,
    litColor: lit,
    enabled: !!d.enabled,     // 桌面歌词开关状态，重启后据此恢复
  };
}
function hexToRgbInt(hex) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || ''));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function pushDlStyle() {
  const s = dlStyle();
  postToShell({
    type: 'lyricStyle', fontSize: s.fontSize, opacity: s.opacity,
    twoLines: s.twoLines, locked: s.locked,
    textColor: s.textColor, litColor: s.litColor,
  });
}

function hasWebView() {
  return !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage);
}
function postToShell(msg) {
  try { if (hasWebView()) window.chrome.webview.postMessage(msg); } catch (e) {}
}
function setDesktopLyric(on) {
  desktopLyricOn = !!on;
  // 记住开关状态：不写进设置的话，下次启动永远是关闭（用户明确反馈过这个问题）
  library.settings.desktopLyric = Object.assign(dlStyle(), { enabled: desktopLyricOn });
  saveLibrary();
  postToShell({ type: 'lyricToggle', on: desktopLyricOn });
  syncDlButton();            // 按钮状态统一走这里，右键关闭时也能同步
  dlLastIdx = -1;
  dlLastProgress = -1;
  if (desktopLyricOn) {
    setTimeout(pushDlStyle, 150);   // 窗口刚建好，稍等再推样式
    setTimeout(() => { pushDesktopLyric(true); startDlTicker(); }, 200);
  } else {
    stopDlTicker();
  }
  toast(desktopLyricOn ? '桌面歌词已开启，可拖动调整位置' : '桌面歌词已关闭');
}

/* 「词」按钮与设置页按钮的状态同步（开启=橙色高亮） */
function syncDlButton() {
  const barBtn = $('#btnDesktopLyric');
  if (barBtn) barBtn.classList.toggle('active', desktopLyricOn);
  const setBtn = $('#settingDesktopLyric');
  if (setBtn) setBtn.textContent = desktopLyricOn ? '关闭' : '开启';
}
/* 歌词窗口被外部关掉（右键退出/崩溃）时，把界面状态复位 */
function onDlClosed() {
  if (!desktopLyricOn) return;
  desktopLyricOn = false;
  library.settings.desktopLyric = Object.assign(dlStyle(), { enabled: false });
  saveLibrary();
  stopDlTicker();
  syncDlButton();
  toast('桌面歌词已关闭');
}
// 供外壳通过 ExecuteScriptAsync 调用（右键关掉歌词窗口时复位按钮）
window.__onDlClosed = onDlClosed;

// 页面隐藏 / 关闭时把当前这首结算掉，否则最后听的歌不会被记住
window.addEventListener('pagehide', () => { try { settleTrack(false); } catch (e) { } clearStallWatch(); });

// 托盘菜单 → 打开偏好设置
window.__trayOpenSettings = function () {
  try { go('settings', false); } catch (e) {}
};

/* ---------- 系统媒体键（SMTC）：外壳 ↔ 网页 ----------
 * 外壳收到键盘媒体键/耳机线控后调用 window.__mediaKey(action)，转发到现有播放控制。 */
window.__mediaKey = function (action) {
  // 媒体键/线控/托盘不算页面内用户手势：被拦时统一走"待播提示"，不误报
  armedGesture = false;
  try {
    if (action === 'toggle') {
      /* 全局快捷键 / 托盘 / 系统媒体键「播放 / 暂停」：意图优先。
       *   正在响，或用户意图=在放（解析中/被挡着准备重放）→ 这一下就是"用户要求暂停"；
       *   其余情况（暂停中/待播/失败/还没放）→ 这一下是"用户要求出声"，立即放起来。 */
      const nowPlaying = !audio.paused && !audio.ended && !mvActive() && !resolvingPlay;
      const pendingWaiting = !!(pendingPlay && audio.src && wantPlay === false);
      if (mvActive()) { togglePlay(); return; }
      if (wantOn && !pendingWaiting && !nowPlaying && !audio.paused) { togglePlay(); return; }
      if (nowPlaying && !pendingWaiting) { wantPlay = false; userPause(); clearStallWatch(); audio.pause(); pushMediaState(true); return; }
      wantOn = true; wantPlay = true; togglePlay();
    } else if (action === 'play') {
      // 明确"播放"：系统/键盘发来的就是用户意图的"要出声"，不管当前状态都想办法放起来
      wantOn = true; wantPlay = true;
      if (mvActive()) { const v = $('#mvVideo'); if (v.paused) togglePlay(); return; }
      if (audio.paused || resolvingPlay || pendingPlay || !audio.src) togglePlay();
    } else if (action === 'pause') {
      // 明确"暂停"：用户命令，立刻安静（哪怕此时还没出声，也压住自动恢复）
      if (mvActive()) { togglePlay(); return; }
      userPause(); wantPlay = false; clearStallWatch();
      try { if (!audio.paused) audio.pause(); } catch (e) {}
      pushMediaState(true);
    } else if (action === 'next') next();
    else if (action === 'prev') prev();
  } catch (e) {}
};
/* 把当前播放状态/元数据推给外壳， brush 系统媒体中心。
 * 在 play/pause/timeupdate/切歌 等时机调用；限流到 500ms 一次避免刷屏。 */
let _smtcLast = 0;
function pushMediaState(force) {
  if (!hasWebView()) return;
  const now = Date.now();
  if (!force && now - _smtcLast < 500) return;
  _smtcLast = now;
  const s = current || {};
  postToShell({
    type: 'mediaState',
    // 用户意图=在放且没被 MV 接管 → 对系统媒体控件呈现"播放中"，
    // 这样系统/键盘播放暂停键才会把它显示成"可暂停"，用户一句轻按就能停
    playing: wantOn ? (!mvActive()) : (!(audio.paused) && !mvActive()),
    title: s.title || '',
    artist: s.author || '',
    cover: s.pic ? pic(s.pic) : '',
    position: isFinite(audio.currentTime) ? audio.currentTime : 0,
    duration: isFinite(audio.duration) ? audio.duration : 0
  });
}
/* 把当前歌词行 + 下一行 + 演唱进度推给悬浮窗。
 * force=true 时忽略缓存强制推。
 * 注意：换行时才推「文本」，但进度要按帧持续推（见 dlTick），否则 KTV 高亮不动。 */
function pushDesktopLyric(force) {
  if (!desktopLyricOn) return;
  // 没有歌词时不空着，给一句占位文案，免得歌词窗一片空白
  if (!lyricLines.length) {
    postToShell({ type: 'lyricLines', cur: '橙汁音乐 正在播放中', next: '', progress: 1 });
    return;
  }
  const t = audio.currentTime || 0;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= t + 0.15) idx = i; else break; }
  if (idx < 0) idx = 0;
  const line = lyricLines[idx] || {};
  // 演唱进度：这句从 line.t 唱到 line.end
  const start = Number(line.t) || 0;
  const end = Number(line.end) || 0;
  let progress = 1;
  if (end > start) progress = Math.max(0, Math.min(1, (t - start) / (end - start)));
  else progress = 1;

  const cur = line.text || '';
  const nxt = (lyricLines[idx + 1] && lyricLines[idx + 1].text) || '';

  // 同一句里进度变化也要推（每帧），否则 KTV 效果整句不动
  const changed = force || idx !== dlLastIdx || Math.abs(progress - dlLastProgress) > 0.004;
  if (!changed) return;
  dlLastIdx = idx;
  dlLastProgress = progress;
  postToShell({ type: 'lyricLines', cur: cur, next: nxt, progress: progress });
}

/* 进度定时器：每 80ms 推一次，保证逐字高亮平滑跟唱 */
let dlTickTimer = null;
function startDlTicker() {
  stopDlTicker();
  dlTickTimer = setInterval(() => { try { pushDesktopLyric(false); } catch (e) {} }, 80);
}
function stopDlTicker() {
  if (dlTickTimer) { clearInterval(dlTickTimer); dlTickTimer = null; }
}
/* 音源降级契约：歌词多级兜底。
 * 原音源（QQ/网易云/B 站）拿不到歌词时，统一用「歌名 + 歌手 + 时长」去网易云曲库匹配。
 * 时长是防止匹配到同名翻唱/串烧的最可靠依据，必须带上。 */
async function matchLyricFallback(title, author, durationMs) {
  if (!title) return null;
  const dur = Number(durationMs) || (isFinite(audio.duration) ? Math.round(audio.duration * 1000) : 0);
  try {
    return await api('/api/nc/lyric-match?title=' + encodeURIComponent(title)
      + '&author=' + encodeURIComponent(author || '') + '&duration=' + (dur || 0));
  } catch (e) { return null; }
}
async function loadLyrics(id, cid, title, author, isNCExplicit, durationMs, isQQExplicit) {
  const myReq = ++lyricReq;
  lyricLines = []; lyricActive = -1;
  lyricExclude = [];                // 换歌了，上一首试过的匹配名单要清掉
  dlLastIdx = -1;                   // 换歌了，桌面歌词的缓存行号要重置
  pushDesktopLyric(true);
  $('#lyricLines').scrollTop = 0;   // 换歌时别沿用上一首的滚动位置
  $('#lyricLines').innerHTML = '<div class="lyric-empty">正在读取歌词…</div>';
  const isQQ = isQQExplicit === true || String(id).startsWith('qq-');
  const isNC = isNCExplicit === true || String(id).startsWith('nc-');
  let r, via = '';
  if (isQQ) {
    r = await api('/api/qq/lyric?id=' + encodeURIComponent(String(id).replace(/^qq-/, '')));
    via = 'qq';
  } else if (isNC) {
    // 网易云接口要纯数字 id，传入的可能是 'nc-509781655' 形式，必须去掉前缀
    r = await api('/api/nc/lyric?id=' + encodeURIComponent(String(id).replace(/^nc-/, '')));
    via = 'netease';
  } else {
    /* B 站源不用视频 CC 字幕当歌词。
     * CC 字幕是视频内容本身（开箱、解说、剧情片段），跟这首歌没关系：
     * 实测播放「轨迹」时，字幕页面显示的是某段开锁视频的对白
     * （「兄弟们啊」「来开锁了」「你看我这款锁能不能开啊」），用户直接反馈了这个问题。
     * 所以B 站源也统一走「歌名 + 歌手 + 时长」到正版曲库匹配，匹配不到就明说没歌词。 */
    r = null; via = '';
  }
  // 统一降级：任何音源歌词为空都走匹配兜底（原来的B 站专属逻辑扩展到 QQ/网易云）
  if (!((r && r.lines) || []).length && title) {
    $('#lyricLines').innerHTML = '<div class="lyric-empty">正在匹配歌词…</div>';
    const m = await matchLyricFallback(title, author, durationMs);
    if (myReq !== lyricReq) return;
    if (m && (m.lines || []).length) { r = m; via = 'match'; }
  }
  if (myReq !== lyricReq) return;
  applyLyricResult(r, via);
}

/* 把一份歌词结果渲染到歌词页。换歌走 loadLyrics，用户点「重新匹配」走 rematchLyric，
 * 两边共用这一段，避免两处各写一套 note 文案和渲染逻辑。 */
function applyLyricResult(r, via) {
  lyricLines = (r && r.lines) || [];
  lyricType = (r && r.type) || via;
  const srcName = (r && r.source) === 'qq' ? 'QQ 音乐' : '网易云';
  const note = lyricType === 'yrc' || lyricType === 'ttml'
    ? '逐字歌词 · ' + lyricType.toUpperCase() + ' · 点击跳转'
    : (via === 'match' ? '歌词来自' + srcName + '匹配 · ' + ((r && r.matched) || '') + ' · 点击跳转'
    : (via === 'qq' ? 'QQ 音乐歌词 · 点击跳转' : (via === 'netease' ? '网易云歌词 · 点击跳转'
    : (via === 'cc' ? '视频字幕 · 点击跳转' : '没有匹配到歌词'))));
  $('#lyricNote').textContent = note;
  if (!lyricLines.length) {
    const why = (r && r.message) || '';
    $('#lyricLines').innerHTML = '<div class="lyric-empty">没有可用歌词<br>'
      + esc(why || '可以点右下角「重新匹配歌词」换一个候选') + '</div>';
    pushDesktopLyric(true);            // 没歌词也要让悬浮窗显示歌名，而不是上一首的残留
    return;
  }
  $('#lyricLines').innerHTML = lyricLines.map((l, i) => {
    const words = l.words && l.words.length
      ? l.words.map((w, wi) => '<span class="lyric-word" data-line="' + i + '" data-w="' + wi + '" data-t="' + (w.t || l.t) + '">' + esc(w.text) + '</span>').join('')
      : esc(l.text);
    const tag = l.words && l.words.length > 1 ? '<span class="lyric-tag">逐字</span>' : '';
    const trans = l.trans ? '<span class="lyric-trans">' + esc(l.trans) + '</span>' : '';
    return '<div class="lyric-line" data-i="' + i + '"><span class="lyric-text">' + words + '</span>' + tag + trans + '</div>';
  }).join('');
  lyricActive = -1;
  $('#lyricLines').scrollTop = 0;
  pushDesktopLyric(true);              // 歌词就绪，立刻把第一句推给桌面歌词
}

/* 歌词不对时的「重新匹配」：带着已试过的结果再去匹配一次，点一次换一个候选。
 * 试完了就把名单清空，下次从头再来。 */
async function rematchLyric() {
  const s = current;
  if (!s) { toast('还没有播放歌曲'); return; }
  const btn = $('#lyRematch');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '匹配中…'; }
  try {
    const dur = Number(s.durationMs) || (isFinite(audio.duration) ? Math.round(audio.duration * 1000) : 0);
    const r = await api('/api/nc/lyric-match?title=' + encodeURIComponent(s.title || '')
      + '&author=' + encodeURIComponent(s.author || '')
      + '&duration=' + (dur || 0)
      + '&exclude=' + encodeURIComponent(lyricExclude.join(',')));
    if (!r || !((r.lines) || []).length) {
      if (lyricExclude.length) {
        lyricExclude = [];                     // 换了一圈，下次从第一个重新开始
        toast((r && r.message) || '没有更多匹配结果，已重置');
      } else {
        toast((r && r.message) || '没有匹配到歌词');
      }
      return;
    }
    if (r.matchedId) lyricExclude.push(String(r.matchedId));
    lyTabsToLyric();                           // 有结果就切回歌词页，别停在「歌曲信息」
    applyLyricResult(r, 'match');
    toast('已换一个匹配结果：' + ((r.matched) || ''));
  } catch (e) {
    toast('重新匹配失败：' + (e.message || ''));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '重新匹配歌词'; }
  }
}
/* 歌词页有两个标签，重新匹配成功后要保证用户看得到结果 */
function lyTabsToLyric() {
  const tab = document.querySelector('.ly-tabs button[data-ly="lyric"]');
  if (tab && !tab.classList.contains('on')) tab.click();
}
function updateLyricHighlight() {
  if (!lyricLines.length) return;
  const t = audio.currentTime;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= t + 0.15) idx = i; else break; }
  if (idx < 0) return;
  const line = lyricLines[idx];
  // 逐字高亮
  // 注意：data-w 是「该行内部的词序号」，而页面上所有行的词都带这个类。
  // 之前用全局的 .lyric-word 去套当前行的 words[wi]，跨行索引错位，
  // 长句（如连续"哈"）就会缩成一团橙色方块。这里必须先按行号过滤。
  if (line.words && line.words.length > 1) {
    const words = line.words;
    $$('.lyric-word').forEach(w => {
      const inThisLine = Number(w.dataset.line) === idx;
      if (!inThisLine) {
        if (w.classList.contains('karaoke')) w.classList.remove('karaoke');
        return;
      }
      const wi = Number(w.dataset.w);
      const cur = words[wi];
      if (!cur) { w.classList.remove('karaoke'); return; }
      const wt = Number(cur.t) || 0;
      const nxt = words[wi + 1];
      const end = nxt ? Number(nxt.t) : (line.end || wt + 3);
      // 已唱过 = 比当前时间早；正在唱的那一个词也点亮，视觉上才不会断
      w.classList.toggle('karaoke', t >= wt);
    });
  }
  if (idx === lyricActive) return;
  lyricActive = idx;
  pushDesktopLyric(false);        // 换行了，同步给桌面歌词悬浮窗
  const nodes = $$('.lyric-line');
  nodes.forEach(n => n.classList.toggle('active', Number(n.dataset.i) === idx));
  if (nodes[idx]) {
    // 用 rect 差值定位：offsetTop 依赖 offsetParent，父级换了定位基准就会偏，
    // 表现就是「当前行卡在顶部、被工具行压住」。rect 只跟实际渲染位置有关，最稳。
    const box = $('#lyricLines');
    const el = nodes[idx];
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const delta = (er.top - br.top) - (box.clientHeight - er.height) / 2;
    box.scrollTop = Math.max(0, box.scrollTop + delta);
  }
}
function toggleLyric(show) {
  const el = $('#lyricPage');
  if (!el) return;
  const on = show == null ? !el.classList.contains('show') : show;
  el.classList.toggle('show', on);
}

/* 悄悄探一次「这首歌有没有 MV」，有就点亮播放条上的小橙点。
 * 不阻塞播放、失败就静默；按钮本身永远可点（点进去会显示具体原因）。 */
let mvProbeReq = 0;
async function probeMv(song) {
  const btn = $('#btnMv');
  if (!btn) return;
  const p = song && song.id ? mvParams(song) : null;
  // 探测期间先置灰，避免用户在「还不知道有没有」时点进去看一片空白
  btn.classList.remove('has-mv');
  btn.classList.add('mv-pending');
  btn.disabled = true;
  btn.title = '正在检查 MV…';
  if (!p) {
    btn.classList.remove('mv-pending');
    btn.classList.add('mv-none');
    btn.title = '这首歌没有 MV';
    return false;
  }
  const my = ++mvProbeReq;
  let r = null;
  try { r = await api('/api/mv?source=' + p.source + '&id=' + encodeURIComponent(p.id) + (p.cid ? '&cid=' + encodeURIComponent(p.cid) : '')); }
  catch (e) { r = null; }
  if (my !== mvProbeReq) return null;                   // 期间已经切歌，结论作废
  const on = !!(r && r.available);
  btn.classList.remove('mv-pending');
  // 没有 MV 就把按钮真正灰掉（disabled），点不动，也不用点进去看「暂无地址」
  btn.classList.toggle('has-mv', on);
  btn.classList.toggle('mv-none', !on);
  btn.disabled = !on;
  btn.title = on
    ? ('看 MV' + (r.title ? '：' + r.title : '') + ((r.qualities || []).length ? '（最高 ' + r.qualities[0].name + '）' : ''))
    : ('这首歌没有 MV' + (r && r.message ? '：' + r.message : ''));
  return on;
}

/* ---------- MV（二级页面）----------
 * 三个音源统一走 /api/mv：B 站直接播它的视频；QQ / 网易云播对应 MV。
 * 设计要点：
 *  ① 进页面就把音频暂停，避免 MV 和音频同时出声；
 *  ② 离开 MV 页"不停"视频：去翻评论、看歌单、搜索时 MV 继续播（用 leaveMvStage 只退全屏）；
 *     只有切歌、用户点暂停、或重新打开 MV 时才真正 stopVideo。
 *  ③ 拿不到 MV 时给出明确原因，并允许「看这首歌的视频」兜底（B 站源）。
 */
let mvReq = 0;
let mvState = { song: null, source: '', id: '', available: false, src: '', qualities: [], activeKey: '' };

function mvParams(s) {
  if (!s) return null;
  if (songSource(s) === 'catalog') return null;   // 曲库只管元数据，MV 不探测
  if (isQQSong(s)) return { source: 'qq', id: String(s.mid || s.id).replace(/^qq-/, '') };
  if (isNCsong(s)) return { source: 'nc', id: String(s.id).replace(/^nc-/, ''), mvid: s.mvid || s.mv || '' };
  return { source: 'bili', id: String(s.bvid || s.id).replace(/^bili-/, ''), cid: s.cid || '' };
}

function renderMvQualities() {
  const box = $('#mvQualities');
  const list = mvState.qualities || [];
  if (list.length < 2) { box.innerHTML = ''; return; }   // 只有一档就不占地方
  box.innerHTML = list.map(q =>
    '<button data-q="' + esc(q.key) + '" class="' + (q.key === mvState.activeKey ? 'on' : '') + '">' + esc(q.name) + '</button>'
  ).join('');
}

/* silent=true：只停视频、不恢复音频（切歌场景用，否则会短暂放出旧歌） */
function stopVideo(silent) {
  const v = $('#mvVideo');
  if (!v) return;
  // 记住视频播到哪了，回到听歌态时音频要接着这个时间放，保持音画进度一致
  const vTime = isFinite(v.currentTime) ? v.currentTime : 0;
  try { v.pause(); } catch (e) {}
  v.removeAttribute('src');
  try { v.load(); } catch (e) {}   // 清掉缓冲与连接
  if (mvState) {
    mvState.playing = false;
    // 保留播放进度：silent 模式不恢复音频，若不记下来，下次点 MV 就会从头播。
    // （以前这里无条件清 0，导致"暂停后关 MV 再点开就从第一秒开始"）
    mvState.seekTo = vTime > 0 ? vTime : 0;
  }
  if (silent) { syncTransport(); return; }
  // 视频停了就回到听歌态：把音频接着 MV 的进度放，播放条交还给 audio
  if (audio.src && audio.paused && (wantPlay || wantOn)) {
    if (vTime > 0 && isFinite(audio.duration) && audio.duration > 0) {
      try { audio.currentTime = Math.min(vTime, audio.duration - 0.5); } catch (e) {}
    }
    audio.play().then(() => armStallWatch()).catch(() => { if (wantOn) ensurePlaying('kick'); });
  }
  syncTransport();
}

/* 离开 MV 页但不停视频：用户去翻评论、看歌单时 MV 应该继续播。
 * 只做两件收尾：退出网页全屏（否则会盖住新页面）、记住 MV 仍在播。 */
function leaveMvStage() {
  const st = document.querySelector('.mv-stage');
  if (st && st.classList.contains('mv-fs')) {
    st.classList.remove('mv-fs');
    setIco('#mvFull', 'expand');
    $('#mvFull').title = '网页全屏';
  }
  if (mvState && mvState.src) mvState.playing = true;   // 标记：MV 还在后台播
}

/* MV 没拿到（无版权/解析失败）时，把音频原地接着放，不要让用户停在空白页还没声音 */
function returnToAudioIfNeeded() {
  if (audio.src && audio.paused && (wantPlay || wantOn)) audio.play().then(() => armStallWatch()).catch(() => { if (wantOn) ensurePlaying('kick'); });
  syncTransport();
}

/* 音频此刻是"用户在放"还是"被 MV 顶掉了"。
 * 用 wantPlay 记录用户意图：点暂停才置 false，自动切歌/打开 MV 不算暂停。 */

function openMv(song) {
  const s = song || current;
  if (!s || !s.id) { toast('先播放一首歌，再看它的 MV'); return; }
  const p = mvParams(s);
  if (!p) return;
  // 已经在看这首歌的 MV：只把页面切过去，窗口和进度全不动，绝不重放
  if (view === 'mv' && mvState && mvState.available && mvState.src && mvState.song && mvState.song.id === s.id) {
    return;
  }
  // 记住此刻的播放进度：MV 要接着这里往下放。
  // 关键：优先读「视频当前时间」（离开 MV 页去翻评论时 MV 还在放，此时音频是暂停的，
  //       只听 audio.currentTime 会拿到旧值或 0，导致重新点 MV 就从头播）。
  // 其次读音频进度，并留一点余量避免刚好落在结尾。
  const vNow = (function () {
    const v = $('#mvVideo');
    if (!v) return 0;
    // 只有当这个视频确实属于当前这首歌时才算数
    const sameSong = mvState && mvState.song && mvState.song.id === s.id;
    return sameSong && isFinite(v.currentTime) && v.currentTime > 0 ? v.currentTime : 0;
  })();
  const aNow = audio.src && isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0;
  let seekTo = vNow > 0 ? vNow : aNow;
  // 若正好停在结尾附近，就退回到结尾前 1 秒，避免进去立刻结束、看起来像"重播"
  if (isFinite(audio.duration) && audio.duration > 0 && seekTo > audio.duration - 2) seekTo = Math.max(0, audio.duration - 2);
  mvState = {
    song: s, source: p.source, id: p.id, available: false, src: '', qualities: [],
    activeKey: '', seekTo, playing: false, opening: true
  };
  toggleLyric(false);
  // 音频让位（MV 自带声音，两个一起放很吵）。注意：这是"被顶掉"，不是用户暂停，
  // 所以 wantPlay 保持原状，从 MV 返回时还能接着放。
  try { if (!audio.paused) audio.pause(); } catch (e) {}
  go('mv');
  // 这里只清视频画面，不能走 stopVideo（它会把音频恢复播放）
  const v0 = $('#mvVideo');
  try { v0.pause(); } catch (e) {}
  v0.removeAttribute('src');
  try { v0.load(); } catch (e) {}
  v0.removeAttribute('poster');
  $('#mvLoading').style.display = 'flex';
  $('#mvLoadText').textContent = '正在获取 MV…';
  $('#mvEmpty').style.display = 'none';
  $('#mvFallback').style.display = 'none';
  $('#mvQualities').innerHTML = '';
  $('#mvTitle').textContent = s.title || 'MV';
  $('#mvSub').textContent = s.author || '';
  $('#mvKind').textContent = p.source === 'bili' ? '视频（B 站）' : (p.source === 'qq' ? 'MV（QQ 音乐）' : 'MV（网易云）');
  // 进 MV 页先把播放条同步到 MV 应该起播的位置，拿到真实时长后再接管
  $('#seek').value = 0; $('#curTime').textContent = secStr(seekTo); $('#durTime').textContent = '00:00';
  setIco('#btnPlay', 'pause', 'fill');
  loadMv('');
}

async function loadMv(qKey) {
  const p = mvState;
  if (!p || !p.id) return;
  const my = ++mvReq;
  const q = '/api/mv?source=' + p.source + '&id=' + encodeURIComponent(p.id)
    + (p.song && p.song.cid ? '&cid=' + encodeURIComponent(p.song.cid) : '')
    + (qKey ? '&q=' + encodeURIComponent(qKey) : '');
  let r = null;
  try { r = await api(q); } catch (e) { r = null; }
  if (my !== mvReq) return;                       // 期间已经切歌/切页面
  if (!r || r.code !== 0) {
    $('#mvLoading').style.display = 'none';
    $('#mvEmpty').style.display = 'flex';
    $('#mvEmptyText').textContent = (r && r.message) || 'MV 读取失败，稍后再试';
    p.opening = false; returnToAudioIfNeeded();
    return;
  }
  if (!r.available) {
    $('#mvLoading').style.display = 'none';
    $('#mvEmpty').style.display = 'flex';
    $('#mvEmptyText').textContent = r.message || '这首歌没有 MV';
    // B 站源本身就是视频，理论上总能播；兜底按钮只在「解析有问题」时给
    $('#mvFallback').style.display = (p.source === 'bili' && p.song && p.song.bvid) ? '' : 'none';
    p.opening = false; returnToAudioIfNeeded();
    return;
  }
  p.available = true;
  p.opening = false;
  p.qualities = r.qualities || [];
  p.activeKey = (p.qualities[0] || {}).key || '';
  // 切画质时：保持视频当前进度与播放状态；首次进入：接着音频听到的位置往下放
  const v = $('#mvVideo');
  const startAt = qKey ? (v.currentTime || 0) : (p.seekTo || 0);
  const wasPlaying = qKey ? !v.paused : true;
  if (r.cover) v.setAttribute('poster', pic(r.cover));
  $('#mvTitle').textContent = r.title || (p.song && p.song.title) || 'MV';
  $('#mvSub').textContent = [r.author || (p.song && p.song.author) || '', r.duration ? secStr(r.duration) : '']
    .filter(Boolean).join(' · ');
  p.src = r.url;
  v.src = r.url;
  renderMvQualities();
  $('#mvLoading').style.display = 'none';
  v.onloadedmetadata = () => {
    // 音画同步的关键：把视频定位到音频的当前时间。
    // B 站源 MV 与音频是同一个视频文件，时间轴完全一致，可以直接对齐；
    // QQ / 网易云的 MV 常带片头、与音频时长不同，按比例换算到 MV 的时间轴上。
    // ⚠️ 无论哪种情况都**绝不从头播**（用户明确要求：点 MV 永远接着当前位置）。
    if (startAt > 0 && isFinite(v.duration) && v.duration > 0) {
      const sameAxis = p.source === 'bili';
      const songDur = (p.song && p.song.durationSec) || 0;
      const near = songDur > 0 && Math.abs(v.duration - songDur) <= 5;
      let t;
      if (sameAxis) {
        t = startAt;                                   // 同一时间轴，直接用
      } else if (near) {
        t = startAt;                                   // 时长接近，也直接用
      } else if (songDur > 0) {
        // 时长差得多（MV 带片头/尾）：按播放比例映射，保证听感位置一致
        t = (startAt / songDur) * v.duration;
      } else {
        t = startAt;                                   // 没有歌曲时长信息，直接用
      }
      // 只夹到合法区间，绝不清零（除非本来就该在开头）
      t = Math.max(0, Math.min(t, v.duration - 1));
      try { v.currentTime = t; } catch (e) {}
    }
    syncTransport();          // 拿到真实时长后立刻让底部进度条显示 MV 的总时长
  };
  v.oncanplay = () => { $('#mvLoading').style.display = 'none'; syncTransport(); };
  v.onerror = () => {
    $('#mvLoading').style.display = 'none';
    $('#mvEmpty').style.display = 'flex';
    $('#mvEmptyText').textContent = '视频加载失败：地址可能已过期，返回重点一次 MV 按钮';
  };
  const play = () => v.play().catch(() => {
    // 自动播放被拦：显示一个可点的提示，不让用户以为卡住
    $('#mvLoading').style.display = 'flex';
    $('#mvLoadText').textContent = '点击画面开始播放';
  });
  if (wasPlaying) play();
}

/* ---------- 评论（二级页面）：B 站源看B 站评论，网易云源看网易云评论 ---------- */
let cmState = { source: 'bili', rawId: '', title: '', sub: '', cover: '', list: [], page: 0, total: 0, more: false, loading: false };
let cmReq = 0;

/* 播放条评论图标的右上角数字（模仿QQ 音乐）：按歌曲缓存，切歌时异步补一次 */
const cmCountCache = new Map();
function cmFmt(n) {
  n = Number(n) || 0;
  if (n >= 100000) return Math.round(n / 10000) + '万';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
async function refreshCommentCount(song) {
  const badge = $('#cmCount');
  if (!badge) return;
  if (song && song.id && current && current.id !== song.id) return;   // 不是当前在播的歌就别动角标
  badge.textContent = '';
  badge.title = '';
  if (!song || !song.id) return;
  const hit = cmCountCache.get(song.id);
  if (hit) { badge.textContent = cmFmt(hit); badge.title = hit + ' 条评论'; return; }
  // 三个音源都走统一入口：QQ 之前在这里被硬编码 return 掉，所以永远没有角标
  const source = isQQSong(song) ? 'qq' : (isNCsong(song) ? 'nc' : 'bili');
  // 曲库歌曲没有自己的评论：它实际播放的是换源到的B 站视频（_altBvid），评论数按这个视频算。
  // 以前这里直接拿 song.id（cat-xxx）当 bvid 去查，B 站回了 -400「请求错误」。
  const isCat = songSource(song) === 'catalog';
  const raw = isQQSong(song) ? String(song.mid || song.id).replace(/^qq-/, '')
    : (isNCsong(song) ? String(song.id).replace(/^nc-/, '')
      : (isCat ? (song._altBvid || '') : (song.bvid || song.id)));
  if (!raw) return;
  const r = await api('/api/comments?source=' + source + '&id=' + encodeURIComponent(raw) + '&page=1');
  if (current && current.id !== song.id) return;      // 期间已经切歌，别把数字安到新歌上
  if (r && r.code === 0 && r.total != null && r.total > 0) {
    cmCountCache.set(song.id, r.total);
    badge.textContent = cmFmt(r.total);
    badge.title = r.total + ' 条评论';
  }
}

function openComments(song) {
  const s = song || current;
  if (!s || !s.id) { toast('先播放一首歌，再看它下面的评论'); return; }
  const nc = isNCsong(s);
  const qqm = isQQSong(s);
  const cat = songSource(s) === 'catalog';
  cmState = {
    source: qqm ? 'qq' : (nc ? 'nc' : 'bili'),
    // 曲库歌曲本身没有评论区，它播放时已换源到B 站视频，看那条视频的评论；
    // 还没换过源（_altBvid 为空）就留空，由 loadComments 按歌名去B 站找一次。
    rawId: qqm ? String(s.mid || s.id).replace(/^qq-/, '')
      : (nc ? String(s.id).replace(/^nc-/, '') : (cat ? String(s._altBvid || s.bvid || '') : (s.bvid || s.id))),
    song: s, catalog: cat, emptyHint: '',
    title: s.title || '评论', sub: s.author || '', cover: s.pic || '',
    list: [], page: 0, total: 0, more: false, loading: false, cursor: ''
  };
  toggleLyric(false);
  go('comments');
  $('#cmList').innerHTML = '<div class="cm-loading">正在读取评论…</div>';
  $('#cmMoreWrap').style.display = 'none';
  renderComments();
  loadComments(1);
}

async function loadComments(page) {
  const st = cmState;
  if (st.loading) return;
  st.loading = true;
  const my = ++cmReq;
  // 曲库歌曲还没拿到对应的B 站视频（比如刚启动、从最近播放恢复还没换源）：
  // 先按「歌名 + 歌手 + 时长」找一次B 站视频，再查它的评论。
  if (!st.rawId && st.catalog && st.song) {
    if (page === 1 && st.page === 0) {
      try {
        const dur = Number(st.song.durationSec) || (st.song.durationMs ? Math.round(st.song.durationMs / 1000) : 0);
        const f = await api('/api/fallback?title=' + encodeURIComponent(st.song.title || '')
          + '&artist=' + encodeURIComponent(st.song.author || '') + '&duration=' + dur + '&want=1');
        const c = f && f.list && f.list[0];
        if (c) st.rawId = String(c.bvid || c.id || '');
      } catch (e) {}
      if (my !== cmReq) return;
    }
    if (!st.rawId) {
      st.loading = false;
      st.emptyHint = '这首歌还没匹配到B 站视频，暂时看不到评论';
      renderComments();
      return;
    }
  }
  const q = '/api/comments?source=' + st.source + '&id=' + encodeURIComponent(st.rawId) + '&page=' + page
    + (st.cursor && page > 1 ? '&cursor=' + encodeURIComponent(st.cursor) : '');
  const r = await api(q);
  if (my !== cmReq) return;
  st.loading = false;
  if (!r || r.code !== 0) {
    if (page === 1) $('#cmList').innerHTML = '<div class="empty">' + esc((r && r.message) || '评论读取失败') + '</div>';
    else toast((r && r.message) || '评论读取失败');
    return;
  }
  st.page = page;
  st.total = r.total || 0;
  st.more = !!r.more;
  st.cursor = r.cursor || '';
  st.list = page === 1 ? (r.list || []) : st.list.concat(r.list || []);
  renderComments();
}

function renderComments() {
  const st = cmState;
  $('#cmKind').textContent = st.source === 'nc' ? '网易云评论'
    : (st.source === 'qq' ? 'QQ 音乐评论' : 'B 站评论');
  $('#cmTitle').textContent = st.title || '评论';
  const cnt = st.total ? fmtNum(st.total) + ' 条评论' : (st.list.length ? '' : '还没有评论');
  $('#cmSub').textContent = [cnt, st.sub].filter(Boolean).join(' · ');
  $('#cmCover').style.backgroundImage = st.cover ? 'url("' + pic(st.cover) + '")' : '';
  const box = $('#cmList');
  if (!st.list.length) {
    $('#cmMoreWrap').style.display = 'none';
    if (!st.loading) {
      box.innerHTML = '<div class="empty">' + esc(st.emptyHint || '这首歌还没有评论，去原平台抢个沙发') + '</div>';
      st.emptyHint = '';
    }
    return;
  }
  box.innerHTML = st.list.map(c => {
    const av = c.avatar
      ? '<img class="cm-av" src="' + esc(pic(c.avatar)) + '" onerror="this.style.visibility=hidden">'
      : '<div class="cm-av-txt">' + esc((c.user || '?').slice(0, 1)) + '</div>';
    const replies = (c.replies || []).length
      ? '<div class="cm-replies">' + c.replies.map(x =>
        '<div class="cm-reply"><b>' + esc(x.user) + '</b>' + esc(x.text) + '</div>').join('') + '</div>'
      : '';
    return '<div class="cm-item">' + av +
      '<div class="cm-body">' +
      '<div class="cm-top"><span class="cm-user">' + esc(c.user) + '</span>' +
      (c.hot ? '<span class="cm-hot">热门</span>' : '') +
      '<span class="cm-time">' + esc(c.time || '') + '</span></div>' +
      '<div class="cm-text">' + esc(c.text) + '</div>' + replies +
      '</div>' +
      '<div class="cm-like">' + ico('thumbup') + '<span>' + (c.like ? fmtNum(c.like) : '') + '</span></div>' +
      '</div>';
  }).join('');
  $('#cmMoreWrap').style.display = st.more ? '' : 'none';
}

/* ---------- 歌词页：歌词 / 歌曲信息 切换 ---------- */
let lyTab = 'lyric';
function switchLyTab(t) {
  lyTab = t;
  $$('.ly-tabs button').forEach(b => b.classList.toggle('on', b.dataset.ly === t));
  $('#lyricLines').style.display = t === 'lyric' ? '' : 'none';
  $('#lyricNote').style.display = t === 'lyric' ? '' : 'none';
  $('#lyInfo').style.display = t === 'info' ? '' : 'none';
  if (t === 'info') renderLyInfo();
}
function renderLyInfo() {
  const s = current, box = $('#lyInfo');
  if (!s) { box.innerHTML = '<div class="ly-row"><i>提示</i><span>还没有播放的歌曲</span></div>'; return; }
  const row = (k, v) => '<div class="ly-row"><i>' + esc(k) + '</i><span>' + esc(v || '—') + '</span></div>';
  box.innerHTML =
    row('歌曲', s.title) +
    row('歌手', s.author) +
    row('专辑', s.album || (isQQSong(s) ? '单曲' : (isNCsong(s) ? '单曲' : '视频'))) +
    row('音源', isQQSong(s) ? 'QQ 音乐' : (isNCsong(s) ? '网易云' : 'B 站')) +
    row('时长', s.duration || '—') +
    row('热度', s.play ? fmtNum(s.play) + ' 次播放' : '—') +
    '<div class="ly-info-acts"><button class="btn" id="lyInfoComment">查看评论</button><button class="btn" id="lyInfoDl">下载这首</button></div>';
  $('#lyInfoComment').onclick = () => openComments(current);
  $('#lyInfoDl').onclick = startCurrentDownload;
}

/* ---------- 抽屉 / 歌单 ---------- */
function renderDrawer() {
  $('#drawerCount').textContent = queue.length + ' 首';
  $('#drawerList').innerHTML = queue.length ? queue.map((s, i) =>
    '<div class="drawer-row' + (i === qIndex ? ' active' : '') + '" data-i="' + i + '">' +
    '<img src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"><div class="dr-name">' + esc(s.title) + '</div>' +
    '<div class="dr-artist">' + artistLinks(s.author) + '</div><span class="dr-del" data-del="' + i + '">×</span></div>').join('') : '<div class="empty">队列是空的</div>';
}
/* ---------- 我的歌单：管理 / 批量管理 / 右键删除 ---------- */
let plManage = false;
const plSel = new Set();
function plById(id) { return (library.playlists || []).find(p => p.id === id); }
function syncPlSelUI() {
  const total = (library.playlists || []).length;
  const c = $('#plSelCount'), all = $('#plSelAll');
  if (c) c.textContent = '已选 ' + plSel.size + ' 个';
  if (all) { all.checked = total > 0 && plSel.size === total; all.indeterminate = plSel.size > 0 && plSel.size < total; }
}
function setPlManage(on) {
  plManage = !!on;
  if (!plManage) plSel.clear();
  renderPlaylists();
}
function togglePlSel(id) {
  if (plSel.has(id)) plSel.delete(id); else plSel.add(id);
  renderPlaylists();
}
/* ---------- 从网易云 / QQ 音乐一键导入歌单 ---------- *
 * 数据都在自己的账号里，登录后就能读到。
 * 导入时保留歌曲原始来源（id 带 nc-/qq- 前缀），这样播放时如果原平台放不了，
 * playViaBiliFallback 会自动用歌名去B 站找替代音源 —— 也就是"能听所有歌"的关键。
 */
let importSource = '';      // 'nc' | 'qq'
let importPicked = new Set();

async function openImport(src) {
  importSource = src;
  importPicked = new Set();
  const isNc = src === 'nc';
  $('#importTitle').textContent = isNc ? '选择要导入的网易云歌单' : '选择要导入的 QQ 音乐歌单';
  $('#importTip').textContent = isNc
    ? '导入后可批量勾选；放不了的歌会自动去B 站找替代音源'
    : '导入后可批量勾选；放不了的歌会自动去B 站找替代音源';
  $('#importList').innerHTML = '<div class="loading">正在读取歌单…</div>';
  const allBox = $('#importAll');
  if (allBox) { allBox.checked = false; allBox.indeterminate = false; allBox.disabled = true; }
  $('#importSel').textContent = '已选 0 个';
  $('#importModal').classList.add('show');

  try {
    const url = isNc ? '/api/nc/user-playlists' : '/api/qq/playlists';
    const r = await api(url);
    if (!r || r.code !== 0) {
      $('#importList').innerHTML = '<div class="import-empty">'
        + esc((r && r.message) || '读取失败')
        + '<br><br>请先到「偏好设置」里登录' + (isNc ? '网易云' : ' QQ 音乐') + '</div>';
      return;
    }
    const list = (r.list || []).filter(p => p && p.id);
    if (!list.length) {
      $('#importList').innerHTML = '<div class="import-empty">这个账号下还没有歌单</div>';
      return;
    }
    $('#importList').innerHTML = list.map(p =>
      '<div class="import-row" data-id="' + esc(String(p.id)) + '" data-name="' + esc(p.name || '')
      + '" data-cover="' + esc(p.cover || '') + '">'
      + '<img src="' + pic(p.cover) + '" alt="" onload="this.style.opacity=1" style="opacity:0">'
      + '<div class="im-info"><div class="im-name">' + esc(p.name || '未命名') + '</div>'
      + '<div class="im-count">' + (p.count || 0) + ' 首</div></div>'
      + '<div class="im-check"></div></div>'
    ).join('');

    $$('#importList .import-row').forEach(row => {
      row.onclick = () => {
        const id = row.dataset.id;
        if (importPicked.has(id)) { importPicked.delete(id); row.classList.remove('on'); }
        else { importPicked.add(id); row.classList.add('on'); }
        syncImportSel();
      };
    });
    syncImportSel();
  } catch (e) {
    $('#importList').innerHTML = '<div class="import-empty">读取失败：' + esc(e.message) + '</div>';
  }
}

/* 全选栏与「已选 N 个」同步。全选框状态随行勾选情况三态变化 */
function syncImportSel() {
  const rows = $$('#importList .import-row');
  const total = rows.length;
  const picked = importPicked.size;
  const all = $('#importAll');
  if (all) {
    all.checked = total > 0 && picked === total;
    all.indeterminate = picked > 0 && picked < total;   // 部分选中显示横杠
    all.disabled = total === 0;
  }
  const hint = $('#importAllHint');
  if (hint) hint.textContent = total ? ('共 ' + total + ' 个歌单') : '';
  $('#importSel').textContent = '已选 ' + picked + ' 个';
}

async function doImport() {
  if (!importPicked.size) { toast('先勾选要导入的歌单'); return; }
  const btn = $('#importDo');
  const ids = Array.from(importPicked);
  const isNc = importSource === 'nc';
  btn.disabled = true;
  btn.textContent = '导入中…';
  let okCount = 0, songCount = 0;
  try {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const row = $('#importList .import-row[data-id="' + id + '"]');
      const name = (row && row.dataset.name) || ('导入歌单 ' + (i + 1));
      btn.textContent = '导入 ' + (i + 1) + '/' + ids.length + '…';
      try {
        const url = isNc
          ? '/api/nc/playlist?id=' + encodeURIComponent(id)
          : '/api/qq/playlist?id=' + encodeURIComponent(id);
        const r = await api(url);
        const raw = ((r && r.list) || []).filter(s => s && s.id);
        if (!raw.length) continue;
        // 给每首歌显式打上「原始来源」，播放时永远优先用它解析。
        // 这样即使以后 source 字段丢了、或同名校验出错，也不会误用别的平台。
        const songs = raw.map(s => Object.assign({}, s, {
          originSource: isNc ? 'netease' : 'qq',
          originId: s.id,
          originTitle: s.title,
          originArtist: s.author
        }));
        library.playlists.unshift({
          id: 'pl-' + Date.now() + '-' + i,
          name: name,
          songs: songs,
          at: Date.now(),
          importedFrom: isNc ? 'netease' : 'qq',
          // 存歌单封面：网格里直接显示原图，比占位音符好看得多
          cover: (r && r.cover) || (row && row.dataset.cover) || '',
          creator: (r && r.creator) || '',
          desc: (r && r.description) || ''
        });
        okCount++;
        songCount += songs.length;
      } catch (e) { /* 跳过失败的单张 */ }
    }
    saveLibrary();
    renderPlaylists();
    $('#importModal').classList.remove('show');
    toast('已导入 ' + okCount + ' 个歌单，共 ' + songCount + ' 首'
      + (okCount ? '（放不了的会自动找 B 站源）' : ''));
  } finally {
    btn.disabled = false;
    btn.textContent = '导入选中';
  }
}

function renderPlaylists() {
  const grid = $('#playlistGrid');
  const wrap = $('#view-playlists');
  if (!grid) return;
  const list = library.playlists || [];
  Array.from(plSel).forEach(id => { if (!plById(id)) plSel.delete(id); });
  if (wrap) wrap.classList.toggle('pl-manage', plManage);
  const btn = $('#btnPlManage');
  if (btn) { btn.classList.toggle('on', plManage); btn.innerHTML = ico('sliders') + (plManage ? '完成' : '管理'); }
  const bulk = $('#plBulk');
  if (bulk) bulk.style.display = plManage ? 'flex' : 'none';
  syncPlSelUI();
  if (!list.length) { grid.innerHTML = '<div class="empty">还没有歌单，保存当前队列即可创建</div>'; return; }

  // 按来源分组收纳：我的歌单 / 网易云歌单 / QQ 音乐歌单，避免几百个歌单糊成一片
  const GROUPS = [
    { key: 'local', name: '我的歌单', icon: 'music' },
    { key: 'netease', name: '网易云歌单', icon: 'download' },
    { key: 'qq', name: 'QQ 音乐歌单', icon: 'download' }
  ];
  const buckets = { local: [], netease: [], qq: [] };
  for (const p of list) {
    const g = (p.importedFrom === 'netease' || p.importedFrom === 'qq') ? p.importedFrom : 'local';
    buckets[g].push(p);
  }

  // 折叠状态存在 settings 里，记住用户上次收起了哪组
  const collapsed = library.settings.plCollapsed || {};
  const html = GROUPS.map(g => {
    const items = buckets[g.key];
    if (!items.length) return '';
    const isCol = !!collapsed[g.key];
    const total = items.reduce((n, p) => n + (p.songs || []).length, 0);
    const head = '<div class="pl-group-head" data-grp="' + g.key + '">'
      + '<span class="pg-arrow' + (isCol ? ' col' : '') + '"></span>'
      + '<span class="pg-name">' + g.name + '</span>'
      + '<span class="pg-meta">' + items.length + ' 个歌单 · ' + total + ' 首</span>'
      + '</div>';
    if (isCol) return '<div class="pl-group">' + head + '</div>';
    const cards = items.map(p => plCard(p)).join('');
    return '<div class="pl-group">' + head + '<div class="pl-group-body">' + cards + '</div></div>';
  }).join('');

  grid.innerHTML = html;
  bindPlGroupToggles();
}

/* 单个歌单卡片：优先用歌单自己的封面；老数据没存封面就退回第一首歌的图；都没有则音符占位 */
function plCoverOf(p) {
  if (p.cover) return p.cover;
  const first = (p.songs || []).find(s => s && s.pic);
  return first ? first.pic : '';
}
function plCard(p) {
  const n = (p.songs || []).length;
  const raw = plCoverOf(p);
  const cover = raw ? pic(raw) : '';
  const badge = p.importedFrom === 'netease' ? '<span class="pl-src nc">网易云</span>'
    : (p.importedFrom === 'qq' ? '<span class="pl-src qq">QQ 音乐</span>' : '');
  return '<div class="pl-card' + (plSel.has(p.id) ? ' sel' : '') + '" data-id="' + esc(p.id) + '">'
    + '<div class="pl-check"></div>'
    + '<button class="pl-more" data-plmore="' + esc(p.id) + '" title="更多操作">' + ico('queue') + '</button>'
    + '<div class="pl-cover">'
    + (cover ? '<img src="' + esc(cover) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '')
    + '<div class="pl-cover-ph">' + ico('music') + '</div>'
    + badge
    + '<span class="pl-num">' + n + ' 首</span>'
    + '</div>'
    + '<div class="pl-name">' + esc(p.name) + '</div>'
    + '<div class="pl-count">' + (plManage ? '点击选择' : '点击播放') + '</div>'
    + '</div>';
}

/* 分组标题点击收起/展开 */
function bindPlGroupToggles() {
  $$('#playlistGrid .pl-group-head').forEach(h => {
    h.onclick = () => {
      const k = h.dataset.grp;
      library.settings.plCollapsed = library.settings.plCollapsed || {};
      library.settings.plCollapsed[k] = !library.settings.plCollapsed[k];
      saveLibrary();
      renderPlaylists();
    };
  });
}

/* 通用确认 / 输入弹窗（Promise 化，避免用系统 confirm 打断输入法） */
function askConfirm(opts) {
  return new Promise(resolve => {
    const mask = $('#confirmModal');
    $('#confirmTitle').textContent = opts.title || '确认操作';
    $('#confirmMsg').innerHTML = opts.html || '';
    const yes = $('#confirmYes');
    yes.textContent = opts.ok || '确定';
    yes.classList.toggle('danger', opts.danger !== false);
    mask.classList.add('show');
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); finish(false); } };
    const finish = v => {
      mask.classList.remove('show');
      yes.onclick = null; $('#confirmNo').onclick = null; mask.onclick = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    yes.onclick = () => finish(true);
    $('#confirmNo').onclick = () => finish(false);
    mask.onclick = e => { if (e.target === mask) finish(false); };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { try { $('#confirmNo').focus(); } catch (e) {} }, 30);
  });
}
function askText(opts) {
  return new Promise(resolve => {
    const mask = $('#promptModal');
    const input = $('#promptInput');
    $('#promptTitle').textContent = opts.title || '输入名称';
    $('#promptYes').textContent = opts.ok || '保存';
    if (opts.placeholder) input.placeholder = opts.placeholder;
    input.value = opts.value || '';
    mask.classList.add('show');
    setTimeout(() => { try { input.focus(); input.select(); } catch (e) {} }, 30);
    const finish = v => {
      mask.classList.remove('show');
      $('#promptYes').onclick = null; $('#promptNo').onclick = null;
      input.onkeydown = null; mask.onclick = null;
      resolve(v);
    };
    const commit = () => {
      const v = String(input.value || '').trim();
      if (!v) { input.focus(); return; }
      finish(v);
    };
    $('#promptYes').onclick = commit;
    $('#promptNo').onclick = () => finish(null);
    input.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
    };
    mask.onclick = e => { if (e.target === mask) finish(null); };
  });
}

function ctxPlHtml(p) {
  return '<div class="ctx-head">' + esc(p.name) + '</div>' +
    '<div class="ctx-item" data-plctx="play"><span class="ci">▶</span>播放全部</div>' +
    '<div class="ctx-item" data-plctx="queue"><span class="ci">≡</span>加入播放队列</div>' +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-plctx="rename"><span class="ci">✎</span>重命名歌单</div>' +
    '<div class="ctx-item" data-plctx="del"><span class="ci">×</span>删除歌单</div>';
}
function openPlCtx(ev, id) {
  const p = plById(id);
  if (!p) return;
  const menu = $('#ctxMenu');
  plCtxId = id;
  menu.innerHTML = ctxPlHtml(p);
  menu.style.left = '-9999px'; menu.style.top = '-9999px';
  placeCtx(ev.clientX, ev.clientY);
}
let plCtxId = '';
async function plCtxAction(act) {
  const p = plById(plCtxId);
  closeCtx();
  if (!p) return;
  if (act === 'play') { if (!(p.songs || []).length) { toast('这个歌单还是空的'); return; } userWantsPlay = true; playSong(p.songs[0], p.songs, 0); return; }
  if (act === 'queue') {
    if (!(p.songs || []).length) { toast('这个歌单还是空的'); return; }
    const have = new Set(queue.map(s => s && s.id));
    const add = (p.songs || []).filter(s => !have.has(s.id)).map(s => Object.assign({}, s));
    if (!add.length) { toast('这些歌已经都在队列里了'); return; }
    if (!queue.length) { playSong(add[0], add, 0); return; }
    queue = queue.concat(add);
    renderDrawer(); toast('已加入 ' + add.length + ' 首到播放队列');
    return;
  }
  if (act === 'rename') {
    const name = await askText({ title: '重命名歌单', value: p.name, ok: '保存' });
    if (!name || name === p.name) return;
    p.name = name; saveLibrary(); renderPlaylists(); toast('已重命名为「' + name + '」');
    return;
  }
  if (act === 'del') { await deletePlaylists([p.id]); return; }
}
async function deletePlaylists(ids) {
  const list = ids.map(plById).filter(Boolean);
  if (!list.length) return;
  const ok = await askConfirm({
    title: '删除歌单',
    html: (list.length > 1 ? '确定删除选中的 <b>' + list.length + ' 个歌单</b>？' : '确定删除歌单 <b>' + esc(list[0].name) + '</b>？') +
      '<br>删除的是歌单本身，歌曲、我喜欢的、播放记录都不受影响。',
    ok: '删除'
  });
  if (!ok) return;
  const set = new Set(ids);
  library.playlists = (library.playlists || []).filter(p => !set.has(p.id));
  ids.forEach(i => plSel.delete(i));
  if (pdState && pdState.kind === 'local' && set.has(pdState.id)) { pdState = null; go('playlists'); }
  saveLibrary(); renderPlaylists(); toast('已删除 ' + list.length + ' 个歌单');
}
async function mergeSelectedPlaylists() {
  const ids = Array.from(plSel);
  if (ids.length < 2) { toast('至少选 2 个歌单才能合并'); return; }
  const name = await askText({ title: '合并为一个新歌单', value: '合并歌单 ' + (ids.length) + ' 个', ok: '合并' });
  if (!name) return;
  const seen = new Set(), songs = [];
  ids.map(plById).filter(Boolean).forEach(p => (p.songs || []).forEach(s => {
    if (s && s.id && !seen.has(s.id)) { seen.add(s.id); songs.push(Object.assign({}, s)); }
  }));
  library.playlists.unshift({ id: 'pl-' + Date.now(), name, songs, at: Date.now() });
  plSel.clear();
  saveLibrary(); renderPlaylists();
  toast('已合并为「' + name + '」，共 ' + songs.length + ' 首（原歌单保留）');
}

/* ---------- 下载管理 ---------- */
let dlTasks = [], dlTimer = null;
async function renderDownloads() {
  const r = await api('/api/dl/list');
  dlTasks = (r && r.list) || [];
  drawDownloads();
  if (!dlTimer) dlTimer = setInterval(async () => {
    if (view !== 'downloads') { clearInterval(dlTimer); dlTimer = null; return; }
    const rr = await api('/api/dl/list');
    dlTasks = (rr && rr.list) || []; drawDownloads();
  }, 1200);
}
function drawDownloads() {
  const el = $('#dlList');
  if (!dlTasks.length) { el.innerHTML = '<div class="empty">还没有下载任务<br>在播放条点 ⇩ 下载当前歌曲</div>'; return; }
  const label = { preparing: '准备中', downloading: '下载中', done: '已完成', error: '失败', cancelled: '已取消' };
  el.innerHTML = dlTasks.map(t => {
    const mb = t.total ? (t.bytes / 1048576).toFixed(1) + ' / ' + (t.total / 1048576).toFixed(1) + ' MB' : '';
    return '<div class="dl-row">' +
      '<img src="' + esc(pic(t.pic)) + '" onerror="this.style.opacity=0">' +
      '<div class="dl-info"><div class="dl-name">' + esc(t.title) + '</div><div class="dl-sub">' + esc(t.author || '') + ' · ' + (t.quality || t.source || '') + ' · ' + mb + (t.error ? ' · ' + esc(t.error) : '') + '</div></div>' +
      '<div class="dl-bar"><i style="width:' + (t.progress || 0) + '%"></i></div>' +
      '<div class="dl-status ' + t.status + '">' + (label[t.status] || t.status) + ' ' + (t.progress || 0) + '%</div>' +
      '<div class="dl-actions">' +
      (t.status === 'done' ? '<button class="btn tiny" data-dlplay="' + t.id + '">播放</button>' : '') +
      (t.status === 'downloading' ? '<button class="btn tiny" data-dlcancel="' + t.id + '">取消</button>' : '') +
      '<button class="btn tiny" data-dlremove="' + t.id + '">删除</button></div></div>';
  }).join('');
}
async function startCurrentDownload() {
  if (!current) { toast('先选一首歌再下载'); return; }
  const r = await api('/api/dl/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(current) });
  toast(r.code === 0 ? '已加入下载队列' : (r.message || '下载启动失败'));
  if (view === 'downloads') renderDownloads();
}

/* ---------- 音效均衡器 ---------- */
let audioCtx = null, eqNodes = [], eqEnabled = false;
const EQ_FREQ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  '原声': [0,0,0,0,0,0,0,0,0,0],
  '流行': [2,3,2,0,-1,1,2,3,2,1],
  '摇滚': [5,4,2,-1,-2,1,3,4,4,3],
  '古典': [3,2,1,1,-1,-1,1,2,3,2],
  '爵士': [2,1,1,2,1,-1,-1,1,2,3],
  '人声': [-2,-1,0,2,4,4,2,0,-1,-2],
  '低音增强': [7,6,4,2,0,0,0,0,0,0],
  '电子': [4,3,1,-1,2,1,-1,3,4,4]
};
/* ==================== 响度归一化 ====================
 * 三家的母带响度不同（B 站视频音轨常常偏小、网易云偏大），
 * 切歌时音量突变很难受。这里按歌曲测一次 RMS，算一个固定增益补回去。
 *
 * 目标：把每首歌拉向同一个目标响度（-18 dBFS 左右，接近流媒体通行的 ReplayGain 目标）。
 * 增益限制在 0.55~1.75 倍：太小会听不清，太大会削波失真。
 */
const LOUD_TARGET_RMS = 0.125;   // 目标 RMS（约 -18 dBFS）
const LOUD_MIN_GAIN = 0.55;
const LOUD_MAX_GAIN = 1.75;
const LOUD_SAMPLE_SEC = 6;       // 分析前 6 秒，够拿到主歌/副歌响度
/* 响度增益表的数据版本：v2 起测量的 rms 必须在增益节点【之前】取样（见 initAudioEq），
 * v1 是增益生效之后才取样，测出的值被自身增益放大过，结果越测越往 1 回弹（=音量突然变大）。
 * 老格式的增益不可信，启动时整表作废，按新口径重新测。 */
const LOUD_MAP_VER = 2;

let loudGainNode = null;
let loudAnalyser = null;         // 测量取样点（挂在 loudGainNode 之前）
let _loudAnalyzing = false;

function loudGainOf(id) {
  const m = library.settings.loudness || {};
  const g = m[id];
  return typeof g === 'number' && g > 0 ? g : 1;
}
/* 用户关了「音量统一」时，增益节点必须恒为 1（以前只在开关那一刻置 1，
 * 之后切歌/重分析又会写回去 → 关了还变响） */
function loudNormalizeOn() { return library.settings.loudnessNormalize !== false; }
function setLoudGain(id, g) {
  if (!library.settings.loudness) library.settings.loudness = {};
  library.settings.loudness[id] = Math.max(LOUD_MIN_GAIN, Math.min(LOUD_MAX_GAIN, g));
  saveLibrary();
}
/* 把增益应用到当前播放：用户关了统一、或没测过（=1）时都按 1，别继承上一首的增益。
 * 用 120ms 平滑过渡（setTargetAtTime），避免"啪"一下音量跳变听感上像"突然变大"。 */
function applyLoudGain(song) {
  if (!loudGainNode || !song) return;
  const g = loudNormalizeOn() ? loudGainOf(song.id) : 1;
  try {
    const p = loudGainNode.gain;
    if (p && typeof p.setTargetAtTime === 'function' && audioCtx && audioCtx.state === 'running') {
      p.setTargetAtTime(g, audioCtx.currentTime, 0.02);   // ~60ms 到位
    } else {
      p.value = g;
    }
  } catch (e) {}
}

/* 分析当前这首歌的响度并写入增益。只用一次，结果持久化。
 * 用 OfflineAudioContext 思路太重，这里直接拿 MediaElementSource 的分支做实时采样：
 * 更简单的做法是——用 audio 元素自身的 WebAudio 图上挂 AnalyserNode 取样。 */
async function analyzeLoudness(song) {
  if (!song || !song.id) return;
  if (!loudNormalizeOn()) return;             // 用户关了音量统一，不测也不写
  if (loudGainOf(song.id) !== 1) return;      // 已经测过
  if (_loudAnalyzing) return;
  if (!audioCtx) initAudioEq();               // 需要音频图才能取样
  if (!audioCtx || !loudAnalyser) return;

  _loudAnalyzing = true;
  try {
    const buf = new Uint8Array(loudAnalyser.fftSize);
    let sumSq = 0, n = 0;
    const t0 = Date.now();
    /* 注意：loudAnalyser 挂在增益节点【之前】（见 initAudioEq），取样值不受增益影响，
     * 所以测量期间完全不用动增益。 */
    // 采样 6 秒内的时间窗，避开开头的静音/淡入
    while (Date.now() - t0 < LOUD_SAMPLE_SEC * 1000) {
      await new Promise(r => setTimeout(r, 200));
      if (audio.paused || !current || current.id !== song.id) break;
      loudAnalyser.getByteTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;       // 归一化到 -1~1
        sumSq += v * v; n++;
      }
    }
    if (n < 1000) return;
    const rms = Math.sqrt(sumSq / n);
    if (rms < 0.005) return;                  // 几乎无声，别做归一化
    const gain = LOUD_TARGET_RMS / rms;
    setLoudGain(song.id, gain);
    if (current && current.id === song.id) applyLoudGain(song);   // 别把别的歌的增益改了
  } catch (e) {
    console.warn('响度分析失败', e);
  } finally {
    _loudAnalyzing = false;
  }
}

/* 旧版增益表（测量点在增益之后，数值被自身放大过）不可信 → 整表作废重测。
 * 只在启动时做一次，靠 library.settings.loudnessVer 记版本。 */
function migrateLoudnessIfNeeded() {
  const s = library.settings;
  if (!s) return;
  if (s.loudnessVer === LOUD_MAP_VER) return;
  const had = s.loudness && typeof s.loudness === 'object' ? Object.keys(s.loudness).length : 0;
  s.loudness = {};
  s.loudnessVer = LOUD_MAP_VER;
  saveLibrary();
  console.log('[loudness] 旧增益表作废（' + had + ' 条），按新口径重新测量');
}

function initAudioEq() {
  if (audioCtx) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    const src = audioCtx.createMediaElementSource(audio);
    let last = src;
    EQ_FREQ.forEach(f => {
      const fNode = audioCtx.createBiquadFilter();
      fNode.type = 'peaking'; fNode.frequency.value = f; fNode.Q.value = 1; fNode.gain.value = 0;
      last.connect(fNode); last = fNode; eqNodes.push(fNode);
    });

    // 响度归一化：EQ 之后再串一级增益，把不同音源的母带响度拉到同一水平
    // 取样分析点必须挂在增益【之前】，否则测到的是"已经被增益放大过"的信号，
    // 一重测增益就被拉回 1 → 音量瞬间变大（就是之前"突然变大"的根因）
    loudAnalyser = audioCtx.createAnalyser();
    loudAnalyser.fftSize = 2048;
    last.connect(loudAnalyser);

    loudGainNode = audioCtx.createGain();
    loudGainNode.gain.value = 1;
    last.connect(loudGainNode);
    last = loudGainNode;

    last.connect(audioCtx.destination);
    // 图刚建好：立刻把当前这首歌已存的增益补应用上（以前只在切歌时 applyLoudGain，
    // 那时节点还没建 → 存好的增益要等 1.2s 后重新分析才生效，等于没存）
    applyLoudGain(current);
  } catch (e) { console.warn('音频上下文初始化失败', e); }
}
function renderEq() {
  const bans = $('#eqBands');
  const gains = library.settings.eqGains || EQ_PRESETS['原声'];
  bans.innerHTML = EQ_FREQ.map((f, i) =>
    '<div class="eq-band"><label>' + (f >= 1000 ? (f / 1000) + 'k' : f) + 'Hz</label>' +
    '<input type="range" min="-12" max="12" step="1" value="' + (gains[i] || 0) + '" data-eq="' + i + '">' +
    '<span class="val">' + ((gains[i] || 0) > 0 ? '+' : '') + (gains[i] || 0) + 'dB</span></div>').join('');
  const presets = $('#eqPresets');
  presets.innerHTML = Object.keys(EQ_PRESETS).map(k =>
    '<button data-preset="' + k + '" class="' + (library.settings.eqPreset === k ? 'active' : '') + '">' + k + '</button>').join('');
  eqEnabled = !!library.settings.eqEnabled;
  $('#eqEnable').checked = eqEnabled;
  applyEq();
}
function applyEq() {
  const gains = library.settings.eqGains || EQ_PRESETS['原声'];
  if (audioCtx) {
    eqNodes.forEach((n, i) => { n.gain.value = eqEnabled ? (gains[i] || 0) : 0; });
    if (audioCtx.state === 'suspended' && eqEnabled) audioCtx.resume().catch(() => {});
  }
}

/* ---------- 三平台扫码登录 ---------- */
let loginPlatform = 'bili';
const LOGIN_APP = { bili: 'B站', netease: '网易云', qq: 'QQ 音乐' };
/* ==================== 多源登录面板 ====================
 * 侧栏那个账号胶囊点开后，三列并排：已登录显示头像+昵称，未登录显示二维码。
 * 三个源各扫各的，互不影响；原来的「按当前音源只给一个码」不再用。
 *
 * 每个源的二维码各自轮询（hubPollers），面板关掉要全部清掉，
 * 否则关窗后还在后台打接口。 */
const HUB_SOURCES = [
  { key: 'bili', label: 'B站', base: '/api', status: '/api/status' },
  { key: 'netease', label: '网易云', base: '/api/nc', status: '/api/nc/status' },
  { key: 'qq', label: 'QQ 音乐', base: '/api/qq', status: '/api/qq/status' }
];
let hubPollers = {};
let hubProfiles = {};
let hubExpired = {};        // 各源「本地有凭证但平台已不认」（过期）：扫码面板同样要提醒并给二维码
let hubExpiredNames = {};   // 过期账号上次的昵称，提示里带上方便确认是哪个号

function hubStopAll() {
  Object.keys(hubPollers).forEach(k => { clearInterval(hubPollers[k]); delete hubPollers[k]; });
}

function openLoginHub() {
  const mask = $('#loginHub');
  if (!mask) { openLogin(); return; }   // 老界面兜底
  hubStopAll();
  $('#hubGrid').innerHTML = '<div class="hub-loading">正在读取各音源登录状态…</div>';
  mask.classList.add('show');
  renderLoginHub();
}

async function renderLoginHub() {
  const grid = $('#hubGrid');
  if (!grid) return;

  // 一次性把三个源的状态都拉回来，别串行等
  const [b, n, q] = await Promise.all([
    api('/api/status').catch(() => null),
    api('/api/nc/status').catch(() => null),
    api('/api/qq/status').catch(() => null)
  ]);
  /* 登录凭证过期（本地仍有 cookie、平台已经不再认可）：接口会回 expired=true。
   * 扫码面板不能把它画成「已登录」——那样用户看到已登录、实际歌单/搜索全失效；
   * 统一当作未登录：直接展示二维码，并在该列顶部明确标出「登录已过期，请重新扫码登录」。 */
  hubExpired = {
    bili: !!(b && b.logged && b.expired),
    netease: !!(n && n.logged && n.expired),
    qq: !!(q && q.logged && q.expired)
  };
  hubExpiredNames = {
    bili: (b && b.profile && b.profile.name) || '',
    netease: (n && n.profile && n.profile.name) || '',
    qq: (q && q.profile && q.profile.name) || ''
  };
  hubProfiles = {
    bili: (b && b.profile && !hubExpired.bili) ? b.profile : null,
    // 网易云登录后偶尔会短暂拿不到昵称资料（接口抖动），不能因此当成未登录去重拉二维码
    netease: (n && n.logged && !hubExpired.netease) ? (n.profile || { name: '已登录用户' }) : null,
    qq: (q && q.logged && q.profile && !hubExpired.qq) ? q.profile : null
  };
  // 顺手同步一下全局登录态，侧栏胶囊和其它页面的文案也一起更新
  biliProfile = hubProfiles.bili || biliProfile;
  ncLogged = !!(hubProfiles.netease); ncProfile = hubProfiles.netease || ncProfile;
  qqLogged = !!(hubProfiles.qq); qqProfile = hubProfiles.qq || qqProfile;

  grid.innerHTML = HUB_SOURCES.map(s => {
    const p = hubProfiles[s.key];
    if (p && (p.name || p.nick)) {
      const name = p.name || p.nick;
      const avatar = p.avatar || p.face || '';
      return '<div class="hub-col on" data-hub="' + s.key + '">'
        + '<div class="hub-name"><i class="hub-dot"></i>' + esc(s.label) + '</div>'
        + '<div class="hub-user">'
        + '<div class="hub-avatar">'
        + (avatar ? '<img src="' + esc(pic(avatar)) + '" alt="" onerror="this.style.display=\'none\'">' : ico('user'))
        + '</div>'
        + '<div class="hub-nick" title="' + esc(name) + '">' + esc(name) + '</div>'
        + (p.vip ? '<span class="hub-vip">会员</span>' : '')
        + '<div class="hub-state">已登录</div>'
        + '</div>'
        + '<div class="hub-acts"><button class="btn tiny" data-hubout="' + s.key + '">退出登录</button></div>'
        + '</div>';
    }
    return '<div class="hub-col' + (hubExpired[s.key] ? ' expired' : '') + '" data-hub="' + s.key + '">'
      + '<div class="hub-name"><i class="hub-dot"></i>' + esc(s.label) + '</div>'
      + (hubExpired[s.key]
        ? '<div class="hub-expired-tip" data-hubexpired="' + s.key + '">登录已过期'
          + (hubExpiredNames[s.key] ? '（' + esc(hubExpiredNames[s.key]) + '）' : '')
          + '，请重新扫码登录</div>'
        : '')
      + '<div class="hub-qr" data-hubqr="' + s.key + '"><div class="qr-loading">正在获取二维码…</div></div>'
      + '<div class="hub-status" data-hubst="' + s.key + '">' + (s.key === 'qq' ? '用手机 QQ 扫码，扫完点「确认登录」' : '用对应 App 扫一扫') + '</div>'
      + '<div class="hub-alt" data-hubalt="' + s.key + '"></div>'
      + '<div class="hub-acts"><button class="btn tiny" data-hubrefresh="' + s.key + '">刷新二维码</button>'
      + '<button class="btn tiny" data-hubquickblogin="' + s.key + '">浏览器登录</button>'
      + '</div>'
      + '</div>';
  }).join('');

  // 绑事件
  grid.querySelectorAll('[data-hubout]').forEach(btn => {
    btn.onclick = () => hubLogout(btn.dataset.hubout, btn);
  });
  grid.querySelectorAll('[data-hubrefresh]').forEach(btn => {
    btn.onclick = () => startHubQr(btn.dataset.hubrefresh, true);
  });
  grid.querySelectorAll('[data-hubquickblogin]').forEach(btn => {
    btn.onclick = () => hubBrowserLogin(btn.dataset.hubquickblogin, btn);
  });

  // 未登录的列各自起二维码
  HUB_SOURCES.forEach(s => {
    if (!hubProfiles[s.key] || !(hubProfiles[s.key].name || hubProfiles[s.key].nick)) {
      startHubQr(s.key, false);
    }
  });
}

async function startHubQr(key, force) {
  const s = HUB_SOURCES.find(x => x.key === key);
  if (!s) return;
  // 同一个源重复点刷新：先停掉旧的轮询，否则会有两个定时器抢着写提示文字
  if (hubPollers[key]) { clearInterval(hubPollers[key]); delete hubPollers[key]; }
  if (force) hubStopAll(), renderLoginHubReset(key);

  const box = document.querySelector('[data-hubqr="' + key + '"]');
  const st = document.querySelector('[data-hubst="' + key + '"]');
  if (!box) return;
  box.innerHTML = '<div class="qr-loading">正在获取二维码…</div>';

  const r = await api(s.base + '/qr/generate').catch(e => ({ message: '请求失败：' + e.message }));
  if (!r || !r.png) {
    box.innerHTML = '<div class="qr-loading">二维码获取失败</div>';
    if (st) st.textContent = (r && r.message) || '请检查网络后点刷新';
    return;
  }
  box.innerHTML = '<img src="' + r.png + '" alt="' + esc(s.label) + ' 登录二维码">';
  if (st) st.textContent = s.key === 'qq' ? '用手机 QQ 扫码，扫完点「确认登录」' : '用对应 App 扫一扫';

  const qrKeyVal = r.key;
  hubPollers[key] = setInterval(async () => {
    const p = await api(s.base + '/qr/poll?key=' + encodeURIComponent(qrKeyVal)).catch(() => null);
    if (!p) return;
    const stEl = document.querySelector('[data-hubst="' + key + '"]');
    if (stEl && p.message) stEl.textContent = p.message;
    if (p.status === 'ok') {
      clearInterval(hubPollers[key]); delete hubPollers[key];
      toast(s.label + ' 登录成功');
      await syncLoginUI().catch(() => {});
      // 二次确认登录态：若平台仍未认这组凭证，就停在这里提示重试，
      // 不做 renderLoginHub（否则会立刻重新拉码→再轮询→再"成功"，一直刷新无法登录）
      const chk = await api(s.status).catch(() => null);
      const settled = !!(chk && chk.logged && !chk.expired);
      if (!settled) {
        const stEl2 = document.querySelector('[data-hubst="' + key + '"]');
        if (stEl2) stEl2.textContent = '登录凭证未生效，请点「刷新二维码」重试，或用下方「浏览器登录」/「粘贴 Cookie」';
        showHubFallback(key, true);
        return;
      }
      renderLoginHub();          // 这一列立刻换成头像+昵称，其它列不动
      if (key === 'qq' && view === 'qq-fav') loadQqFolders();
    } else if (p.status === 'expired' || p.status === 'risk' || p.status === 'error') {
      clearInterval(hubPollers[key]); delete hubPollers[key];
      const stEl2 = document.querySelector('[data-hubst="' + key + '"]');
      showHubFallback(key, true);
      if (stEl2) {
        if (p.status === 'expired') stEl2.textContent = '二维码已过期，点「刷新二维码」重试';
        else if (p.status === 'risk') stEl2.textContent = '扫码被平台风控拦截了（8821），请改用下方「浏览器登录」或「粘贴 Cookie」';
        else stEl2.textContent = (p.message || '登录失败') + '，可点「刷新二维码」重试，或改用下方「浏览器登录」';
      }
    }
  }, 1400);
}

/* 扫码走不通时的兜底（三个源通用）：真实浏览器登录 / 粘贴 Cookie。
 * 真实浏览器窗口里正常登录不会被拦，登录完自动取回凭证（等价于参考项目 NeriPlayer 的 Cookie 登录思路，只是更省事）。 */
const COOKIE_TIP = {
  netease: '在浏览器打开 music.163.com 登录后按 F12 → Network → 点任一请求 → 复制 Request Headers 里整段 Cookie（必须含 MUSIC_U=）',
  qq: '在浏览器打开 y.qq.com 登录后按 F12 → Network → 点任一请求 → 复制 Request Headers 里整段 Cookie（必须含 qm_keyst= 或 qqmusic_key=）',
  bili: '在浏览器打开 bilibili.com 登录后按 F12 → Network → 点任一请求 → 复制 Request Headers 里整段 Cookie（必须含 SESSDATA= 和 DedeUserID=）'
};
function hubApiBase(key) { return key === 'qq' ? '/api/qq' : key === 'netease' ? '/api/nc' : '/api'; }
function showHubFallback(key, show) {
  const box = document.querySelector('[data-hubalt="' + key + '"]');
  if (!box) return;
  if (!show) { box.innerHTML = ''; box.dataset.ready = ''; return; }
  if (box.dataset.ready === '1') { box.style.display = ''; return; }
  box.dataset.ready = '1';
  box.innerHTML =
    '<div class="hub-alt-btns">'
    + '<button class="btn tiny" data-hubblogin="1">浏览器登录</button>'
    + '<button class="btn tiny" data-hubpastetoggle="1">粘贴 Cookie</button>'
    + '</div>'
    + '<div class="hub-alt-paste" data-hubpastebox="1" style="display:none">'
    + '<textarea rows="3" placeholder="' + (COOKIE_TIP[key] || COOKIE_TIP.netease) + '"></textarea>'
    + '<button class="btn tiny" data-hubpastesave="1">保存并登录</button>'
    + '</div>';
  const bLogin = box.querySelector('[data-hubblogin]');
  if (bLogin) bLogin.onclick = () => hubBrowserLogin(key, bLogin);
  const bTog = box.querySelector('[data-hubpastetoggle]');
  if (bTog) bTog.onclick = () => {
    const pb = box.querySelector('[data-hubpastebox]');
    if (pb) pb.style.display = pb.style.display === 'none' ? 'block' : 'none';
  };
  const bSave = box.querySelector('[data-hubpastesave]');
  if (bSave) bSave.onclick = () => hubPasteCookie(key, box);
}

function reloadAfterHubLogin(key) {
  if (key === 'qq' && view === 'qq-fav') loadQqFolders().catch(() => {});
  if (key === 'netease' && view === 'nc-fav') loadNcFolders().catch(() => {});
  if (key === 'bili' && view === 'bili-fav') loadFolders().catch(() => {});
}
async function hubBrowserLogin(key, btn) {
  const st = document.querySelector('[data-hubst="' + key + '"]');
  const base = hubApiBase(key);
  if (btn) { btn.disabled = true; btn.textContent = '等待浏览器登录…'; }
  if (st) st.textContent = '已打开浏览器登录窗口，请在弹出的窗口里完成登录（成功后会自动关闭并回填）…';
  let r = null;
  try { r = await api(base + '/browser-login'); } catch (e) { r = { ok: false, message: '请求失败：' + e.message }; }
  if (r && r.ok) {
    toast('登录成功：' + ((r.profile && r.profile.name) || '已登录'));
    await syncLoginUI().catch(() => {});
    renderLoginHub();
    reloadAfterHubLogin(key);
    return;
  }
  if (btn) { btn.disabled = false; btn.textContent = '浏览器登录'; }
  if (st) st.textContent = (r && r.message) || '未获取到登录凭证，请重试';
}

async function hubPasteCookie(key, box) {
  const ta = box.querySelector('[data-hubpastebox] textarea');
  const st = document.querySelector('[data-hubst="' + key + '"]');
  const base = hubApiBase(key);
  const raw = (ta && ta.value || '').trim();
  if (!raw) { if (st) st.textContent = '请先粘贴 Cookie'; return; }
  if (st) st.textContent = '正在校验 Cookie…';
  let r = null;
  try { r = await api(base + '/import-cookie?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  if (r && r.ok) {
    toast('登录成功：' + ((r.profile && r.profile.name) || '已登录'));
    await syncLoginUI().catch(() => {});
    renderLoginHub();
    reloadAfterHubLogin(key);
    return;
  }
  if (st) st.textContent = (r && r.message) || 'Cookie 无效';
}

/* 刷新时只把这一列的提示区恢复，不必重建整个面板（重建会让另外两列的二维码白白重取） */
function renderLoginHubReset(key) {
  const box = document.querySelector('[data-hubqr="' + key + '"]');
  const st = document.querySelector('[data-hubst="' + key + '"]');
  if (box) box.innerHTML = '<div class="qr-loading">正在获取二维码…</div>';
  if (st) st.textContent = '正在刷新…';
}

async function hubLogout(key, btn) {
  const s = HUB_SOURCES.find(x => x.key === key);
  if (!s) return;
  const ok = await askConfirm({
    title: '退出 ' + s.label + ' 登录',
    html: '退出后需要重新扫码才能读歌单和播放。<br>其他音源的登录状态不受影响。',
    ok: '退出登录'
  });
  if (!ok) return;
  if (btn) { btn.disabled = true; btn.textContent = '退出中…'; }
  await api(s.base + '/logout').catch(() => {});
  toast('已退出 ' + s.label + ' 登录');
  await syncLoginUI().catch(() => {});
  renderLoginHub();
  if (key === 'qq' && view === 'qq-fav') loadQqFolders();
}

async function openLogin(platform) {
  loginPlatform = platform || source;
  const isNC = loginPlatform === 'netease';
  const isQQ = loginPlatform === 'qq';
  $('#loginTitle').textContent = '扫码登录' + (LOGIN_APP[loginPlatform] || 'B 站');
  $('#loginModal').classList.add('show');
  // 先拉一次真实登录态：已登录就不再给二维码，避免“明明登录了还在扫码”的困惑
  await syncLoginUI();
  // QQ 本地凭证已过期：不能当"已登录"挡住扫码，直接给二维码，并在弹窗顶部常驻提醒
  const qqExpired = isQQ && !!window._qqExpired;
  const expTip = $('#qrExpiredTip');
  if (expTip) {
    if (qqExpired) {
      const nm = (qqProfile && qqProfile.name) || '';
      expTip.textContent = 'QQ 音乐登录已过期' + (nm ? '（' + nm + '）' : '') + '，请重新扫码登录';
      expTip.style.display = 'block';
    } else {
      expTip.style.display = 'none';
    }
  }
  const cur = isNC ? (ncLogged ? ncProfile : null)
    : (isQQ ? (qqLogged && !qqExpired ? qqProfile : null) : biliProfile);
  if (cur && cur.name) {
    clearInterval(loginTimer); loginTimer = null;
    $('#qrBox').innerHTML = '<div class="qr-loading">当前账号已登录<br><b>' + esc(cur.name) + '</b></div>';
    $('#qrStatus').textContent = '如需切换账号，请先在设置里退出登录';
    if ($('#qrAlt')) $('#qrAlt').style.display = 'none';
    return;
  }
  await refreshQR();
  if (qqExpired) {
    // refreshQR 写的是普通扫码提示；这里覆盖成过期提醒（之后轮询的 p.message 仍会正常刷新）
    const st = $('#qrStatus');
    if (st) st.textContent = 'QQ 音乐登录已过期，请重新扫码登录';
  }
}
async function refreshQR() {
  clearInterval(loginTimer); loginTimer = null;
  altBusy = false;
  const isNC = loginPlatform === 'netease';
  const isQQ = loginPlatform === 'qq';
  const isBili = loginPlatform === 'bili';
  const alt = $('#qrAlt');
  if (alt) alt.style.display = 'block';
  if ($('#altTip')) {
    $('#altTip').textContent = isQQ
      ? '扫码由本机浏览器内核完成（带真实指纹），凭证只存本机；若仍登录不了，可点「浏览器登录」或在网页版登录后粘贴 Cookie'
      : (isBili
        ? '扫码由本机浏览器内核完成（带真实指纹），凭证只存本机；若扫码不了，可点「浏览器登录」或在网页版登录后粘贴 Cookie'
        : '扫码由本机浏览器内核完成（带真实指纹），凭证只存本机；若仍提示 8821 再用浏览器登录');
  }
  if ($('#btnBrowserLogin')) $('#btnBrowserLogin').style.display = '';
  if ($('#pasteCookie')) $('#pasteCookie').placeholder = COOKIE_TIP[loginPlatform] || COOKIE_TIP.netease;
  if ($('#pasteBox')) $('#pasteBox').style.display = 'none';
  $('#qrBox').innerHTML = '<div class="qr-loading">正在获取二维码…</div>';
  $('#qrStatus').textContent = isQQ ? '用手机 QQ 扫码，扫完在手机上点「确认登录」' : '请使用对应 App 扫描二维码';
  const base = isNC ? '/api/nc' : (isQQ ? '/api/qq' : '/api');
  const r = await api(base + '/qr/generate');
  if (!r.png) { $('#qrStatus').textContent = r.message || '二维码获取失败，请检查网络'; return; }
  qrKey = r.key;
  $('#qrBox').innerHTML = '<img src="' + r.png + '" alt="登录二维码">';
  loginTimer = setInterval(async () => {
    if (altBusy) return;
    const p = await api(base + '/qr/poll?key=' + encodeURIComponent(qrKey));
    if (altBusy) return;
    $('#qrStatus').textContent = p.message || '';
    if (p.status === 'ok') {
      clearInterval(loginTimer); loginTimer = null;
      if (isNC) { await afterNcLogin(p.profile && p.profile.name); return; }
      if (isBili) { await afterBiliLogin(p.profile && p.profile.name); return; }
      await syncLoginUI();
      if (isQQ && window._qqExpired) {
        // 扫码回执说成功，但平台仍不认这组凭证：不报成功，直接摊开「浏览器登录 / 粘贴 Cookie」
        altBusy = false;
        $('#qrStatus').textContent = '扫码回执成功但登录凭证未生效，请重试，或改用下方「浏览器登录」/「粘贴 Cookie」';
        if (alt) alt.style.display = 'block';
        return;
      }
      toast('登录成功：' + ((p.profile && p.profile.name) || '用户'));
      setTimeout(() => $('#loginModal').classList.remove('show'), 900);
      if (isQQ && view === 'qq-fav') loadQqFolders();
    } else if (p.status === 'expired') {
      clearInterval(loginTimer); loginTimer = null;
      $('#qrStatus').textContent = '二维码已过期，点击刷新';
    } else if (p.status === 'risk') {
      // 8821：扫码被账号级风控拦截，继续轮询没有意义，直接引导到浏览器登录
      clearInterval(loginTimer); loginTimer = null;
      $('#qrStatus').textContent = '网易云风控拦截了扫码登录（8821），请改用下方「浏览器登录」';
      if (alt) alt.style.display = 'block';
    } else if (p.status === 'error') {
      // 扫码已确认但换凭证失败：停下轮询，直接把「粘贴 Cookie」摊开给用户，别让他卡在二维码上
      clearInterval(loginTimer); loginTimer = null;
      if (alt) alt.style.display = 'block';
      if ($('#pasteBox')) $('#pasteBox').style.display = 'block';
    }
  }, 1400);
}
/* 网易云登录兜底：真实浏览器登录 / 粘贴 Cookie */
let altBusy = false;

async function afterBiliLogin(name) {
  altBusy = false;
  try { await syncLoginUI(); } catch (e) {}
  try { toast('登录成功：' + (name || 'B 站用户')); } catch (e) {}
  $('#qrStatus').textContent = '登录成功';
  try { if (view === 'bili-fav') await loadFolders(); } catch (e) {}
  setTimeout(() => $('#loginModal').classList.remove('show'), 700);
}
async function biliBrowserLogin() {
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '已打开登录窗口，请在弹出的窗口里完成B 站登录（成功后会自动关闭）…';
  let r = null;
  try { r = await api('/api/browser-login'); } catch (e) { r = { ok: false, message: '请求失败：' + e.message }; }
  if (r && (r.ok || r.logged)) { await afterBiliLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || '未获取到登录凭证';
  try {
    const s = await api('/api/status');
    if (s && s.logged) await afterBiliLogin(s.profile && s.profile.name);
  } catch (e) {}
}
async function biliPasteCookie() {
  const raw = ($('#pasteCookie').value || '').trim();
  if (!raw) { $('#qrStatus').textContent = '请先粘贴 Cookie'; return; }
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '正在校验 Cookie…';
  let r = null;
  try { r = await api('/api/import-cookie?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  if (r && r.ok) { await afterBiliLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || 'Cookie 无效';
}

/* QQ 音乐兜底：直接粘贴浏览器 Cookie（扫码被风控或换凭证失败时用） */
async function qqPasteCookie() {
  const raw = ($('#pasteCookie').value || '').trim();
  if (!raw) { $('#qrStatus').textContent = '请先粘贴 Cookie'; return; }
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '正在校验 Cookie…';
  let r = null;
  try { r = await api('/api/qq/import-cookie?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  altBusy = false;
  if (r && r.ok) {
    await syncLoginUI();
    toast('登录成功：' + ((r.profile && r.profile.name) || 'QQ 音乐用户'));
    $('#qrStatus').textContent = '登录成功，可读 ' + (r.playlists || 0) + ' 个歌单';
    setTimeout(() => $('#loginModal').classList.remove('show'), 700);
    if (view === 'qq-fav') loadQqFolders();
    return;
  }
  $('#qrStatus').textContent = (r && r.message) || 'Cookie 无效';
}
async function afterQqLogin(name) {
  altBusy = false;
  try { await syncLoginUI(); } catch (e) {}
  try { toast('登录成功：' + (name || 'QQ 音乐用户')); } catch (e) {}
  $('#qrStatus').textContent = '登录成功';
  try { if (view === 'qq-fav') await loadQqFolders(); } catch (e) {}
  setTimeout(() => $('#loginModal').classList.remove('show'), 700);
}
async function qqBrowserLogin() {
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '已打开QQ 音乐登录窗口，请在弹出的窗口里完成登录（成功后会自动关闭）…';
  let r = null;
  try { r = await api('/api/qq/browser-login'); } catch (e) { r = { ok: false, message: '请求失败：' + e.message }; }
  if (r && (r.ok || r.logged)) { await afterQqLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || '未获取到登录凭证';
  try {
    const s = await api('/api/qq/status');
    if (s && s.logged && !s.expired) await afterQqLogin(s.profile && s.profile.name);
  } catch (e) {}
}
// 登录成功后的统一收尾：刷账号信息 → 提示 → 关弹窗 → 刷新页面数据
async function afterNcLogin(name) {
  altBusy = false;
  try { await syncLoginUI(); } catch (e) {}
  try { toast('登录成功：' + (name || '网易云用户')); } catch (e) {}
  $('#qrStatus').textContent = '登录成功';
  try { if (view === 'nc-fav') await loadNcFolders(); } catch (e) {}
  try { if (view === 'discover') await loadDiscover(); } catch (e) {}
  setTimeout(() => $('#loginModal').classList.remove('show'), 700);
}
async function neteaseBrowserLogin() {
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '已打开登录窗口，请在其中完成登录（登录成功后窗口会自动关闭）…';
  let r = null;
  try { r = await api('/api/nc/browser-login'); } catch (e) { r = { ok: false, message: '请求失败：' + e.message }; }
  if (r && (r.ok || r.logged)) { await afterNcLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || '未获取到登录凭证';
  // 即使返回失败，也核对一次真实状态（可能凭证已落地但响应丢了）
  try {
    const s = await api('/api/nc/status');
    if (s && s.logged) await afterNcLogin(s.profile && s.profile.name);
  } catch (e) {}
}
async function neteasePasteCookie() {
  const raw = ($('#pasteCookie').value || '').trim();
  if (!raw) { $('#qrStatus').textContent = '请先粘贴 Cookie'; return; }
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '正在校验 Cookie…';
  let r = null;
  try { r = await api('/api/nc/import-cookie?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  if (r && r.ok) { await afterNcLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || 'Cookie 无效';
}
function closeLogin() {
  $('#loginModal').classList.remove('show');
  clearInterval(loginTimer); loginTimer = null;
  altBusy = false;
  // 关掉弹窗后立刻回读登录态，避免“已经登录但界面还显示未登录”
  syncLoginUI().then(() => {
    if (view === 'nc-fav' && ncLogged) loadNcFolders().catch(() => {});
    if (view === 'bili-fav' && biliProfile) loadFolders().catch(() => {});
    renderCurrentViews();
  }).catch(() => {});
}
let ncLogged = false, ncProfile = null, biliProfile = null;
let qqLogged = false, qqProfile = null;
async function syncLoginUI() {
  const [b, n, q] = await Promise.all([api('/api/status'), api('/api/nc/status'), api('/api/qq/status')]);
  biliProfile = b && b.profile; ncLogged = !!(n && n.logged); ncProfile = n && n.profile;
  qqLogged = !!(q && q.logged); qqProfile = q && q.profile;
  const qqExpired = !!(q && q.expired);   // 本地有 cookie 但平台不认（登录已过期）
  window._qqExpired = qqExpired;
  const active = source === 'netease' ? ncProfile : (source === 'qq' ? qqProfile : biliProfile);
  /* 侧栏胶囊显示当前音源的账号；没登录就显示「登录」。QQ 登录过期时直接写出来，
   * 不然用户会以为「已登录怎么搜不到歌单」。 */
  let loginTxt = active && active.name ? String(active.name).slice(0, 10) : '登录';
  if (source === 'qq' && qqExpired) loginTxt = '登录已过期';
  $('#loginText').textContent = loginTxt;
  try {
    const logged = [];
    if (biliProfile && biliProfile.name) logged.push('B 站');
    if (ncLogged) logged.push('网易云');
    if (qqLogged && qqExpired) logged.push('QQ 音乐（登录已过期）');
    else if (qqLogged) logged.push('QQ 音乐');
    $('#btnLogin').title = logged.length
      ? ('已登录：' + logged.join(' / ') + '（点击管理）')
      : '点击登录各音源';
  } catch (e) { }
  $('#settingLogin').textContent = biliProfile ? ('已登录：' + biliProfile.name + (biliProfile.vip ? '（大会员）' : '')) : '未登录，登录后可使用更高音质';
  $('#settingLoginBtn').textContent = biliProfile ? '退出登录' : '扫码登录';
  $('#ncSettingLogin').textContent = ncLogged ? ('已登录：' + (ncProfile && ncProfile.name) + (ncProfile && ncProfile.vip ? '（会员）' : '')) : '未登录，登录后可读歌单与无损音质';
  $('#ncSettingLoginBtn').textContent = ncLogged ? '退出登录' : '扫码登录';
  const qqSet = $('#qqSettingLogin');
  if (qqSet) {
    if (qqExpired) qqSet.textContent = '已登录，但已过期，请重新登录';
    else qqSet.textContent = qqLogged ? ('已登录：' + ((qqProfile && qqProfile.name) || 'QQ 音乐')) : '未登录 · 登录后可读取你的QQ 音乐歌单并播放';
  }
  const qqBtn = $('#qqSettingLoginBtn');
  if (qqBtn) {
    if (qqExpired) qqBtn.textContent = '重新登录';
    else qqBtn.textContent = qqLogged ? '退出登录' : '扫码登录';
  }
}

/* ---------- QQ 音乐歌单 ---------- */
async function loadQqFolders() {
  const grid = $('#qqFolderGrid');
  if (!grid) return;
  grid.innerHTML = '<div class="loading">正在读取QQ 音乐歌单…</div>';
  const r = await api('/api/qq/playlists');
  if (r.code !== 0) {
    grid.innerHTML = '<div class="empty">' + esc(r.message || '请先扫码登录QQ 音乐') +
      '<br><button class="btn" id="qqFavLogin">扫码登录QQ 音乐</button></div>';
    const b = $('#qqFavLogin');
    if (b) b.onclick = () => openLogin('qq');
    $('#qqFavSub').textContent = '登录后读取你账号下的歌单';
    return;
  }
  window._qqFolders = r.list || [];
  const favN = window._qqFolders.filter(x => x.kind === 'fav').length;
  const ownN = window._qqFolders.length - favN;
  /* 「收藏 0 个」要把话说全：用户会以为程序漏了他的收藏，
   * 实际多是这个 QQ 号在网页端确实没有收藏的歌单（账号里只有自建清单一类）。
   * 所以这里把两个来源的数字都报出来，让用户能自己判断是"真没有"还是"读失败"。 */
  $('#qqFavSub').textContent = r.list.length
    ? ('共 ' + r.list.length + ' 个歌单（自建 ' + ownN + ' / 收藏 ' + favN + '）'
      + ' · 点开查看全部歌曲（会员/付费曲目可能无法播放）')
    : '账号下没有歌单';
  if (!r.list.length) { grid.innerHTML = '<div class="empty">这个账号下还没有歌单</div>'; return; }
  const order = { default: 0, own: 1, fav: 2 };
  const sorted = window._qqFolders.slice().sort((a, b) =>
    (order[a.kind] == null ? 1 : order[a.kind]) - (order[b.kind] == null ? 1 : order[b.kind]));
  // 没有封面的歌单（收藏的歌单常见）：用内联 SVG 占位，避免 img 高度塌陷把文字顶上去
  const PH = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'>" +
    "<rect width='240' height='240' fill='#241c17'/>" +
    "<circle cx='120' cy='120' r='46' fill='none' stroke='#5b4a3f' stroke-width='9'/>" +
    "<circle cx='120' cy='120' r='10' fill='#5b4a3f'/></svg>");
  const card = f =>
    '<div class="folder-card" data-qqid="' + esc(f.id) + '">' +
    '<img src="' + (f.cover ? esc(pic(f.cover)) : PH) + '" onerror="this.src=\'' + PH + '\'">' +
    '<div class="fc-body"><b>' + esc(f.name) + '</b><div class="sub">' + (f.count || 0) + ' 首' +
    (f.creator ? ' · ' + esc(f.creator) : '') + '</div></div></div>';
  const ownList = sorted.filter(f => f.kind !== 'fav');
  const favList = sorted.filter(f => f.kind === 'fav');
  let html = '';
  if (ownList.length) html += '<div class="folder-group">我创建的歌单</div>' + ownList.map(card).join('');
  if (favList.length) html += '<div class="folder-group">我收藏的歌单</div>' + favList.map(card).join('');
  grid.innerHTML = html;
}
async function openQqPlaylist(id, fallback) {
  const f = (window._qqFolders || []).find(x => String(x.id) === String(id)) || fallback || { id, name: 'QQ 音乐歌单', cover: '', count: 0 };
  pdState = { kind: 'qq', id: String(id), name: f.name, cover: f.cover, count: f.count || 0, creator: 'QQ 音乐', desc: '', play: null, list: [] };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/qq/playlist?id=' + encodeURIComponent(id));
  if (pdState.id !== String(id)) return;
  pdState.list = r.list || [];
  if (r.name) pdState.name = r.name;
  if (!pdState.cover && r.cover) pdState.cover = r.cover;
  if (r.desc) pdState.desc = r.desc;
  if (r.total) pdState.count = r.total;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌单还没有歌曲');
}

async function loadNcFolders() {
  const grid = $('#ncFolderGrid');
  const r = await api('/api/nc/user-playlists');
  if (r.code !== 0) { grid.innerHTML = '<div class="empty">' + esc(r.message || '请先登录网易云') + '</div>'; return; }
  window._ncFolders = r.list || [];
  $('#ncFavSub').textContent = r.list.length ? '点开歌单查看详情与全部歌曲' : '账号下没有歌单';
  grid.innerHTML = r.list.map(f =>
    '<div class="folder-card" data-ncid="' + esc(f.id) + '"><img src="' + esc(pic(f.cover)) + '" onerror="this.style.opacity=0"><div class="fc-body"><b>' + esc(f.name) + '</b><div class="sub">' + f.count + ' 首</div></div></div>').join('');
}
async function loadFolders() {
  const grid = $('#folderGrid');
  const r = await api('/api/fav/folders');
  if (r.code !== 0) { grid.innerHTML = '<div class="empty">' + esc(r.message || '请先扫码登录B 站') + '</div>'; return; }
  window._biliFolders = r.list || [];
  $('#favSub').textContent = r.list.length ? '点开收藏夹查看详情与全部视频' : '账号下没有自建收藏夹';
  grid.innerHTML = r.list.map(f =>
    '<div class="folder-card" data-id="' + esc(f.id) + '"><img src="' + esc(pic(f.cover)) + '" onerror="this.style.opacity=0"><div class="fc-body"><b>' + esc(f.name) + '</b><div class="sub">' + f.count + ' 个视频</div></div></div>').join('');
}

/* ---------- 歌单详情（二级页面） ---------- */
const PD_KIND = { nc: '网易云歌单', bili: 'B 站收藏夹', local: '本机歌单', artist: '歌手', catalog: '曲库歌单' };
function renderPdHead() {
  const s = pdState;
  const img = $('#pdCover');
  if (s.cover) { img.style.opacity = '1'; img.src = pic(s.cover); } else { img.removeAttribute('src'); img.style.opacity = '0'; }
  $('#pdKind').textContent = PD_KIND[s.kind] || '歌单';
  $('#pdName').textContent = s.name || '未命名歌单';
  const bits = [];
  // 显示实际已加载的歌曲数；还没加载完时才退回歌单标称总数，
  // 避免出现"标称 90 首、实际只显示 20 首"这种对不上的情况（用户反馈过）。
  const loaded = (s.list && s.list.length) || 0;
  const n = loaded || s.count || 0;
  bits.push(n + ' 首');
  if (loaded && s.count && loaded < s.count) bits.push('（歌单标称 ' + s.count + ' 首）');
  if (s.creator) bits.push(s.creator);
  if (s.play != null && s.play > 0) bits.push(fmtNum(s.play) + ' 次播放');
  $('#pdSub').textContent = bits.join(' · ');
  const d = String(s.desc || '').replace(/\s*\n+\s*/g, ' ').trim();
  const desc = $('#pdDesc');
  desc.textContent = d.length > 140 ? d.slice(0, 140) + '…' : d;
  desc.style.display = d ? '' : 'none';
  $('#pdPlayAll').disabled = !(s.list && s.list.length);
  $('#pdShuffle').disabled = !(s.list && s.list.length);
}
async function openNcPlaylist(id, fallback) {
  const f = (window._ncFolders || []).find(x => String(x.id) === String(id)) || fallback || { id, name: '歌单', cover: '', count: 0 };
  pdState = { kind: 'nc', id: String(id), name: f.name, cover: f.cover, count: f.count || 0, creator: '', desc: '', play: null, list: [] };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/nc/playlist?id=' + encodeURIComponent(id));
  if (pdState.id !== String(id)) return;   // 期间已切到别的歌单
  pdState.list = r.list || [];
  if (r.name) pdState.name = r.name;
  if (!pdState.cover && r.cover) pdState.cover = r.cover;
  if (r.creator) pdState.creator = r.creator;
  if (r.description) pdState.desc = r.description;
  if (r.playCount) pdState.play = r.playCount;
  if (r.trackCount) pdState.count = r.trackCount;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌单还没有歌曲');
}
async function openBiliFav(id, fallback) {
  const f = (window._biliFolders || []).find(x => String(x.id) === String(id)) || fallback || { id, name: '收藏夹', cover: '', count: 0 };
  pdState = { kind: 'bili', id: String(id), name: f.name, cover: f.cover, count: f.count || 0, creator: 'B 站收藏夹', desc: '', play: null, list: [] };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/fav/songs?media_id=' + encodeURIComponent(id));
  if (pdState.id !== String(id)) return;
  pdState.list = r.list || [];
  if (r.title && !f.name) pdState.name = r.title;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '收藏夹为空');
}
function openLocalPlaylist(p) {
  if (!p) return;
  const songs = (p.songs || []).slice();
  pdState = {
    kind: 'local', id: p.id, name: p.name,
    cover: (songs[0] && songs[0].pic) || '', count: songs.length,
    creator: '本机歌单', desc: '', play: null, list: songs
  };
  go('pl-detail');
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, '这个歌单还没有歌曲');
}
/* 曲库歌单 / 榜单详情：数据来自本地曲库（免登录快照），播放自动匹配B 站音源 */
/* 排行榜（曲库榜单）追加「网易云 + QQ」的免费榜单歌：
 * 榜单接口本身免登录（登录失效/没登录也能拉到歌），登录失效只影响能不能原平台播放
 * （放不了会自动换源到 B 站）。拉取失败/为空就什么都不做 —— 榜单始终以曲库快照打底，不会空。
 * 返回 Promise<Array>：成功返回外部来源的歌，失败返回 []。 */
const CHART_EXTRA_MAP = {
  '热歌榜': { qq: 26, nc: 3778678 },
  '新歌榜': { qq: 27, nc: 3779629 },
  '飙升榜': { qq: 62, nc: 19723756 },
  // 其他曲库榜（原创榜/潮流风向榜/网络热歌榜/国风榜/中文说唱榜/ACG 榜）没有同名对外榜 → 用热歌榜补
  '原创榜': { qq: 26, nc: 3778678 },
  '潮流风向榜': { qq: 26, nc: 3778678 },
  '网络热歌榜': { qq: 26, nc: 3778678 },
  '国风榜': { qq: 26, nc: 3778678 },
  '中文说唱榜': { qq: 26, nc: 3778678 },
  'ACG 榜': { qq: 26, nc: 3778678 },
  'ACG榜': { qq: 26, nc: 3778678 }
};
/* 每个榜单的目标配比（QQ 和网易云占大头，曲库占一小部分）：
 *   QQ 30 + 网易云 30 = 60 首（75%），曲库 20 首（25%），合计 80 首。
 *   QQ 榜只有 50 首，所以取 30；网易云榜 100 首，取 30。
 *   某源取不够（接口挂/没数据）→ 其它源补齐，最后才用曲库补齐，榜单绝不空。 */
const CHART_TARGET = { qq: 30, nc: 30, catalog: 20, total: 80 };
/* 歌名+歌手 归一化 key（跨平台判「同一首歌」用：曲库歌是 cat- 前缀、网易云是 nc- 前缀，
 * 两边 id 不同但其实是同一首，只按 id 去重会把同一首歌重复放进来） */
function chartSongKey(x) {
  const t = String((x && x.title) || '').toLowerCase().replace(/[\s（）()【】\[\]·・\-—~!！?？'"“”‘’,，。、:：]/g, '');
  const a = String((x && x.author) || '').toLowerCase().replace(/[\s/&、，,]/g, '');
  return t + '|' + a;
}
/* 从源列 arr 里挑歌：跳过 id 重复 + 歌名/歌手同歌的（seenIds/seenKeys 会被原地更新），最多 maxN 首 */
function takeChartSongs(arr, src, maxN, seenIds, seenKeys, out) {
  let n = 0;
  for (const x of (arr || [])) {
    if (n >= maxN) break;
    if (!x || !x.id || seenIds.has(x.id)) continue;
    const k = chartSongKey(x);
    if (k.length > 2 && seenKeys.has(k)) continue;
    seenIds.add(x.id); if (k.length > 2) seenKeys.add(k);
    out.push(Object.assign({}, x, { _chartSrc: src }));
    n++;
  }
  return n;
}
/* 拉某个曲库榜对应的 QQ/网易云榜歌（免登录接口），返回 { qq:[], nc:[] }（已互相去重，但未与曲库去重） */
async function fetchChartPools(chartName) {
  const empty = { qq: [], nc: [] };
  try {
    const m = CHART_EXTRA_MAP[String(chartName || '').trim()];
    if (!m) return empty;
    const [qqR, ncR] = await Promise.all([
      fetchSafe(() => api('/api/qq/toplist?id=' + m.qq + '&n=50')),
      fetchSafe(() => api('/api/nc/toplist?id=' + m.nc)),
    ]);
    const qqL = ((qqR && qqR.list) || []).filter(x => x && x.id);
    const ncL = ((ncR && (ncR.list || ncR.songs)) || []).filter(x => x && x.id);
    // QQ 与网易云互相去重（同一个 id 或同名同歌手只留一次）
    const seenIds = new Set(), seenKeys = new Set();
    const qq = [], nc = [];
    takeChartSongs(qqL, 'qq', qqL.length, seenIds, seenKeys, qq);
    takeChartSongs(ncL, 'nc', ncL.length, seenIds, seenKeys, nc);
    return { qq, nc };
  } catch (e) { return empty; }
}
/* 按配比拼榜单：QQ 30 + 网易云 30（交替）+ 曲库 20。任何一路不够由其它来源补，最后才用曲库补。
 * target 可传（例如发现页「榜单歌曲」三个小列表只要 20 首）。 */
function composeChartList(pools, catalogList, target) {
  const T = target || CHART_TARGET;
  const qqPool = (pools && pools.qq) || [];
  const ncPool = (pools && pools.nc) || [];
  const catPool = (catalogList || []).filter(x => x && x.id);
  const seenIds = new Set(), seenKeys = new Set();
  const qq = [], nc = [], cat = [];
  // 先取 QQ、网易云（互相去重），再取曲库（与前面去重）
  takeChartSongs(qqPool, 'qq', T.qq, seenIds, seenKeys, qq);
  takeChartSongs(ncPool, 'nc', T.nc, seenIds, seenKeys, nc);
  takeChartSongs(catPool, 'catalog', T.catalog, seenIds, seenKeys, cat);
  // 还不够总数 → 放宽各源上限再补（还是先 QQ/网易云，再曲库）
  let total = qq.length + nc.length + cat.length;
  if (total < T.total) {
    if (qq.length < qqPool.length) total += takeChartSongs(qqPool, 'qq', T.total - total, seenIds, seenKeys, qq);
    if (total < T.total) total += takeChartSongs(ncPool, 'nc', T.total - total, seenIds, seenKeys, nc);
    if (total < T.total) total += takeChartSongs(catPool, 'catalog', T.total - total, seenIds, seenKeys, cat);
  }
  // 混排：QQ/网易云交替在前，每 5 首里插 1 首曲库（保证「QQ/网易云占大头」而不是全挤前面）
  const out = [];
  let qi = 0, ni = 0, ci = 0;
  while (out.length < T.total && (qi < qq.length || ni < nc.length || ci < cat.length)) {
    const step = out.length;
    const wantCatalog = (step % 5 === 4) && ci < cat.length;
    if (wantCatalog) { out.push(cat[ci++]); continue; }
    if (qi < qq.length) out.push(qq[qi++]);
    if (ni < nc.length) out.push(nc[ni++]);
    if (qi >= qq.length && ni >= nc.length && ci < cat.length) out.push(cat[ci++]);
  }
  return out;
}
/* 发现页「榜单歌曲」三个小列表（热歌榜/新歌榜/飙升榜）的配比：每列 20 首，
 * QQ 8 + 网易云 8（大头 80%）+ 曲库 4。 */
const DISC_PANE_TARGET = { qq: 8, nc: 8, catalog: 4, total: 20 };

async function openCatalogPlaylist(id, fallback) {
  const f = fallback || {};
  pdState = {
    kind: 'catalog', id: String(id), name: f.name || '曲库歌单', cover: f.cover || '',
    count: f.count || 0, creator: f.creator || '曲库编辑', desc: f.desc || '', play: null, list: []
  };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/catalog/playlist?id=' + encodeURIComponent(id))
    .catch(e => ({ code: -1, message: '加载失败：' + (e.message || ''), list: [] }));
  if (String(pdState.id) !== String(id)) return;   // 期间已切到别的歌单
  const baseList = r.list || [];
  pdState.list = baseList;
  if (r.name) pdState.name = r.name;
  if (r.cover) pdState.cover = r.cover;
  if (r.desc) pdState.desc = r.desc;
  if (r.creator) pdState.creator = r.creator;
  if (r.total || r.count) pdState.count = r.total || r.count;
  renderPdHead();
  if (!baseList.length) { renderSimple($('#pdList'), baseList, r.message || '这个歌单还没有歌曲'); return; }

  /* 曲库榜单（有同名 QQ/网易云榜）→ 按配比重组：QQ 30 + 网易云 30（大头）+ 曲库 20。
   * QQ/网易云 都是免登录免费接口，拉不到（登录失效/接口挂）就退回纯曲库榜，榜单不会空。 */
  const isChart = (window._charts || []).some(c => String(c.id) === String(id))
    || /^pl-(hot|new|rising|original|trend|web-hot|guofeng-chart|rap|acg)$/.test(String(id));
  if (isChart) {
    const pools = await fetchChartPools(r.name || pdState.name || f.name);
    const composed = composeChartList(pools, baseList);
    if (String(pdState.id) !== String(id)) return;   // 等接口的时候用户切走了
    if (composed.length) {
      pdState.list = composed;
      renderPdHead();
    }
  }
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌单还没有歌曲');
}
/* ---------- 版本显示与更新检查（GitHub Releases）---------- */
let _appVersion = '';
/* 默认更新源：打包时写死，用户可在设置页覆盖。
 * 两个源都配了：
 *   - Gitee（国内直连快，优先用它）
 *   - GitHub（Gitee 挂了/没发版时兜底）
 * 引擎侧认识「gitee:owner/repo」前缀，GitHub 不带前缀。
 * 检查更新时先查 Gitee，查不到（网络失败/没有 Release）再查 GitHub。 */
const DEFAULT_UPDATE_REPO = 'gitee:sunguangzhong/orange-music-pc';
const FALLBACK_UPDATE_REPO = 'huazhuangwuhui/orange-music';
function verCompare(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 4; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y ? 1 : -1; }
  return 0;
}
let _updatePollTimer = null;
let _newTag = '';          // 检查到的新版本号
let _autoInstallPending = false;
let _updateFlowActive = false;   // 只有用户点了「更新」才为 true
function currentRepo() { return (library.settings.updateRepo || DEFAULT_UPDATE_REPO || '').trim(); }
function currentRepoValid() { return /^(gitee:)?[\w.-]+\/[\w.-]+$/i.test(currentRepo()); }
function setVersionLine(text) { const vi = $('#versionInfo'); if (vi) vi.textContent = text; }
function baseVersionLine() { return '当前版本 ' + (_appVersion || '未知'); }

/* 界面状态机：
 *   idle        → 只显示「检查更新」
 *   has-update  → 显示「更新」（点了才开始下载并自动安装）
 *   downloading → 「更新」置为"更新中…"且禁用
 *   error       → 「更新」变成"重试"
 */
function setUpdatingUI(stage) {
  const chk = $('#checkUpdateBtn'), now = $('#updateNowBtn');
  if (!chk || !now) return;
  if (stage === 'idle') {
    chk.style.display = ''; chk.disabled = false;
    now.style.display = 'none'; now.disabled = false;
    _newTag = '';
  } else if (stage === 'has-update') {
    chk.style.display = ''; chk.disabled = false;
    now.style.display = ''; now.disabled = false; now.textContent = '更新';
  } else if (stage === 'downloading') {
    chk.disabled = true;
    now.style.display = ''; now.disabled = true; now.textContent = '更新中…';
  } else if (stage === 'error') {
    chk.disabled = false;
    now.style.display = ''; now.disabled = false; now.textContent = '重试';
  }
}
function renderUpdateState(s) {
  const prog = $('#updateProgress');
  if (!s || s.status === 'idle') { if (prog) prog.style.display = 'none'; return; }
  if (prog) {
    prog.style.display = '';
    if (s.status === 'downloading') {
      const mb = s.total ? (s.received / 1048576).toFixed(1) + ' / ' + (s.total / 1048576).toFixed(1) + ' MB' : '';
      prog.textContent = (s.message || '下载中') + ' ' + (s.progress || 0) + '%' + (mb ? ' · ' + mb : '');
    } else if (s.status === 'ready') {
      // 只有"用户主动点了更新"这一轮才自动安装；
      // 启动时读到的历史 ready 状态一律不触发，否则每次开应用都会弹出安装窗口
      if (_updateFlowActive) {
        prog.textContent = '下载完成，2 秒后自动安装并重启…';
        if (!_autoInstallPending) { _autoInstallPending = true; setTimeout(autoInstall, 2000); }
      } else {
        prog.style.display = 'none';
      }
    } else if (s.status === 'error') {
      prog.textContent = '下载失败：' + (s.message || '未知错误');
      setUpdatingUI('error');
      _autoInstallPending = false;
    }
  }
}
async function pollUpdateProgress() {
  const r = await api('/api/update/progress');
  if (!r || !r.state) return;
  const s = r.state;
  // 守卫：状态残留（上次下载被中断）+ 已经是最新版本 = 不要再显示下载进度
  if (s.status === 'downloading' && !_newTag) {
    const vi = $('#versionInfo');
    const settled = vi && /已是最新版本/.test(vi.textContent || '');
    if (settled) {
      if (_updatePollTimer) { clearTimeout(_updatePollTimer); _updatePollTimer = null; }
      const prog = $('#updateProgress');
      if (prog) { prog.style.display = 'none'; prog.textContent = ''; }
      return;
    }
  }
  renderUpdateState(s);
  if (s.status === 'downloading') {
    if (_updatePollTimer) clearTimeout(_updatePollTimer);
    _updatePollTimer = setTimeout(pollUpdateProgress, 600);
  } else if (_updatePollTimer) { clearTimeout(_updatePollTimer); _updatePollTimer = null; }
}
/* 自动安装：把路径交给宿主打开（会弹 Windows UAC 确认，无法跳过），随后退出自身让安装包接管 */
async function autoInstall() {
  const r = await api('/api/update/install');
  const prog = $('#updateProgress');
  if (!r || !r.ok) {
    if (prog) prog.textContent = '安装失败：' + ((r && r.message) || '找不到已下载的安装包');
    _autoInstallPending = false; setUpdatingUI('error');
    return;
  }
  if (prog) prog.textContent = '正在安装，请在 Windows 弹窗中点击「是」…';
  // 安装包已交给系统，清掉下载状态：否则重启后又会读到 ready 并再弹一次安装窗口
  try { await api('/api/update/reset'); } catch (e) {}
  _updateFlowActive = false;
  if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage({ type: 'openLocal', path: r.file });
  else window.open('file:///' + r.file.replace(/\\/g, '/'));
  // 安装包弹出后本进程继续跑会锁文件，延迟关闭自己
  setTimeout(() => {
    if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage({ type: 'quitApp' });
  }, 1200);
}
async function doUpdate() {
  /* 用检查阶段实际命中的那个仓库：检查可能走 Gitee、回退走 GitHub，
   * 下载必须跟检查同一个源，否则会去没有那个版本的仓库下载。 */
  const repo = window._updateRepoInUse || currentRepo();
  if (!/^(gitee:)?[\w.-]+\/[\w.-]+$/i.test(repo)) return;
  _updateFlowActive = true;          // 标记"这是用户主动更新"，允许下载完成后续自动安装
  setUpdatingUI('downloading');
  _autoInstallPending = false;
  const prog = $('#updateProgress');
  if (prog) { prog.style.display = ''; prog.textContent = '准备下载…'; }
  await api('/api/update/download?repo=' + encodeURIComponent(repo));
  pollUpdateProgress();
}
async function initUpdateUI() {
  const btn = $('#checkUpdateBtn');
  if (btn) btn.onclick = checkForUpdate;
  const now = $('#updateNowBtn');
  if (now) now.onclick = doUpdate;
  setUpdatingUI('idle');
  try {
    const v = await api('/api/version');
    _appVersion = v.version || '';
    setVersionLine(baseVersionLine());
    const sv = $('#sideVersion');
    if (sv) sv.textContent = 'v' + (_appVersion || '未知');
  } catch (e) {}
  // 上次下载已就绪（用户可能中途关掉了客户端）→ 直接续上自动安装
  pollUpdateProgress();
  // 启动静默检查：发现新版就把按钮换成「更新」，不自动下载；
  // 已是最新就明确写出「已是最新版本」，避免挂着一个残留的下载进度让人误解
  if (currentRepoValid()) {
    /* 静默检查与手动检查走同一套双源回退（Gitee 优先 → GitHub 兜底） */
    (async () => {
      const primary = currentRepo();
      const isCustom = !!(library.settings.updateRepo || '').trim();
      const cands = isCustom ? [primary] : [primary, FALLBACK_UPDATE_REPO];
      let r = null, used = primary;
      for (const repo of cands) {
        if (!repo) continue;
        const x = await api('/api/update/check?repo=' + encodeURIComponent(repo)).catch(() => null);
        if (x && x.ok) { r = x; used = repo; break; }
      }
      if (!r) return;
      window._updateRepoInUse = used;
      if (r.tag && verCompare(r.tag, _appVersion) > 0) {
        _newTag = String(r.tag).replace(/^v/i, '');
        setVersionLine(baseVersionLine() + ' · 发现新版本 ' + _newTag);
        setUpdatingUI('has-update');
      } else {
        setVersionLine(baseVersionLine() + ' · 已是最新版本');
        const prog = $('#updateProgress');
        if (prog) { prog.style.display = 'none'; prog.textContent = ''; }
        if (_updatePollTimer) { clearTimeout(_updatePollTimer); _updatePollTimer = null; }
      }
    })();
  }
}
async function checkForUpdate() {
  if (!currentRepoValid()) return;
  const chk = $('#checkUpdateBtn');
  if (chk) { chk.disabled = true; chk.textContent = '检查中…'; }
  setVersionLine(baseVersionLine() + ' · 正在检查更新…');

  /* 先 Gitee 再 GitHub：Gitee 国内直连快，是首选；
   * 失败（没 Release / 网络不通）就自动回退到 GitHub，两个都失败才报错。
   * 用户自己改了 updateRepo 时只查他填的那个，不偷偷换别的源。 */
  const primary = currentRepo();
  const isCustom = !!(library.settings.updateRepo || '').trim();
  const candidates = isCustom ? [primary] : [primary, FALLBACK_UPDATE_REPO];

  let r = null, lastMsg = '', usedRepo = primary;
  for (const repo of candidates) {
    if (!repo) continue;
    const x = await api('/api/update/check?repo=' + encodeURIComponent(repo)).catch(() => null);
    if (x && x.ok) { r = x; usedRepo = repo; break; }
    lastMsg = (x && x.message) || '网络异常';
  }

  if (chk) { chk.disabled = false; chk.textContent = '检查更新'; }
  if (!r) {
    setVersionLine(baseVersionLine() + ' · 检查失败：' + lastMsg);
    setUpdatingUI('idle');
    return;
  }
  /* 记下这次查出结果的源：下载时要用同一个仓库，否则会出现"检查到 GitHub 有新版本，
   * 下载却去 Gitee 找"的错配。 */
  window._updateRepoInUse = usedRepo;
  if (verCompare(r.tag, _appVersion) > 0) {
    _newTag = String(r.tag).replace(/^v/i, '');
    setVersionLine(baseVersionLine() + ' · 发现新版本 ' + _newTag);
    setUpdatingUI('has-update');
  } else {
    setVersionLine(baseVersionLine() + ' · 已是最新版本');
    setUpdatingUI('idle');
  }
}

/* ---------- 全局快捷键（设置页录制 → 外壳 RegisterHotKey） ----------
 * 配置存在 library.settings.hotkeys：{ enabled, playPause, prev, next }。
 * 键名用 KeyboardEvent.code 的原生名（Ctrl+Alt+Space / Ctrl+Alt+ArrowLeft …），存盘全 ASCII，
 * C# 的 HotkeyManager 按同一套名字解析成 VK；显示时再由 hkLabel 翻成中文。
 * 注册由外壳负责：改键后 postToShell({type:'hotkeys'}) 立刻生效，结果经 window.__hotkeyResult 回执。 */
const HK_DEFAULTS = { enabled: true, playPause: 'Ctrl+Alt+Space', prev: 'Ctrl+Alt+ArrowLeft', next: 'Ctrl+Alt+ArrowRight' };
const HK_ACTIONS = [
  { key: 'playPause', el: '#hkPlayPause', name: '播放 / 暂停' },
  { key: 'prev', el: '#hkPrev', name: '上一首' },
  { key: 'next', el: '#hkNext', name: '下一首' }
];
const HK_KEY_LABEL = {
  Space: '空格', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  Enter: '回车', Tab: 'Tab', Backspace: '退格', Delete: 'Del', Insert: 'Ins',
  Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`',
  NumpadAdd: '小键盘+', NumpadSubtract: '小键盘-', NumpadMultiply: '小键盘*',
  NumpadDivide: '小键盘/', NumpadDecimal: '小键盘.', NumpadEnter: '小键盘回车'
};
const HK_NAMED = new Set(['Space', 'Tab', 'Enter', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote',
  'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal', 'NumpadEnter']);
let hkCapturing = null;   // 正在录制的动作 key（null = 没在录制）
/* 应用内录制时由外壳的低级键盘钩子送键（见 window.__hotkeyCapture）：
 * Ctrl+Space 会被系统输入法吞掉、网页原生 keydown 根本收不到（实测 keys=[]），
 * 所以录制期间忽略原生 keydown，只认外壳送来的 {code, ctrlKey, altKey, shiftKey, metaKey}。 */
let hkHostCapture = false;

function hotkeyCfg() {
  const h = (library.settings && library.settings.hotkeys) || {};
  return {
    enabled: h.enabled !== false,
    playPause: typeof h.playPause === 'string' ? h.playPause : HK_DEFAULTS.playPause,
    prev: typeof h.prev === 'string' ? h.prev : HK_DEFAULTS.prev,
    next: typeof h.next === 'string' ? h.next : HK_DEFAULTS.next
  };
}
function hkKeyLabel(tok) {
  if (/^Key[A-Z]$/.test(tok)) return tok.slice(3);
  if (/^Digit[0-9]$/.test(tok)) return tok.slice(5);
  if (/^Numpad[0-9]$/.test(tok)) return '小键盘' + tok.slice(6);
  return HK_KEY_LABEL[tok] || tok;
}
function hkLabel(binding) {
  if (!binding) return '未设置';
  return String(binding).split('+').map(t => hkKeyLabel(t)).join(' + ');
}
/* 与 C# HotkeyManager.TryKeyVk 支持的键名保持一致 */
function hkSupportedCode(code) {
  if (/^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-9]|2[0-4])|Numpad[0-9])$/.test(code)) return true;
  return HK_NAMED.has(code);
}
function hkPostConfig() {
  const c = hotkeyCfg();
  // 不带 capture/suspend 的消息 = 外壳卸掉录制钩子并按这份配置（重新）注册全局热键
  postToShell({ type: 'hotkeys', enabled: c.enabled, playPause: c.playPause, prev: c.prev, next: c.next });
}
function hkPost() {
  saveLibraryNow();
  hkPostConfig();
}
/* 开始/切换录制：外壳先注销全局热键（否则按到已注册的组合会被抢走），再装键盘钩子 */
function hkStartCapture(key) {
  hkCapturing = key;
  hkHostCapture = hasWebView();
  if (hkHostCapture) postToShell({ type: 'hotkeys', capture: true, suspend: true });
  renderHotkeys();
}
/* 取消录制（Esc / 点别处 / 失焦 / 超时）：恢复全局热键，不改配置 */
function hkEndCapture() {
  if (!hkCapturing) return;
  hkCapturing = null;
  hkHostCapture = false;
  renderHotkeys();
  hkPostConfig();
}
function saveHotkeyCfg(patch) {
  const c = Object.assign(hotkeyCfg(), patch);
  library.settings.hotkeys = c;
  return c;
}
function renderHotkeys() {
  const c = hotkeyCfg();
  const en = $('#hotkeyEnabled');
  if (en) en.checked = c.enabled;
  HK_ACTIONS.forEach(a => {
    const btn = $(a.el);
    if (!btn) return;
    const cap = hkCapturing === a.key;
    btn.classList.toggle('capturing', cap);
    btn.classList.toggle('empty', !cap && !c[a.key]);
    btn.classList.toggle('off', !cap && !c.enabled);
    btn.textContent = cap ? '请按下组合键…' : hkLabel(c[a.key]);
  });
}
window.__hotkeyResult = function (res) {
  try {
    if (!res) return;
    const failed = res.failed || [];
    if (failed.length) {
      const names = { playpause: '播放 / 暂停', prev: '上一首', next: '下一首' };
      const why = f => f.code === 1409 ? '已被其他程序占用'
        : (f.code === 0 ? '系统不认识这个按键' : '注册失败（错误 ' + f.code + '）');
      toast('快捷键没生效：' + failed.map(f => names[f.action] + ' ' + why(f)).join('；'));
    }
    // 全部成功不弹：改键/开关时调用方已提示，重复弹会盖掉上一条
  } catch (e) {}
};
function bindHotkeys() {
  const en = $('#hotkeyEnabled');
  if (!en && !$('#hkPlayPause')) return;
  if (en) en.onchange = () => {
    const c = saveHotkeyCfg({ enabled: en.checked });
    renderHotkeys();
    hkPost();
    toast(c.enabled ? '全局快捷键已开启' : '全局快捷键已关闭');
  };
  const reset = $('#hkReset');
  if (reset) reset.onclick = () => {
    saveHotkeyCfg({ enabled: true, playPause: HK_DEFAULTS.playPause, prev: HK_DEFAULTS.prev, next: HK_DEFAULTS.next });
    hkCapturing = null;
    hkHostCapture = false;
    renderHotkeys();
    hkPost();
    toast('已恢复默认快捷键');
  };
  HK_ACTIONS.forEach(a => {
    const btn = $(a.el);
    if (!btn) return;
    btn.onclick = () => {
      if (!hasWebView()) { toast('全局快捷键需要在应用里使用'); return; }
      if (hkCapturing === a.key) { hkEndCapture(); return; }
      hkStartCapture(a.key);
    };
  });
  // 点录制按钮以外的地方：取消录制
  document.addEventListener('mousedown', e => {
    if (!hkCapturing) return;
    const t = e.target;
    if (t && t.closest && t.closest('.hk-btn')) return;
    hkEndCapture();
  }, true);
  // 窗口失焦 / 页面卸载：取消录制，别让外壳的键盘钩子和「热键暂停」状态留着
  window.addEventListener('blur', () => { if (hkCapturing) hkEndCapture(); });
  window.addEventListener('pagehide', () => { if (hkCapturing) hkEndCapture(); });
  // 应用内：外壳低级键盘钩子送来的按键（Ctrl+Space 被输入法吞掉时也能录）
  window.__hotkeyCapture = function (ev) { if (hkCapturing && ev) hkApplyKey(ev); };
  // 普通浏览器兜底（没有外壳）：直接用原生按键事件
  window.addEventListener('keydown', e => {
    if (!hkCapturing || hkHostCapture) return;
    // 录制中吞掉所有按键：不然空格会触发播放、Alt+← 会触发页面切歌
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    hkApplyKey(e);
  }, true);
  window.addEventListener('keyup', e => {
    if (!hkCapturing || hkHostCapture) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  renderHotkeys();
}

/* 录制中的一个按键：校验组合、查重、保存并通知外壳。
 * 传入对象只需 {code, ctrlKey, altKey, shiftKey, metaKey}（原生事件与外壳钩子事件通用）。 */
function hkApplyKey(e) {
  const code = e.code || '';
  // 只按了修饰键（Ctrl/Alt/Shift/Win 本身）：继续等主键，不结束录制
  if (/^(Control|Alt|Shift|Meta)(Left|Right)$/.test(code)) return;
  const cur = HK_ACTIONS.find(x => x.key === hkCapturing);
  if (!cur) { hkEndCapture(); return; }
  if (code === 'Escape') { hkEndCapture(); return; }
  const noMod = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
  // 无修饰键的 Backspace / Delete = 清除这个动作的快捷键
  if (noMod && (code === 'Backspace' || code === 'Delete')) {
    saveHotkeyCfg({ [cur.key]: '' });
    hkCapturing = null;
    hkHostCapture = false;
    renderHotkeys();
    hkPost();
    toast('已清除「' + cur.name + '」的快捷键');
    return;
  }
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Win');
  const isFn = /^F([1-9]|1[0-9]|2[0-4])$/.test(code);
  // 和 C# 侧同规则：裸键只允许 F1~F24，单 Shift 也不行（否则会拦下全系统的正常打字）
  if (!parts.length && !isFn) { toast('快捷键至少要带 Ctrl / Alt / Shift / Win 之一（F1~F12 可单独用）'); return; }
  if (parts.length === 1 && parts[0] === 'Shift' && !isFn) { toast('单用 Shift 会挡住正常打字，请再加上 Ctrl 或 Alt'); return; }
  if (!hkSupportedCode(code)) { toast('这个按键不支持，换一个试试'); return; }
  // 系统/浏览器保留的组合：注册也会被拒，或会干扰正常操作，干脆不让录
  const risky = code === 'F5' || code === 'F11' || code === 'F12'
    || (e.altKey && (code === 'Tab' || code === 'F4'))
    || (e.ctrlKey && !e.altKey && !e.shiftKey && ['KeyW', 'KeyR', 'KeyT', 'KeyN', 'KeyP', 'KeyS', 'KeyF'].indexOf(code) >= 0)
    || (e.metaKey && (code === 'KeyL' || code === 'KeyD' || code === 'KeyE' || code === 'KeyR' || code === 'Tab'));
  if (risky) { toast('这个组合被系统或浏览器占用，换一个吧'); return; }
  parts.push(code);
  const combo = parts.join('+');
  const conflict = HK_ACTIONS.find(x => x.key !== cur.key && hotkeyCfg()[x.key] === combo);
  if (conflict) { toast('「' + combo + '」已经分配给「' + conflict.name + '」了'); return; }
  saveHotkeyCfg({ [cur.key]: combo });
  hkCapturing = null;
  hkHostCapture = false;
  renderHotkeys();
  hkPost();
  toast('「' + cur.name + '」已设为 ' + hkLabel(combo));
}

function syncSettings() {
  renderHotkeys();
  $('#settingQuality').value = String(library.settings.quality || 80);
  const dl = $('#settingDesktopLyric');
  if (dl) dl.textContent = desktopLyricOn ? '关闭' : '开启';
  // 桌面歌词的样式控件
  const s = dlStyle();
  const fs = $('#dlFontSize'), op = $('#dlOpacity'), ln = $('#dlLines'), lk = $('#dlLock');
  if (fs) { fs.value = String(s.fontSize); const v = $('#dlFontSizeVal'); if (v) v.textContent = String(s.fontSize); }
  if (op) { op.value = String(Math.round(s.opacity * 100)); const v = $('#dlOpacityVal'); if (v) v.textContent = op.value + '%'; }
  const tcEl = $('#dlTextColor'), tcV = $('#dlTextColorVal');
  if (tcEl) { tcEl.value = s.textColor; if (tcV) tcV.textContent = s.textColor.toUpperCase(); }
  const lcEl = $('#dlLitColor'), lcV = $('#dlLitColorVal');
  if (lcEl) { lcEl.value = s.litColor; if (lcV) lcV.textContent = s.litColor.toUpperCase(); }
  if (ln) ln.value = s.twoLines ? '2' : '1';
  if (lk) lk.checked = s.locked;
  syncLoginUI();
}
function applyTheme() {
  const th = library.settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = th;
  setIco('#btnTheme', th === 'light' ? 'sun' : 'moon');
  $('#btnTheme').title = th === 'light' ? '切换到深色' : '切换到浅色';
  /* 通知 WinUI 外壳：窗口底色与系统按钮跟着皮肤走 */
  try {
    if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
      window.chrome.webview.postMessage({ type: 'theme', theme: th });
    }
  } catch (e) {}
}

/* ---------- 数据加载（双音源） ---------- */
/* 发现页分区：每个音源用自己真正有内容的分区，而不是硬凑成同一套三栏 */
const DISC_HEAD = {
  // 聚合模式：QQ 为主，网易云/B 站补充
  mix: { titles: ['排行榜', '榜单歌曲'], note: '', more: false },
  bili: { titles: ['音乐排行榜', '最新音乐', '热门音乐'], note: '已过滤直播/解说等非音乐内容', more: true },
  netease: { titles: ['网易云热歌', '网易云新歌榜', '网易云飙升榜'], note: '', more: false },
  qq: { titles: ['QQ 音乐热歌榜', 'QQ 音乐新歌榜', 'QQ 音乐飙升榜'], note: '', more: false }
};
function applyDiscHead(src) {
  const cfg = DISC_HEAD[src] || DISC_HEAD.bili;
  // ⚠️ 这里原本是 heads.forEach((h, i) => ...) 按下标改名，
  // 新增「今日推荐」后下标整体错位，会把今日推荐的标题覆盖成"QQ 音乐排行榜"，
  // 而且 textContent= 会连 <span id="dailyRecDate"> 一起清掉（日期变成 undefined 的原因）。
  // 现在只处理「属于榜单/最新/热门」的那几栏，靠 .dr-actions 把自己排除掉。
  const heads = $$('#view-discover .section-head').filter(h => !h.querySelector('.dr-actions'));
  heads.forEach((h, i) => {
    const t = h.querySelector('h2');
    if (t && cfg.titles[i]) t.textContent = cfg.titles[i];
  });
  const note = heads[2] && heads[2].querySelector('.sub');
  if (note) note.style.display = cfg.note ? '' : 'none';
  const rm = $('#rankMore');
  if (rm) rm.style.display = cfg.more ? '' : 'none';
}
/* ══════════════════════════════════════════════════════════
 * 发现音乐（多源聚合）
 *
 * 设计取舍：
 *   · 以QQ 音乐为主 —— 排行榜、最新音乐都用 QQ 的数据，占主要版面；
 *   · 网易云 / B 站为辅 —— 各出一个"推荐区块"，补足曲库差异；
 *   · 自动剔除：某个源没登录 / 接口异常，就不渲染它的区块，不留空壳。
 *     判定：QQ 与网易云的热榜其实不需要登录，但未登录时曲目会大量"无版权"，
 *     所以这里按"能取到数据才展示"来剔除，比硬看登录态更准。
 *   · 原来的单源模式仍然保留：侧栏切到某个源时，就只看那个源（老用户习惯不变）。
 * ══════════════════════════════════════════════════════════ */

/* 聚合模式：'mix' 多源聚合（默认）；'bili'/'netease'/'qq' 单源 */
function discoverMode() {
  return library.settings.discoverMode || 'mix';
}

/* 并发拉一个源的数据，失败/空就返回 null（用来剔除该源区块） */
async function fetchSafe(fn) {
  try { const r = await fn(); return r || null; } catch (e) { return null; }
}
/* 带超时的 fetchSafe：传入 signal 给 api()，超时就中止，避免某个慢源把整轮搜索拖到好几秒 */
function fetchWithTimeout(fn, ms = 8000) {
  const ctl = new AbortController();
  const tid = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, ms);
  return fetchSafe(() => fn(ctl.signal)).then(r => { clearTimeout(tid); return r; }, () => { clearTimeout(tid); return null; });
}

/* ============ 每日推荐：渲染与交互 ============ */
let _dailyRecList = [];   // 当前渲染在页面上的推荐列表（供点击播放取列表）

/* 每日推荐：渲染成QQ 音乐那种横向卡片。
 * 结构：第 1 张是「今日 30 首」大卡（左文右图 + 播放键），
 *       后面跟若干单曲卡（方形封面 + 歌名 + 歌手 + 推荐理由）。
 * 完整 30 首列表放在「查看全部」里，默认折叠 —— 首屏只给卡片，不铺一屏歌单。 */
const DR_CARD_COUNT = 8;    // 首屏显示几张单曲卡（含第 1 张大卡共 9 个位）

function drCover(song) {
  return song && song.pic ? esc(pic(song.pic)) : '';
}

function renderDailyRec(rec, loadingText) {
  const hero = $('#dailyHero');
  const art = $('#dailyHeroArt');
  const desc = $('#dailyHeroDesc');
  const hint = $('#dailyRecHint');
  const box = $('#dailyRecList');
  if (!hero || !art || !desc) return;

  const d = new Date();
  const dateTxt = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
  const dateEl = $('#dailyRecDate');
  if (dateEl) dateEl.textContent = dateTxt;
  const heroDate = $('#dailyHeroDate');
  if (heroDate) heroDate.textContent = dateTxt + ' · 每日 0 点刷新';

  if (loadingText) {
    desc.textContent = loadingText;
    if (hint) hint.textContent = '';
    art.innerHTML = '';
    art.classList.add('is-empty');
    hero.classList.add('is-loading');
    if (box) box.innerHTML = '<div class="loading">' + esc(loadingText) + '</div>';
    return;
  }
  hero.classList.remove('is-loading');

  const list = (rec && rec.list) || [];
  _dailyRecList = list;
  window._dailyRecList = list;

  const arts = (rec && rec.artists) || [];
  const allTxt = $('#dailyRecAll');
  if (allTxt) allTxt.textContent = list.length ? ('查看全部 ' + list.length + ' 首 ›') : '查看全部 ›';

  if (!list.length) {
    desc.textContent = '暂时生成不出推荐，先去听几首歌吧';
    if (hint) hint.textContent = '';
    art.innerHTML = '';
    art.classList.add('is-empty');
    if (box) box.innerHTML = '<div class="empty">暂时生成不出推荐</div>';
    return;
  }

  // 画像摘要：常听歌手 + 曲数 + 未收藏数（冷启动时给引导）
  const likedIds = new Set((library.favorites || []).map(x => x && x.id));
  const fresh = list.filter(x => x && !likedIds.has(x.id)).length;
  if (rec && rec.cold) {
    desc.innerHTML = '多听几首，推荐会越来越准 · 今天先为你挑了 <b>' + list.length + ' 首</b>，其中 <b>' + fresh + ' 首</b>还没收藏';
    if (hint) hint.textContent = '';
  } else {
    const who = arts.slice(0, 3).join(' / ');
    desc.innerHTML = '按你的口味挑了 <b>' + list.length + ' 首</b>'
      + (who ? ' · 常听 <b>' + esc(who) + '</b>' : '')
      + ' · 其中 <b>' + fresh + ' 首</b>还没收藏';
    if (hint) hint.textContent = '';
  }

  // 右侧封面拼贴：取前 3 首有封面的歌（卡片角标显示歌名，与参考版式一致）
  const covers = list.filter(s2 => s2 && s2.pic).slice(0, 3);
  if (covers.length) {
    art.classList.remove('is-empty');
    art.innerHTML = covers.map((s2, i) =>
      '<div class="ha ha' + (i + 1) + '" style="background-image:url(\'' + drCover(s2) + '\')"><small>'
      + esc(s2.title || s2.name || '') + '</small></div>').join('');
  } else {
    art.innerHTML = '';
    art.classList.add('is-empty');
  }

  // 完整 30 首列表（「查看全部」展开）
  if (box) {
    box.innerHTML = list.map((s2, i) => {
      const row = songRow(s2, i, 'dailyRecList');
      const reason = s2._reason || '';
      if (!reason) return row;
      const a2 = row.indexOf('<div class="name">');
      const b2 = row.indexOf('</div><div class="artist">');
      if (a2 < 0 || b2 < a2) return row;
      const inner = row.slice(a2 + '<div class="name">'.length, b2);
      return row.slice(0, a2)
        + '<div class="name two-line"><span class="nm-l1">' + inner + '</span>'
        + '<span class="name-reason">' + esc(reason) + '</span></div>'
        + row.slice(b2 + '</div>'.length);
    }).join('');
  }
}

async function loadDailyRec(force) {
  const box = $('#dailyRecList');
  if (!box) return;
  const cached = library.dailyRec;
  const isToday = cached && cached.date === todayStr()
    && cached.v === REC_CACHE_V && (cached.list || []).length;

  if (isToday && !force) {
    renderDailyRec(cached);
    (cached.list || []).forEach(x => { if (x && x.id) recSeenIds.add(x.id); });
    prefetchRecBatches();          // 首屏渲染完就在后台先备好下一批
    return;
  }
  renderDailyRec(null, '正在按你的口味生成今日推荐…');
  try {
    const rec = await buildDailyRecommend(!!force);
    renderDailyRec(rec);
    prefetchRecBatches();          // 同上：先把下一批备好，换的时候就不用等
  } catch (e) {
    box.innerHTML = '<div class="empty">推荐生成失败：' + esc(e.message || '未知错误') + '</div>';
  }
}

/* ==================== 「换一批」预生成 ====================
 * 用户反馈：点「换一批」要现算，得干等几秒才出新歌。
 * 做法：渲染完当批之后，在后台排队把后面几批先算好（recBatches）。
 * 点换一批时直接从队列里取，取完再补一个，正常使用永远是秒切。
 * 预生成的批次用 recSeenIds 去重，保证批与批之间不重复推歌。 */
const REC_PREFETCH = 2;      // 常备几批
let recBatches = [];
let recPrefetching = false;

function prefetchRecBatches() {
  if (recPrefetching) return;
  recPrefetching = true;
  (async () => {
    try {
      while (recBatches.length < REC_PREFETCH) {
        const rec = await buildDailyRecommend(true, { keepCache: true });
        if (!rec || !(rec.list || []).length) break;
        recBatches.push(rec);
      }
    } catch (e) {
      /* 预生成失败无所谓，用户点「换一批」时会走同步生成 */
    } finally {
      recPrefetching = false;
    }
  })();
}

/* 取下一批：队列里有就秒切；没有就现算（并把它从队列里摘掉，避免重复出现） */
async function nextRecBatch() {
  if (recBatches.length) {
    const rec = recBatches.shift();
    prefetchRecBatches();          // 立刻补一个，保持常备
    return rec;
  }
  const rec = await buildDailyRecommend(true);
  recBatches = recBatches.filter(r => r !== rec);
  return rec;
}

/* 发现页「榜单歌曲」分段标签页：三个列表 DOM 都在（id 不变），同一时刻只显示一个 */
let discTab = 'hot';
const DISC_TAB_CHART = { hot: 'pl-hot', new: 'pl-new', rising: 'pl-rising' };
function setDiscTab(tab) {
  if (!DISC_TAB_CHART[tab]) tab = 'hot';
  discTab = tab;
  $$('#discTabs .disc-tab').forEach(b => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  [['hot', '#hotList'], ['new', '#newList'], ['rising', '#popularList']].forEach(([k, sel]) => {
    const el = $(sel); if (el) el.style.display = k === tab ? '' : 'none';
  });
  const more = $('#discTabMore');
  if (more) more.dataset.chart = DISC_TAB_CHART[tab];
}

/* 首次启动时曲库还要后台同步几十秒：榜单为空时先占位，每 8 秒重试（最多 8 次），
 * 之后仍为空才退回平台榜单，避免首屏直接显示「读取失败」。 */
let _discCatTries = 0;
async function loadDiscoverMix() {
  const rank = $('#rankGrid'), hot = $('#hotList'), nw = $('#newList'), pop = $('#popularList');
  if (!rank || !nw || !pop) return;

  /* 先把三个区块的标题改成聚合语义。
   * ⚠️ 不能再用 heads[0/1/2] 按下标取：发现页最上面新增了「今日推荐」，
   * 下标整体后移了一位，按下标会把排行/最新/热门的标题写错到别的区块上。
   * 改成按区块特征查找，后续再加区块也不会错位。 */
  const heads = $$('#view-discover .section-head');
  /* 区块标题栏是网格的「前一个兄弟节点」（不是祖先：原实现往上找 parent 永远找不到，
   * 标题改名全部静默失效）。这里改成往同级的 previousElementSibling 找。 */
  const headOf = id => {
    const el = document.getElementById(id);
    if (!el) return null;
    let n = el.previousElementSibling;
    while (n) {
      if (n.classList && n.classList.contains('section-head')) return n;
      n = n.previousElementSibling;
    }
    return null;
  };
  const hRank = headOf('rankGrid'), hNew = headOf('newList'), hPop = headOf('popularList');
  const note = hPop && hPop.querySelector('.sub');

  rank.innerHTML = '<div class="loading">正在读取排行榜…</div>';
  if (hot) hot.innerHTML = '<div class="loading">加载中…</div>';
  nw.innerHTML = '<div class="loading">加载中…</div>';
  pop.innerHTML = '<div class="loading">加载中…</div>';

  /* ── 首选：本地曲库里的中文榜单（免登录；平台凭据过期也不影响首屏） ── */
  try {
    const [plsR, hotR, newR, riseR] = await Promise.all([
      fetchSafe(() => api('/api/catalog/playlists')),
      fetchSafe(() => api('/api/catalog/playlist?id=pl-hot')),
      fetchSafe(() => api('/api/catalog/playlist?id=pl-new')),
      fetchSafe(() => api('/api/catalog/playlist?id=pl-rising'))
    ]);
    const charts = ((plsR && plsR.list) || []).filter(p => p.kind === 'chart');
    const hotList = (hotR && hotR.list) || [];
    const newList = (newR && newR.list) || [];
    const riseList = (riseR && riseR.list) || [];
    if (charts.length || hotList.length || newList.length || riseList.length) {
      _discCatTries = 0;
      window._charts = charts;
      renderChartCards(rank, charts);
      /* 「榜单歌曲」三个 tab 也按「QQ 8 + 网易云 8（大头）+ 曲库 4」重组（跟榜单详情页同一套逻辑）。
       * 免登录榜单接口拉不到就退回纯曲库 20 首，列表不空。 */
      const [hotPools, newPools, risePools] = await Promise.all([
        hotList.length ? fetchChartPools('热歌榜') : null,
        newList.length ? fetchChartPools('新歌榜') : null,
        riseList.length ? fetchChartPools('飙升榜') : null,
      ]);
      const hotMix = hotList.length ? composeChartList(hotPools, hotList, DISC_PANE_TARGET) : [];
      const newMix = newList.length ? composeChartList(newPools, newList, DISC_PANE_TARGET) : [];
      const riseMix = riseList.length ? composeChartList(risePools, riseList, DISC_PANE_TARGET) : [];
      window._hot = hotMix.length ? hotMix : hotList;
      window._newlist = newMix.length ? newMix : newList;
      window._popular = riseMix.length ? riseMix : riseList;
      if (hot) { if (window._hot.length) renderSimple(hot, window._hot.slice(0, 20), '暂无歌曲'); else hot.innerHTML = '<div class="empty">暂无歌曲</div>'; }
      if (window._newlist.length) renderSimple(nw, window._newlist.slice(0, 20), '暂无新歌'); else nw.innerHTML = '<div class="empty">暂无新歌</div>';
      if (window._popular.length) renderSimple(pop, window._popular.slice(0, 20), '暂无飙升歌曲'); else pop.innerHTML = '<div class="empty">暂无飙升歌曲</div>';
      setDiscTab(discTab);
      return;
    }
  } catch (e) { /* 曲库还没同步好 → 走下面的平台兜底 */ }

  /* 曲库尚未就绪（首次同步约 1 分钟）：先显示同步提示并定时重试，最多 8 次后再走平台兜底 */
  if (view === 'discover' && _discCatTries < 8) {
    _discCatTries++;
    const wait = '<div class="loading">本地曲库首次同步中（约 1 分钟），稍后自动刷新…</div>';
    rank.innerHTML = wait;
    if (hot) hot.innerHTML = '';
    nw.innerHTML = ''; pop.innerHTML = '';
    setTimeout(() => {
      if (view === 'discover' && discoverMode() === 'mix') loadDiscoverMix();
    }, 8000);
    return;
  }
  _discCatTries = 0;

  /* ── 兜底：曲库为空时仍用云端榜单 ── */
  if (hRank) { const t = hRank.querySelector('h2'); if (t) t.textContent = '排行榜'; }
  const hList = $('#discTabs') && $('#discTabs').closest('.section-head');
  if (hList) { const t = hList.querySelector('h2'); if (t) t.textContent = '热门推荐'; }
  if (note) { note.style.display = ''; note.textContent = '来自网易云与 B站，按可用性自动挑选'; }
  setDiscTab(discTab);

  /* ── 主区块：QQ 排行榜 + QQ 最新 ── */
  const [qqHot, qqNew] = await Promise.all([
    fetchSafe(() => api('/api/qq/toplist?id=26')),
    fetchSafe(() => api('/api/qq/toplist?id=27'))
  ]);
  const qqHotList = (qqHot && qqHot.list) || [];
  const qqNewList = (qqNew && qqNew.list) || [];

  if (qqHotList.length) {
    window._rank = qqHotList;
    renderSongCards(rank, qqHotList);
  } else {
    // QQ 榜单拿不到 → 退回网易云热歌，保证首屏不空
    const nc = await fetchSafe(() => api('/api/nc/recommend'));
    const ncList = (nc && nc.songs) || [];
    if (ncList.length) {
      if (hRank) hRank.querySelector('h2').textContent = '网易云热歌榜';
      window._rank = ncList;
      renderSongCards(rank, ncList);
    } else {
      rank.innerHTML = '<div class="empty">排行榜暂时读取失败，稍后重试</div>';
      window._rank = [];
    }
  }

  if (qqNewList.length) {
    window._newlist = qqNewList;
    renderSimple(nw, qqNewList.slice(0, 20), '暂无新歌');
  } else {
    const bili = await fetchSafe(() => api('/api/recommend'));
    const bl = (bili && bili.newlist) || [];
    window._newlist = bl;
    renderSimple(nw, bl.slice(0, 20), (qqNew && qqNew.message) || '暂无新歌');
  }

  /* ── 辅助区块：网易云热歌 + B 站热门 交替混排 ── */
  const [ncUp, biliRec] = await Promise.all([
    fetchSafe(() => api('/api/nc/playlist?id=19723756')),
    fetchSafe(() => api('/api/recommend'))
  ]);
  const ncUpList = (ncUp && ncUp.list) || [];
  const biliPop = (biliRec && biliRec.popular) || [];

  // 交替混排：网易云 2 首 → B 站 1 首，让两个源都露脸又不至于杂乱
  const mixed = [];
  let i = 0, j = 0;
  while (i < ncUpList.length || j < biliPop.length) {
    for (let k = 0; k < 2 && i < ncUpList.length; k++) mixed.push(ncUpList[i++]);
    if (j < biliPop.length) mixed.push(biliPop[j++]);
  }
  window._popular = mixed;
  renderSimple(pop, mixed.slice(0, 20), '暂无热门推荐');
}

async function loadDiscover() {
  const src = source;
  // 今日推荐先起（它内部是异步的，不阻塞下面的榜单/最新/热门加载）
  loadDailyRec(false).catch(() => {});
  // 默认为聚合模式；侧栏手动切了音源就按单源展示（老习惯保留）
  if (discoverMode() === 'mix') { applyDiscHead('mix'); return loadDiscoverMix(); }
  applyDiscHead(src);
  const rank = $('#rankGrid'), nw = $('#newList'), pop = $('#popularList');
  if (src === 'qq') {
    rank.innerHTML = '<div class="loading">正在读取QQ 音乐榜单…</div>';
    nw.innerHTML = '<div class="loading">加载中…</div>';
    pop.innerHTML = '<div class="loading">加载中…</div>';
    const [hot, nwR, upR] = await Promise.all([
      api('/api/qq/toplist?id=26'), api('/api/qq/toplist?id=27'), api('/api/qq/toplist?id=62')
    ]);
    if (source !== 'qq') return;
    window._rank = (hot && hot.list) || [];
    window._newlist = (nwR && nwR.list) || [];
    window._popular = (upR && upR.list) || [];
    if (!window._rank.length) rank.innerHTML = '<div class="empty">' + esc((hot && hot.message) || '榜单读取失败') + '</div>';
    else renderSongCards(rank, window._rank);
    renderSimple(nw, window._newlist.slice(0, 20), (nwR && nwR.message) || '暂无新歌');
    renderSimple(pop, window._popular.slice(0, 20), (upR && upR.message) || '暂无飙升歌曲');
    return;
  }
  if (src === 'netease') {
    rank.innerHTML = '<div class="loading">正在读取网易云榜单…</div>';
    nw.innerHTML = '<div class="loading">加载中…</div>';
    pop.innerHTML = '<div class="loading">加载中…</div>';
    // 网易云有榜单：新歌榜 3779629 / 飙升榜 19723756 / 热歌榜 3778678，都不需要登录
    const [hot, nwR, upR] = await Promise.all([
      api('/api/nc/recommend'), api('/api/nc/playlist?id=3779629'), api('/api/nc/playlist?id=19723756')
    ]);
    if (source !== 'netease') return;
    window._rank = (hot && hot.songs) || [];
    window._newlist = (nwR && nwR.list) || [];
    window._popular = (upR && upR.list) || [];
    if (!window._rank.length) rank.innerHTML = '<div class="empty">' + esc((hot && hot.message) || '热歌读取失败') + '</div>';
    else renderSongCards(rank, window._rank);
    renderSimple(nw, window._newlist.slice(0, 20), (nwR && nwR.message) || '暂无新歌');
    renderSimple(pop, window._popular.slice(0, 20), (upR && upR.message) || '暂无飙升歌曲');
    return;
  }
  rank.innerHTML = '<div class="loading">正在加载排行榜…</div>';
  nw.innerHTML = '<div class="loading">加载中…</div>';
  pop.innerHTML = '<div class="loading">加载中…</div>';
  const r = await api('/api/recommend');
  if (source !== 'bili') return;
  window._rank = r.rank || []; window._newlist = r.newlist || []; window._popular = r.popular || [];
  renderSongCards(rank, window._rank);
  renderSimple(nw, window._newlist, '暂无最新音乐');
  renderSimple(pop, window._popular, '暂无热门推荐');
}
/* 搜索结果类型：'song' 歌曲 / 'playlist' 歌单。
 * 歌单搜索只有网易云有公开接口（QQ 的公开搜索接口只返回歌曲，B 站根本没有歌单），
 * 所以在 QQ/B 站音源下切到歌单会给出明确提示，而不是静默失败。 */
let searchType = 'song';
let searchPlResults = [];
/* 歌单多源累积状态：曲库 / QQ / 网易云各自一列，翻页往对应列追加 */
let plMix = { catalog: [], qq: [], nc: [], more: { catalog: true, qq: true, nc: true } };
/* 歌手多源累积状态：结构与歌单一致（曲库 + QQ + 网易云） */
let arMix = { catalog: [], qq: [], nc: [], more: { catalog: true, qq: true, nc: true }, err: { catalog: '', qq: '', nc: '' } };
let searchArResults = [];
/* 无限滚动状态：滑到底自动加载下一页，结果累加而不是替换 */
let srchMore = false;      // 还有没有更多
let srchBusy = false;      // 正在加载，防重复触发
let srchTotal = 0;         // 服务端给出的总数（QQ/网易云有）

/* 搜索是否走聚合：默认开启，设置里可关闭 */
function searchAggregate() {
  const v = library.settings.searchAggregate;
  return v === undefined ? true : !!v;
}

/* 多源聚合搜索：曲库 + QQ + 网易云 + B 站并排，支持"往下拉加载更多"（每列各自追加）。
 * 累积结构：mixState 里按源保存已加载的条目，翻页时往对应列追加，
 * 这样滚动加载不会把已经看到的结果冲掉。 */
let mixState = { catalog: [], qq: [], nc: [], bili: [], more: { catalog: true, qq: true, nc: true, bili: true } };

/* 多源搜索结果 → 单列全宽列表 + 来源筛选胶囊（方案 A）。
 * 数据仍按来源累积在 mixState 里；索引统一指向 window._searchResults，
 * 这样点击/右键/收藏沿用原有委托逻辑（data-list="searchList" + data-i）。 */
let mixFilter = 'all';
let mixReqSeq = 0;   // 并发保护：回车与「边打字边搜」同时触发两次搜索时，丢弃先发后到的旧响应，避免结果重复一倍
const SEARCH_SRC_META = {
  catalog: { name: '索引曲库', short: '索引' },
  qq: { name: 'QQ 音乐', short: 'QQ 音乐' },
  nc: { name: '网易云', short: '网易云' },
  bili: { name: 'B 站', short: 'B 站' }
};
function searchRowHtml(s, gi, playingId) {
  const playing = playingId && playingId === s.id;
  const liked = isLiked(s.id);
  const srcKey = s._mixSrc || 'bili';
  const meta = SEARCH_SRC_META[srcKey] || SEARCH_SRC_META.bili;
  const album = s.album || '';
  const icAttr = (!s.pic && String(s.id || '').startsWith('idx-')) ? ' data-ic="' + esc(s.id) + '"' : '';
  return '<div class="song-row sr-row' + (playing ? ' playing' : '') + '" data-id="' + esc(s.id) + '" data-list="searchList" data-i="' + gi + '">'
    + '<div class="idx">' + (playing ? ico('music') : String(gi + 1).padStart(2, '0')) + '</div>'
    + '<div class="thumb"><img' + icAttr + ' src="' + esc(pic(s.pic)) + '" alt="" onerror="this.style.opacity=0"></div>'
    + '<div class="name"><span class="txt">' + esc(s.title || '') + '</span>'
    + '<span class="sub-artist">' + artistLinks(s.author || '') + '</span></div>'
    + '<div class="sr-album">' + (album ? esc(album) : '<span class="cell-empty">—</span>') + '</div>'
    + '<div class="sr-src ' + srcKey + '">' + esc(meta.short) + '</div>'
    + '<div class="dur">' + esc(s.duration || '') + '</div>'
    + '<div class="row-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '" role="button" tabindex="0" aria-label="' + (liked ? '取消收藏' : '收藏') + '">' + ico('heart', liked ? 'fill' : '') + '</div>'
    + '</div>';
}
function renderMixColumns() {
  const listEl = $('#searchList');
  if (!listEl) return false;
  const order = ['catalog', 'qq', 'nc', 'bili'];
  const counts = {};
  order.forEach(k => { counts[k] = (mixState[k] || []).length; });
  const totalN = order.reduce((n, k) => n + counts[k], 0);
  if (!totalN) return false;

  // 打平：来源顺序固定（本地曲库 → QQ 音乐 → 网易云 → B 站），索引 = 在数组中的位置
  const merged = [];
  const srcOf = [];
  order.forEach(k => {
    (mixState[k] || []).forEach(x => { merged.push(x); srcOf.push(k); });
  });
  window._searchResults = merged;

  const chips = ['<button class="sr-chip' + (mixFilter === 'all' ? ' on' : '') + '" type="button" data-srf="all">全部<span class="n">' + totalN + '</span></button>'];
  order.forEach(k => {
    if (!counts[k]) return;
    chips.push('<button class="sr-chip' + (mixFilter === k ? ' on' : '') + '" type="button" data-srf="' + k + '">'
      + SEARCH_SRC_META[k].name + '<span class="n">' + counts[k] + '</span></button>');
  });

  const playingId = current && current.id;
  let rows = '';
  merged.forEach((x, gi) => {
    const k = srcOf[gi];
    if (mixFilter !== 'all' && mixFilter !== k) return;
    const song = Object.assign({}, x, { _mixSrc: k });
    rows += searchRowHtml(song, gi, playingId);
  });
  if (!rows) rows = '<div class="empty">这一来源暂时没有结果，切到「全部」看看</div>';

  const head = '<div class="sr-head"><span>#</span><span></span><span>歌曲 · 歌手</span>'
    + '<span class="srh-album">专辑</span><span>来源</span><span style="text-align:right">时长</span><span></span></div>';

  listEl.innerHTML = '<div class="sr-filter" role="tablist" aria-label="按来源筛选">' + chips.join('') + '</div>'
    + '<div class="sr-table">' + head + rows + '</div>';
  hydrateIndexCovers(listEl);
  return true;
}

/* 来源筛选胶囊点击：只重绘列表（不发请求） */
document.addEventListener('click', e => {
  const chip = e.target && e.target.closest ? e.target.closest('.sr-chip') : null;
  if (!chip) return;
  e.preventDefault();
  mixFilter = chip.dataset.srf || 'all';
  renderMixColumns();
});

/* 索引封面：索引只有 歌名|歌手|专辑|秒。首屏先上占位图，渲染后按 idx-id 批量向引擎要封面
 * （引擎按「歌名+歌手」匹配并缓存到 index-covers.txt）；同一会话内缺封面不再重复请求。 */
const idxCoverCache = new Map();     // idx-id -> 封面 URL（'' = 无）
const idxCoverPending = new Set();
/* 索引封面拿到后要回写到「歌对象」本身：列表渲染时 song.pic 是空串，
 * 只在 DOM 上换 <img> 不够——点进播放页/底部播放条读的是 current.pic，会一直空白。 */
function setSongPic(id, url) {
  if (!id || !url) return;
  const fix = arr => { if (Array.isArray(arr)) arr.forEach(s => { if (s && s.id === id && !s.pic) s.pic = url; }); };
  fix(window._searchResults);
  if (typeof mixState !== 'undefined' && mixState) fix(mixState.catalog);
  if (typeof pdState !== 'undefined' && pdState) fix(pdState.list);
  if (typeof library !== 'undefined' && library) {
    fix(library.favorites); fix(library.history);
    (library.playlists || []).forEach(p => fix(p.songs));
  }
  if (typeof queue !== 'undefined') fix(queue);
  if (typeof current !== 'undefined' && current && current.id === id && current.pic !== url) {
    current.pic = url;
    try { updatePlayerUI(); } catch (e) {}
  }
}
function applyIdxCover(id, url) {
  if (!url) return;
  setSongPic(id, url);
  document.querySelectorAll('img[data-ic="' + id + '"]').forEach(img => {
    img.dataset.icDone = '1';
    img.onerror = null;
    img.src = pic(url);
    img.style.opacity = '1';
  });
}
/* 播放一首还没封面缓存的索引歌时（例如从收藏/历史直接点开），单独取一次封面 */
function ensureIndexCover(id) {
  if (!id || !String(id).startsWith('idx-')) return;
  if (idxCoverCache.has(id)) { const u = idxCoverCache.get(id); if (u) setSongPic(id, u); return; }
  if (idxCoverPending.has(id)) return;
  idxCoverPending.add(id);
  api('/api/index/covers?ids=' + encodeURIComponent(id)).then(r => {
    idxCoverPending.delete(id);
    const u = (r && r.covers && r.covers[id]) || '';
    idxCoverCache.set(id, u);
    if (u) applyIdxCover(id, u);
  }).catch(() => idxCoverPending.delete(id));
}
function hydrateIndexCovers(root) {
  if (!root || !root.querySelectorAll) return;
  const imgs = root.querySelectorAll('img[data-ic]');
  if (!imgs.length) return;
  const need = [];
  imgs.forEach(img => {
    const id = img.dataset.ic;
    if (idxCoverCache.has(id)) {
      const u = idxCoverCache.get(id);
      if (u && !img.dataset.icDone) applyIdxCover(id, u);
    } else if (!idxCoverPending.has(id) && need.indexOf(id) < 0) {
      need.push(id);
    }
  });
  const ids = need.slice(0, 40);
  if (!ids.length) return;
  ids.forEach(id => idxCoverPending.add(id));
  api('/api/index/covers?ids=' + ids.map(encodeURIComponent).join(',')).then(r => {
    ids.forEach(id => idxCoverPending.delete(id));
    const covers = (r && r.covers) || {};
    ids.forEach(id => {
      const u = covers[id] || '';
      idxCoverCache.set(id, u);
      if (u) applyIdxCover(id, u);
    });
    // 还有没缓存的（歌手页几百首 / 滚动加载），下一批接着取
    if (root.querySelector && root.querySelector('img[data-ic]:not([data-ic-done])')) {
      setTimeout(() => hydrateIndexCovers(root), 40);
    }
  }).catch(() => { ids.forEach(id => idxCoverPending.delete(id)); });
}

/* 索引曲目（/api/index/*）→ 播放器通用的 song 对象。
 * 索引只有 歌名|歌手|专辑|秒：没有封面与平台音源 id，id 用后端派生的 idx- 前缀；
 * songSource 按 catalog 处理，点播时按「干净歌名 + 歌手 + 时长」去 B 站换源匹配。 */
function indexSong(it) {
  return {
    id: it.id || ('idx-' + (it.title || '') + '|' + (it.author || '')),
    title: it.title || '', author: it.author || '', album: it.album || '',
    pic: idxCoverCache.get(it.id || '') || '', duration: it.sec ? secStr(it.sec) : '', durationSec: it.sec || 0,
    source: 'catalog'
  };
}
async function doSearchMix(kw, isFirst, page) {
  const listEl = $('#searchList');
  const plGrid = $('#searchPlGrid');
  if (plGrid) plGrid.style.display = 'none';
  if (listEl) listEl.style.display = '';
  const pg = page || 1;
  const mySeq = ++mixReqSeq;

  if (isFirst || pg <= 1) {
    window._searchResults = [];
    srchMore = false; srchBusy = false; srchTotal = 0;
    mixFilter = 'all';
    mixState = { catalog: [], qq: [], nc: [], bili: [], more: { catalog: true, qq: true, nc: true, bili: true } };
    $('#searchSub').textContent = '正在同时搜索 索引曲库 / QQ音乐 / 网易云 / B站…';
    listEl.innerHTML = '<div class="loading">正在同时搜索 索引曲库 / QQ音乐 / 网易云 / B站…</div>';
  } else {
    updateLoadMore('#searchMore', (window._searchResults || []).length, '条');
  }

  // 四路各自回来就并入并重绘：索引（毫秒级）先出，不再被网易云（偶尔 2s+）/QQ/B 站拖住整页
  const SRC_LABEL = { catalog: '索引曲库', qq: 'QQ 音乐', nc: '网易云', bili: 'B 站' };
  const done = { catalog: false, qq: false, nc: false, bili: false };
  const paint = () => {
    if (mySeq !== mixReqSeq) return;
    const total = (mixState.catalog || []).length + (mixState.qq || []).length
      + (mixState.nc || []).length + (mixState.bili || []).length;
    if (!total) return;
    if (!renderMixColumns()) return;
    const pending = ['catalog', 'qq', 'nc', 'bili'].filter(k => !done[k]);
    $('#searchSub').textContent = pending.length
      ? '搜索「' + (searchKeyword || '') + '」· 已出 ' + total + ' 首，正在补充 ' + pending.map(k => SRC_LABEL[k]).join(' / ') + '…'
      : '搜索「' + (searchKeyword || '') + '」· 共 ' + total + ' 首（索引曲库 '
        + mixState.catalog.length + ' / QQ 音乐 ' + mixState.qq.length + ' / 网易云 ' + mixState.nc.length
        + ' / B 站 ' + mixState.bili.length + '）';
  };
  await Promise.all([
    ['catalog', sig => api('/api/index/search?keyword=' + kw + '&page=' + pg + '&n=20&heat=1', { signal: sig })],
    ['qq', sig => api('/api/qq/search?keyword=' + kw + '&page=' + pg, { signal: sig })],
    ['nc', sig => api('/api/nc/search?keyword=' + kw + '&page=' + pg, { signal: sig })],
    ['bili', sig => api('/api/search?keyword=' + kw + '&page=' + pg, { signal: sig })]
  ].map(([k, fn]) => {
    if (!mixState.more[k]) { done[k] = true; return Promise.resolve(); }
    return fetchWithTimeout(fn, 8000).then(r => {
      if (mySeq !== mixReqSeq) return;
      done[k] = true;
      const list = k === 'catalog' ? (((r && r.list) || []).map(indexSong))
        : k === 'qq' ? ((r && (r.list || r.songs)) || [])
        : ((r && r.list) || []);
      if (list.length) mixState[k] = mixState[k].concat(list);
      else mixState.more[k] = false;   // 本页没返回数据 → 该源不再有更多
      paint();
    });
  }));

  if (mySeq !== mixReqSeq) return;   // 期间已有更新的搜索请求，丢弃这次旧响应（否则结果会重复叠加）
  srchMore = mixState.more.catalog || mixState.more.qq || mixState.more.nc || mixState.more.bili;

  if (!renderMixColumns()) {
    if (window._searchResults && window._searchResults.length) {
      // 翻页没拿到新数据，保持已有内容
      setLoadMore('#searchMore', 'none');
      return;
    }
    listEl.innerHTML = '<div class="empty">没有找到「' + esc(searchKeyword) + '」<br>换个关键词试试</div>';
    $('#searchSub').textContent = '未找到相关结果';
    setLoadMore('#searchMore', 'none');
    return;
  }

  const total = (window._searchResults || []).length;
  $('#searchSub').textContent = '搜索「' + (searchKeyword || '') + '」· 共 ' + total + ' 首（索引曲库 '
    + mixState.catalog.length + ' / QQ 音乐 ' + mixState.qq.length + ' / 网易云 ' + mixState.nc.length
    + ' / B 站 ' + mixState.bili.length + '）';
  updateLoadMore('#searchMore', total, '条');
}

async function doSearch(page = 1) {
  searchPage = page;
  if (!searchKeyword) return;
  lastSearchedKw = searchKeyword;
  const isFirst = page <= 1;
  if (isFirst) {
    srchMore = false; srchBusy = false; srchTotal = 0;
    window._searchResults = [];
    searchPlResults = [];
  }
  $('#searchTitle').textContent = '搜索「' + searchKeyword + '」';
  const kw = encodeURIComponent(searchKeyword);

  /* 三种结果类型共用这一块区域：进门前先把非当前类型的容器全收起来，
   * 否则「歌单 → 歌手」切换时会残留上一类的空网格撑出高度。 */
  ['#searchPlGrid', '#searchArGrid'].forEach(s => { const el = $(s); if (el) el.style.display = 'none'; });
  ['#searchPlMore', '#searchArMore'].forEach(s => setLoadMore(s, 'none'));

  /* ---------- 歌曲：多源聚合（不再需要手动换源） ---------- */
  if (searchType === 'song' && searchAggregate()) {
    return doSearchMix(kw, isFirst, page);
  }

  /* ---------- 歌单搜索（QQ + 网易云双源聚合） ----------
   * B 站没有歌单接口，所以这里固定只查这两家，不再依赖「当前音源」。
   * 不再出现"请先切到网易云"这类提示——聚合之后切源已经没有必要了。 */
  if (searchType === 'playlist') {
    $('#searchList').style.display = 'none';
    $('#searchMore').style.display = 'none';
    $('#searchPlGrid').style.display = 'grid';
    $('#searchPager').style.display = 'none';

    if (isFirst) $('#searchSub').textContent = '正在同时搜索 曲库 / QQ音乐 / 网易云 歌单…';

    if (isFirst) plMix = { catalog: [], qq: [], nc: [], more: { catalog: true, qq: true, nc: true } };

    const [catR, qqR, ncR] = await Promise.all([
      (isFirst && plMix.more.catalog) ? fetchSafe(() => api('/api/catalog/search?type=playlist&keyword=' + kw + '&n=30')) : null,
      plMix.more.qq ? fetchSafe(() => api('/api/qq/search-playlist?keyword=' + kw + '&page=' + page)) : null,
      plMix.more.nc ? fetchSafe(() => api('/api/nc/search-playlist?keyword=' + kw + '&page=' + page)) : null
    ]);

    const catList = (catR && catR.list) || [];
    const qqList = (qqR && qqR.list) || [];
    const ncList = (ncR && ncR.list) || [];
    if (catList.length) plMix.catalog = plMix.catalog.concat(catList);
    plMix.more.catalog = false;       // 曲库歌单一次给全，不参与翻页
    if (qqList.length) plMix.qq = plMix.qq.concat(qqList); else plMix.more.qq = false;
    if (ncList.length) plMix.nc = plMix.nc.concat(ncList); else plMix.more.nc = false;
    srchMore = plMix.more.qq || plMix.more.nc;

    /* 记下两源各自的失败原因：QQ 歌单搜索上游已下线时会回 code=-2 + 明确 message，
     * 要在副标题里说出来 —— 否则用户只看到网易云一列，以为 QQ 那边"搜不到"。 */
    plMix.err = plMix.err || { qq: '', nc: '' };
    plMix.err.qq = (!qqList.length && qqR && qqR.code !== 0) ? (qqR.message || '') : '';
    plMix.err.nc = (!ncList.length && ncR && ncR.code !== 0) ? (ncR.message || '') : '';

    // 打平成单数组，供索引绑定与打开逻辑复用
    searchPlResults = plMix.catalog.concat(plMix.qq, plMix.nc);

    if (!searchPlResults.length) {
      const msg = plMix.err.qq || plMix.err.nc || '';
      $('#searchPlGrid').innerHTML = '';
      $('#searchSub').textContent = msg || '没有找到相关歌单';
    } else {
      let sub = '共 ' + searchPlResults.length + ' 个歌单 · 曲库 ' + plMix.catalog.length
        + ' / QQ 音乐 ' + plMix.qq.length + ' / 网易云 ' + plMix.nc.length + '（下滑加载更多）';
      if (plMix.err.qq) sub += ' · QQ 音乐：' + String(plMix.err.qq).replace(/^音源\s*[A-C]\s*/, '');
      $('#searchSub').textContent = sub;
    }
    renderSearchPlaylists();
    updateLoadMore('#searchPlMore', searchPlResults.length, '个歌单');
    return;
  }

  /* ---------- 歌手搜索（QQ + 网易云双源聚合） ----------
   * 与歌单同一套形态：两源各一列、卡片网格、触底加载。
   * B 站没有"歌手"这个维度，所以不参与（歌单同理）。 */
  if (searchType === 'artist') {
    $('#searchList').style.display = 'none';
    $('#searchMore').style.display = 'none';
    $('#searchArGrid').style.display = 'grid';
    $('#searchPager').style.display = 'none';

    if (isFirst) {
      $('#searchSub').textContent = '正在同时搜索索引曲库与云端歌手…';
      arMix = { catalog: [], qq: [], nc: [], more: { catalog: true, qq: true, nc: true }, err: { catalog: '', qq: '', nc: '' }, warn: { qq: '' } };
    }

    const [catAr, qqR, ncR] = await Promise.all([
      isFirst ? fetchSafe(() => api('/api/index/artists?keyword=' + kw + '&n=12')) : null,
      arMix.more.qq ? fetchSafe(() => api('/api/qq/search-artist?keyword=' + kw + '&page=' + page)) : null,
      arMix.more.nc ? fetchSafe(() => api('/api/nc/search-artist?keyword=' + kw + '&page=' + page)) : null
    ]);

    // 索引歌手：从 31 万首里按歌手聚合（id = 歌手名，点进去由 /api/index/artist-songs 取全部曲目）
    const catArList = ((catAr && catAr.list) || []).map(a => ({
      id: a.id || a.name, name: a.name || '', cover: a.cover || '',
      songCount: a.songCount || 0, alias: '', source: 'catalog'
    }));
    if (catArList.length) arMix.catalog = catArList;
    arMix.more.catalog = false;        // 曲库歌手一次给全，不参与翻页
    const qqList = (qqR && qqR.list) || [];
    const ncList = (ncR && ncR.list) || [];
    if (qqList.length) arMix.qq = arMix.qq.concat(qqList); else arMix.more.qq = false;
    if (ncList.length) arMix.nc = arMix.nc.concat(ncList); else arMix.more.nc = false;

    // 记下失败原因：QQ 未登录/被限流时要在副标题里说清楚，而不是让用户以为"没这个人"
    if (!qqList.length && qqR && qqR.code !== 0) arMix.err.qq = qqR.message || 'QQ 音乐歌手搜索失败';
    else if (!qqR) arMix.err.qq = 'QQ 音乐歌手搜索请求失败';
    if (!ncList.length && ncR && ncR.code !== 0) arMix.err.nc = ncR.message || '网易云歌手搜索失败';
    /* 后端在"登录过期但回退到 smartbox"时会带 warning（有结果但要提醒）——
     * err 只在 0 条时用，warning 是"有结果时的提示"，两者分开。 */
    if (qqR && qqR.warning) arMix.warn = arMix.warn || { qq: '' };
    if (qqR && qqR.warning) arMix.warn.qq = qqR.warning;

    srchMore = arMix.more.qq || arMix.more.nc;
    searchArResults = arMix.catalog.concat(arMix.qq, arMix.nc);

    if (!searchArResults.length) {
      const msg = arMix.err.qq || arMix.err.nc || '';
      $('#searchArGrid').innerHTML = '<div class="empty">没有找到相关歌手'
        + (msg ? '<br><span class="sub">' + esc(msg) + '</span>' : '') + '</div>';
      $('#searchSub').textContent = msg || '没有找到相关歌手';
    } else {
      let sub = '共 ' + searchArResults.length + ' 位歌手 · 索引曲库 ' + arMix.catalog.length + ' / QQ 音乐 ' + arMix.qq.length + ' / 网易云 ' + arMix.nc.length + '（下滑加载更多）';
      if (arMix.err.qq) sub += ' · QQ 音乐：' + String(arMix.err.qq).replace(/^音源\s*[A-C]\s*/, '');
      if (arMix.warn && arMix.warn.qq) sub += ' · QQ 音乐：' + String(arMix.warn.qq).replace(/^音源\s*[A-C]\s*/, '');
      $('#searchSub').textContent = sub;
    }
    renderSearchArtists();
    updateLoadMore('#searchArMore', searchArResults.length, '位歌手');
    return;
  }

  /* ---------- 歌曲搜索 ---------- */
  $('#searchList').style.display = '';
  $('#searchPlGrid').style.display = 'none';
  setLoadMore('#searchPlMore', 'none');
  if (isFirst) $('#searchSub').textContent = '正在搜索' + (SRC_NAME[source] || 'B 站') + '…';
  let r;
  if (source === 'netease') r = await api('/api/nc/search?keyword=' + kw + '&page=' + page);
  else if (source === 'qq') r = await api('/api/qq/search?keyword=' + kw + '&page=' + page);
  else r = await api('/api/search?keyword=' + kw + '&page=' + page);
  const add = (r && r.list) || [];
  window._searchResults = isFirst ? add : (window._searchResults || []).concat(add);
  if (r && r.count) srchTotal = r.count;
  if (r && r.total && !srchTotal) srchTotal = r.total;
  srchMore = r && r.code === 0 && add.length > 0 && (r.hasMore !== false);
  $('#searchSub').textContent = (r && r.code === 0)
    ? ('找到 ' + window._searchResults.length + ' 条结果' + (srchTotal ? '（共 ' + srchTotal + ' 条）' : ' · 第 ' + page + ' 页'))
    : (r.message || '搜索失败');
  renderSimple($('#searchList'), window._searchResults, r.message || '没有找到相关歌曲');
  $('#searchPager').style.display = 'none';    // 改为无限滚动，隐藏旧分页按钮
  updateLoadMore('#searchMore', window._searchResults.length, '条');
  renderCurrentViews();
}

/* ---------- 无限滚动加载提示 ---------- */
function setLoadMore(sel, display) {
  const el = $(sel);
  if (el) el.style.display = display;
}
function updateLoadMore(sel, cur, unit) {
  const el = $(sel);
  if (!el) return;
  if (srchBusy) {
    el.className = 'load-more';
    el.innerHTML = '<span class="sp"></span>正在加载更多…';
    el.style.display = 'flex';
    return;
  }
  if (srchMore) {
    el.className = 'load-more';
    el.innerHTML = '已加载 ' + cur + ' ' + unit + '，继续下滑加载更多';
    el.style.display = 'flex';
  } else if (cur > 0) {
    el.className = 'load-more done';
    el.innerHTML = '已全部加载（' + cur + ' ' + unit + (srchTotal ? '，共 ' + srchTotal + ' ' + unit : '') + '）';
    el.style.display = 'flex';
  } else {
    el.style.display = 'none';
  }
}
/* 滑到底：距底部 320px 内自动取下一页 */
async function tryLoadMoreSearch() {
  if (srchBusy || !srchMore || view !== 'search' || !searchKeyword) return;
  srchBusy = true;
  const isPl = searchType === 'playlist';
  const isAr = searchType === 'artist';
  const sel = isPl ? '#searchPlMore' : (isAr ? '#searchArMore' : '#searchMore');
  const cur = isPl ? searchPlResults.length : (isAr ? searchArResults.length : (window._searchResults || []).length);
  const unit = isPl ? '个歌单' : (isAr ? '位歌手' : '条');
  updateLoadMore(sel, cur, unit);
  try {
    await doSearch(searchPage + 1);
  } catch (e) {
    srchMore = false;
  } finally {
    srchBusy = false;
    const cur2 = isPl ? searchPlResults.length : (isAr ? searchArResults.length : (window._searchResults || []).length);
    updateLoadMore(sel, cur2, unit);
  }
}
(function bindSearchScroll() {
  const box = $('.content');
  if (!box) return;
  let t = null;
  box.addEventListener('scroll', () => {
    if (view !== 'search') return;
    if (box.scrollTop + box.clientHeight < box.scrollHeight - 320) return;
    clearTimeout(t);
    t = setTimeout(tryLoadMoreSearch, 120);
  }, { passive: true });
})();

/* 渲染歌单搜索结果：QQ 与网易云各一列并排（B 站没有歌单接口）。
 * 索引统一打到 searchPlResults（= qq.concat(nc)）上，点击/收藏逻辑保持原样。 */
function renderSearchPlaylists() {
  const grid = $('#searchPlGrid');
  if (!grid) return;
  if (!searchPlResults.length) {
    grid.innerHTML = '<div class="empty">没有找到相关歌单</div>';
    return;
  }

  const cardHtml = (p, idx) => {
    const from = p.source === 'catalog' ? 'catalog' : (p.source === 'qq' ? 'qq' : 'netease');
    const pid = String(p.plId || p.rawId || p.id || '');
    const saved = from !== 'catalog' && (library.playlists || []).some(x => String(x.srcPlId) === pid && x.importedFrom === from);
    const srcLabel = from === 'catalog' ? '曲库' : (from === 'qq' ? 'QQ 音乐' : '网易云');
    return '<div class="pl-card" data-spl="' + idx + '">'
      + '<div class="pl-cover">'
      + (p.cover ? '<img src="' + esc(pic(p.cover)) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '')
      + '<div class="pl-cover-ph">' + ico('music') + '</div>'
      + '<span class="pl-src ' + from + '">' + srcLabel + '</span>'
      + '<span class="pl-num">' + (p.count || 0) + ' 首</span>'
      + (from === 'catalog' ? '' :
        '<button class="pl-fav' + (saved ? ' on' : '') + '" data-plfav="' + idx + '" title="' + (saved ? '已收藏' : '收藏到我的歌单') + '">'
        + ico('heart', saved ? 'fill' : '') + '</button>')
      + '</div>'
      + '<div class="pl-name">' + esc(p.name) + '</div>'
      + '<div class="pl-count">' + esc(p.creator || '') + (p.playCount ? ' · ' + fmtNum(p.playCount) + ' 播放' : '') + '</div>'
      + '</div>';
  };

  const cols = [];
  let idx = 0;
  if (plMix.catalog.length) {
    const startI = idx;
    const cards = plMix.catalog.map(p => cardHtml(p, idx++)).join('');
    cols.push({ key: 'catalog', name: '本地曲库', n: plMix.catalog.length, html: cards, startI });
  }
  if (plMix.qq.length) {
    const startI = idx;
    const cards = plMix.qq.map(p => cardHtml(p, idx++)).join('');
    cols.push({ key: 'qq', name: 'QQ 音乐', n: plMix.qq.length, html: cards, startI });
  }
  if (plMix.nc.length) {
    const startI = idx;
    const cards = plMix.nc.map(p => cardHtml(p, idx++)).join('');
    cols.push({ key: 'nc', name: '网易云', n: plMix.nc.length, html: cards, startI });
  }

  // 单源时占满整行；多源时按列数并排（最多 3 列）
  const cls = 'sr-grid-' + Math.min(3, cols.length);
  const scrollTops = {};
  grid.querySelectorAll('.sr-col-body').forEach(b => { scrollTops[b.dataset.col] = b.scrollTop; });

  grid.className = 'sr-grid ' + cls;
  grid.innerHTML = cols.map(c =>
    '<div class="sr-col">'
    + '<div class="sr-col-head"><span class="sr-col-name">' + c.name + '</span>'
    + '<span class="sr-col-n">' + c.n + ' 个</span></div>'
    + '<div class="sr-col-body pl-col-body" data-col="' + c.key + '">' + c.html + '</div>'
    + '</div>'
  ).join('');

  grid.querySelectorAll('.sr-col-body').forEach(b => {
    const key = b.dataset.col;
    if (scrollTops[key]) b.scrollTop = scrollTops[key];
    b.addEventListener('scroll', () => {
      if (b.scrollTop + b.clientHeight < b.scrollHeight - 80) return;
      tryLoadMoreSearch();
    }, { passive: true });
  });

  // 点卡片：打开歌单详情
  $$('#searchPlGrid .pl-card').forEach(card => {
    card.onclick = async e => {
      if (e.target.closest('[data-plfav]')) return;
      const p = searchPlResults[Number(card.dataset.spl)];
      if (!p) return;
      if (p.source === 'catalog') openCatalogPlaylist(p.id, p);
      else if (p.source === 'qq') openQqPlaylist(p.plId, p);
      else openNcPlaylist(p.rawId, p);
    };
  });
  // 收藏
  $$('#searchPlGrid [data-plfav]').forEach(b => {
    b.onclick = e => {
      e.stopPropagation();
      const p = searchPlResults[Number(b.dataset.plfav)];
      if (p) toggleSaveSearchPlaylist(p);
    };
  });
}

/* ============ 歌手搜索结果（与歌单同形态：两源分列 + 卡片网格） ============ */
function renderSearchArtists() {
  const grid = $('#searchArGrid');
  if (!grid) return;
  if (!searchArResults.length) {
    grid.innerHTML = '<div class="empty">没有找到相关歌手</div>';
    return;
  }

  const cardHtml = (a, idx) => {
    const alias = a.alias || '';
    const bits = [];
    if (a.songCount) bits.push(a.songCount + ' 首');
    if (a.albumCount) bits.push(a.albumCount + ' 张专辑');
    const sub = alias || bits.join(' · ');
    /* 不叠来源角标：列头已经写了「QQ 音乐 / 网易云」，圆形头像上压角标反而糊住脸。
     * 歌曲数/专辑数放到名字下面一行。 */
    return '<div class="pl-card ar-card" data-sar="' + idx + '" title="查看 ' + esc(a.name) + ' 的热门歌曲">'
      + '<div class="pl-cover">'
      + (a.cover ? '<img src="' + esc(pic(a.cover)) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '')
      + '<div class="pl-cover-ph">' + ico('user') + '</div>'
      + '</div>'
      + '<div class="pl-name">' + esc(a.name) + '</div>'
      + '<div class="pl-count">' + esc(sub) + '</div>'
      + '</div>';
  };

  const cols = [];
  let idx = 0;
  if (arMix.catalog.length) {
    const cards = arMix.catalog.map(a => cardHtml(a, idx++)).join('');
    cols.push({ key: 'catalog', name: '索引曲库', n: arMix.catalog.length, html: cards });
  }
  if (arMix.qq.length) {
    const cards = arMix.qq.map(a => cardHtml(a, idx++)).join('');
    cols.push({ key: 'qq', name: 'QQ 音乐', n: arMix.qq.length, html: cards });
  }
  if (arMix.nc.length) {
    const cards = arMix.nc.map(a => cardHtml(a, idx++)).join('');
    cols.push({ key: 'nc', name: '网易云', n: arMix.nc.length, html: cards });
  }

  grid.className = 'sr-grid sr-grid-' + Math.min(3, cols.length);
  grid.innerHTML = cols.map(c =>
    '<div class="sr-col">'
    + '<div class="sr-col-head"><span class="sr-col-name">' + c.name + '</span>'
    + '<span class="sr-col-n">' + c.n + ' 位</span></div>'
    + '<div class="sr-col-body pl-col-body" data-col="' + c.key + '">' + c.html + '</div>'
    + '</div>'
  ).join('');

  // 列内触底加载（与歌单一致）
  grid.querySelectorAll('.sr-col-body').forEach(b => {
    b.addEventListener('scroll', () => {
      if (b.scrollTop + b.clientHeight < b.scrollHeight - 80) return;
      tryLoadMoreSearch();
    }, { passive: true });
  });

  $$('#searchArGrid .ar-card').forEach(card => {
    card.onclick = () => {
      const a = searchArResults[Number(card.dataset.sar)];
      if (!a) return;
      const src = a.source === 'catalog' ? 'catalog' : (a.source === 'qq' ? 'qq' : 'nc');
      openArtist(src, a.id, a);
    };
  });
}

/* ---------- 作者字样 → 可点击跳歌手页 ---------- *
 * 所有列表/播放条/歌词页里的歌手名都渲染成 [data-ar] 可点文本（多位歌手用「/」分隔时每位都能点），
 * 点击由全局事件委托 → openArtistByName，统一跳到索引歌手页（索引里没有的由页内按需补全）。 */
function splitArtistNames(author) {
  return String(author || '').split(/\s*\/\s*|\s*&\s*|[、,，;；]|\s+feat\.?\s+|\s+ft\.?\s+/i)
    .map(x => x.trim()).filter(Boolean);
}
function artistLinks(author) {
  const raw = String(author || '').trim();
  if (!raw) return '';
  const names = splitArtistNames(raw);
  if (names.length <= 1) {
    return '<span class="ar-link" data-ar="' + esc(raw) + '" role="button" tabindex="0" title="查看歌手 ' + esc(raw) + '">' + esc(raw) + '</span>';
  }
  return names.map(n =>
    '<span class="ar-link" data-ar="' + esc(n) + '" role="button" tabindex="0" title="查看歌手 ' + esc(n) + '">' + esc(n) + '</span>'
  ).join(' / ');
}
function openArtistByName(name) {
  name = String(name || '').trim();
  if (!name) return;
  try { closeCtx(); } catch (e) {}
  openArtist('catalog', name, { name: name });
}

/* 歌手页：复用歌单详情那套页面（封面 + 标题 + 歌曲列表 + 播放全部）。
 * 只把 kind 换掉，让标题栏显示「歌手」。 */
async function openArtist(src, id, fallback) {
  const f = fallback || {};
  const srcName = src === 'catalog' ? '索引曲库' : (src === 'qq' ? 'QQ 音乐' : '网易云');
  pdState = {
    kind: 'artist', id: String(id), name: f.name || '歌手', cover: f.cover || '',
    count: f.songCount || 0, creator: srcName, desc: '', play: null, list: []
  };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌手的热门歌曲…</div>';

  const url = (src === 'catalog' ? '/api/index/artist-songs?n=500&name='
    : (src === 'qq' ? '/api/qq/artist-songs?id=' : '/api/nc/artist-songs?id=')) + encodeURIComponent(id);
  const r = await api(url).catch(e => ({ code: -1, message: '加载失败：' + (e.message || ''), list: [] }));
  if (String(pdState.id) !== String(id)) return;   // 期间已切到别的页面
  pdState.list = (src === 'catalog' ? (r.list || []).map(indexSong) : (r.list || []));
  if (r.name) pdState.name = r.name;
  if (r.cover && !pdState.cover) pdState.cover = r.cover;
  if (r.desc) pdState.desc = r.desc;
  if (pdState.list.length) pdState.count = pdState.list.length;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌手暂时没有可播放的歌曲');
  // 索引里只有零星几首（或索引里还没有——例如从别的来源点作者名进来）：
  // 按需从公开音源补全名下全部专辑曲目，补完自动刷新列表；结果后端缓存 30 天。
  if (src === 'catalog' && (r.total || 0) < 80) fillIndexArtist(id);
}

/* 索引歌手页按需补全：把该歌手在公开音源里的全部曲目并进索引（后端 /api/index/artist-fill） */
let fillSeq = 0;
async function fillIndexArtist(name) {
  const mySeq = ++fillSeq;
  const before = (pdState.list || []).length;
  const alive = () => mySeq === fillSeq && pdState.kind === 'artist' && String(pdState.id) === String(name);
  pdState.desc = before > 0
    ? '索引里只有 ' + before + ' 首，正在从公开音源补全该歌手全部歌曲…'
    : '正在从公开音源加载该歌手的全部歌曲…';
  renderPdHead();
  const r = await api('/api/index/artist-fill?name=' + encodeURIComponent(name)).catch(() => null);
  if (!alive()) return;
  if (!r || !r.ok) { pdState.desc = ''; renderPdHead(); return; }
  if (r.cover && !pdState.cover) pdState.cover = r.cover;
  if (r.added > 0 || (r.total || 0) > before) {
    const r2 = await api('/api/index/artist-songs?n=500&name=' + encodeURIComponent(name)).catch(() => null);
    if (!alive()) return;
    if (r2 && r2.ok) {
      pdState.list = (r2.list || []).map(indexSong);
      pdState.count = pdState.list.length;
      pdState.desc = pdState.list.length > before
        ? '已从公开音源补全至 ' + pdState.list.length + ' 首'
        : '';
      renderPdHead();
      renderSimple($('#pdList'), pdState.list, '这个歌手暂时没有可播放的歌曲');
      return;
    }
  }
  pdState.desc = '';
  renderPdHead();
}

/* 收藏 / 取消收藏搜索出来的歌单（按来源归到「网易云歌单」或「QQ 音乐歌单」分类） */
async function toggleSaveSearchPlaylist(p) {
  if (!p || p.source === 'catalog') return;   // 曲库歌单本身就是本地快照，无需收藏
  const from = p.source === 'qq' ? 'qq' : 'netease';
  const pid = String(p.plId || p.rawId || p.id || '');
  const idx = (library.playlists || []).findIndex(x => String(x.srcPlId) === pid && x.importedFrom === from);
  if (idx >= 0) {
    const name = library.playlists[idx].name;
    library.playlists.splice(idx, 1);
    saveLibrary(); renderPlaylists(); renderSearchPlaylists();
    toast('已取消收藏「' + name + '」');
    return;
  }
  // 收藏 = 拉取完整曲目存到本地，之后能直接播（放不了的自动换B 站源）
  toast('正在收藏「' + String(p.name || '').slice(0, 12) + '」…');
  try {
    const ep = from === 'qq'
      ? '/api/qq/playlist?id=' + encodeURIComponent(pid)
      : '/api/nc/playlist?id=' + encodeURIComponent(pid);
    const r = await api(ep);
    const raw = ((r && r.list) || []).filter(s => s && s.id);
    if (!raw.length) { toast('这个歌单没有可读的歌曲'); return; }
    const songs = raw.map(s => Object.assign({}, s, {
      originSource: from, originId: s.id, originTitle: s.title, originArtist: s.author
    }));
    library.playlists.unshift({
      id: 'pl-' + Date.now(),
      name: p.name,
      songs: songs,
      at: Date.now(),
      importedFrom: from,
      srcPlId: pid,
      cover: p.cover || '',
      creator: p.creator || '',
      desc: p.desc || ''
    });
    saveLibrary(); renderPlaylists(); renderSearchPlaylists();
    toast('已收藏「' + p.name.slice(0, 14) + '」，共 ' + songs.length + ' 首');
  } catch (e) {
    toast('收藏失败：' + e.message);
  }
}
const SRC_NAME = { bili: 'B站', netease: '网易云', qq: 'QQ音乐' };
function switchSource(v) {
  if (source === v) return;
  source = v;
  $$('#sourceSeg button').forEach(b => b.classList.toggle('active', b.dataset.v === v));
  syncLoginUI();
  loadDiscover();
  if (view === 'search' && searchKeyword) doSearch(1);
  toast('已切换到' + (SRC_NAME[v] || v) + '音源');
}

/* ---------- 搜索联想 + 搜索历史 ---------- */
let sgTimer = null, sgSeq = 0, sgIndex = -1, sgKw = '', sgHover = false;
let sgLiveTimer = null;        // 边打字边刷新搜索结果的防抖计时器
let lastSearchedKw = '';       // 上一次真正执行过搜索的关键词（空则表示还没搜过）
const sgSongs = new Map();
const sgIdxRows = [];          // 索引联想行（data-sgidx 下标取用，点一下转成正式搜索）

function searchHistory() { return Array.isArray(library.searchHistory) ? library.searchHistory : []; }
function addSearchHistory(kw) {
  kw = String(kw || '').trim();
  if (!kw) return;
  const list = searchHistory().filter(x => String(x).toLowerCase() !== kw.toLowerCase());
  list.unshift(kw);
  library.searchHistory = list.slice(0, 15);
  saveLibrary();
}
function markKw(text, kw) {
  const t = String(text == null ? '' : text), k = String(kw || '');
  if (!k) return esc(t);
  const i = t.toLowerCase().indexOf(k.toLowerCase());
  if (i < 0) return esc(t);
  return esc(t.slice(0, i)) + '<em>' + esc(t.slice(i, i + k.length)) + '</em>' + esc(t.slice(i + k.length));
}
/* 本地命中：我喜欢的 / 最近播放 / 我的歌单 */
function localMatches(kw) {
  const q = String(kw || '').toLowerCase();
  const out = [], seen = new Set();
  const push = (s, tag, weight) => {
    if (!s || !s.title) return;
    if (!(String(s.title).toLowerCase().includes(q) || String(s.author || '').toLowerCase().includes(q))) return;
    if (seen.has(s.id)) return;
    seen.add(s.id); out.push({ song: s, tag, weight });
  };
  (library.favorites || []).forEach((s, i) => push(s, '我喜欢', 200 - i));
  (library.history || []).forEach((s, i) => push(s, '最近播放', 100 - i));
  (library.playlists || []).forEach(p => (p.songs || []).forEach((s, i) => push(s, p.name, 40 - i)));
  out.sort((a, b) => b.weight - a.weight);
  return out.slice(0, 4);
}
function closeSuggest() { const p = $('#suggestPanel'); if (p) p.classList.remove('show'); sgIndex = -1; }
function renderSuggest(kw, local, online, loading, idx) {
  sgSongs.clear();
  sgIdxRows.length = 0;
  let h = '';
  if (local && local.length) {
    h += '<div class="sg-head"><span>我的音乐</span></div>';
    h += local.map(m => {
      sgSongs.set(m.song.id, m.song);
      return '<div class="sg-item" data-sgsong="' + esc(m.song.id) + '">' +
        '<span class="sg-ico">♪</span>' +
        '<div class="sg-main"><div class="sg-t">' + markKw(m.song.title, kw) +
        ' <span style="color:var(--sub);font-size:12px">- ' + esc(m.song.author || '') + '</span></div></div>' +
        '<span class="sg-tag">' + esc(m.tag) + '</span><span class="sg-play">▶</span></div>';
    }).join('');
  }
  // 本地索引（离线 31 万首，毫秒级出，零网络请求）；点一行转成正式搜索去匹配可播放源
  if (idx && idx.list && idx.list.length) {
    idx.list.forEach(it => sgIdxRows.push(it));
    h += '<div class="sg-head"><span>索引曲库</span><span class="sg-tag gray">离线 · 毫秒级</span></div>';
    h += idx.list.map((it, i) => {
      const meta = [it.author, it.sec ? secStr(it.sec) : ''].filter(Boolean).join(' · ');
      return '<div class="sg-item" data-sgidx="' + i + '">' +
        '<span class="sg-ico">♪</span>' +
        '<div class="sg-main"><div class="sg-t">' + markKw(it.title || '', kw) +
        (meta ? ' <span style="color:var(--sub);font-size:12px">- ' + esc(meta) + '</span>' : '') +
        '</div></div><span class="sg-tag gray">索引</span><span class="sg-play">⌕</span></div>';
    }).join('');
  }
  h += '<div class="sg-head"><span>在线音乐</span><span class="sg-tag gray">' + (SRC_NAME[source] || 'B 站') + '</span></div>';
  if (loading) {
    h += '<div class="sg-empty">正在联想…</div>';
  } else if (online && online.length) {
    h += online.map(s => {
      sgSongs.set(s.id, s);
      return '<div class="sg-item" data-sgsong="' + esc(s.id) + '">' +
        '<span class="sg-ico"><img src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"></span>' +
        '<div class="sg-main"><div class="sg-t">' + markKw(s.title, kw) + '</div>' +
        '<div class="sg-sub">' + esc(s.author || '') + (s.duration ? ' · ' + esc(s.duration) : '') + '</div></div>' +
        '<span class="sg-play">▶</span></div>';
    }).join('');
  } else {
    h += '<div class="sg-empty">没有匹配到单曲，按回车查看全部结果</div>';
  }
  h += '<div class="sg-foot"><div class="sg-item" data-sgsearch="' + esc(kw) + '">' +
    '<span class="sg-ico">⌕</span><div class="sg-main"><div class="sg-t">搜索「' + esc(kw) + '」</div></div></div></div>';
  return h;
}
async function openSuggest() {
  const panel = $('#suggestPanel');
  if (!panel) return;
  const kw = ($('#searchInput').value || '').trim();
  sgKw = kw;
  sgIndex = -1;
  if (!kw) {
    const h = searchHistory();
    panel.innerHTML = '<div class="sg-head"><span>搜索历史</span>' + (h.length ? '<button class="sg-clear" data-sgclear="1">清空</button>' : '') + '</div>' +
      (h.length
        ? h.map(k => '<div class="sg-item" data-sghist="' + esc(k) + '"><span class="sg-ico">◷</span>' +
          '<div class="sg-main"><div class="sg-t">' + esc(k) + '</div></div></div>').join('')
        : '<div class="sg-empty">还没有搜索记录<br>输入歌名或歌手试试</div>');
    panel.classList.add('show');
    return;
  }
  const local = localMatches(kw);
  const seq = ++sgSeq;
  panel.innerHTML = renderSuggest(kw, local, null, true);
  panel.classList.add('show');
  // 联想必须跟着音源走：之前 QQ 源也去问B 站的 /api/suggest，
  // 弹出的是B 站歌曲，点进去播放的是 bvid，和 QQ 搜索结果对不上。
  const sgUrl = source === 'netease' ? '/api/nc/suggest'
    : (source === 'qq' ? '/api/qq/search' : '/api/suggest');
  // 本地索引（离线，毫秒级）与在线联想并行：索引先回来就先把「索引曲库」画出来，
  // 不用等在线那一路；在线回来后再补上在线结果。
  let idx = null, onR = null;
  const pIdx = api('/api/index/search?keyword=' + encodeURIComponent(kw) + '&n=6')
    .then(r => { if (r && r.ok && r.list && r.list.length) idx = r; });
  const pOn = api(sgUrl + '?keyword=' + encodeURIComponent(kw))
    .then(r => { onR = r; });
  await Promise.race([pIdx, pOn]);
  if (seq !== sgSeq) return;
  if (idx) { panel.innerHTML = renderSuggest(kw, local, null, true, idx); sgIndex = -1; }
  await Promise.all([pIdx, pOn]);
  if (seq !== sgSeq) return;
  panel.innerHTML = renderSuggest(kw, local, ((onR && onR.list) || []).slice(0, 6), false, idx);
  sgIndex = -1;
}
/* 搜索优先：把全屏歌词、MV、评论、歌单详情这些「盖在内容区上的层」全部收起，
 * 只留搜索界面。注意歌词页是 position:fixed + z-index:30 的浮层，
 * 光切 view 是没用的 —— 浮层还在上面盖着，用户会觉得“搜索毫无反应”。 */
function leaveForSearch() {
  toggleLyric(false);
  // 搜索也**不停 MV**：MV 继续在后台放，用户搜完回来还是同一条。
  // 只退出网页全屏，否则全屏画布会盖住搜索界面。
  if (view === 'mv' && typeof leaveMvStage === 'function') leaveMvStage();
  if (view !== 'search') {
    // 直接跳转，不把中间页压进前进/后退栈：搜索是“新起点”，返回应回到原页面
    go('search', false);
    if (viewStack[viewPos] !== 'search') { viewStack = viewStack.slice(0, viewPos + 1); viewStack.push('search'); viewPos = viewStack.length - 1; }
  }
}
function runSearch(kw, closePanel = true) {
  kw = String(kw || '').trim();
  if (!kw) return;
  // 取消「边打字边刷新」与联想的防抖，避免回车后 450ms 又整轮重搜一次（4 路请求翻倍）
  clearTimeout(sgLiveTimer);
  clearTimeout(sgTimer);
  $('#searchInput').value = kw;
  searchKeyword = kw;
  addSearchHistory(kw);
  if (closePanel) { closeSuggest(); $('#searchInput').blur(); }
  leaveForSearch();
  doSearch(1);
}

/* ---------- 右键菜单 ---------- */
let ctxTarget = null;
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('已复制'); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = t; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('已复制'); } catch (e2) { toast('复制失败'); }
    ta.remove();
  }
}
function songLink(s) {
  const id = String(s.id || '');
  if (id.startsWith('nc-')) return 'https://music.163.com/#/song?id=' + id.slice(3);
  if (id.startsWith('qq-')) return 'https://y.qq.com/n/ryqq/songDetail/' + (s.mid || id.slice(3));
  return 'https://www.bilibili.com/video/' + (s.bvid || id);
}
function ctxMainHtml(s) {
  const liked = isLiked(s.id);
  const isQueue = ctxTarget && ctxTarget.listName === 'queue';
  const isPl = ctxTarget && String(ctxTarget.listName || '').startsWith('pl-');
  return '<div class="ctx-item ctx-primary" data-ctx="play"><span class="ci">' + ico('play', 'fill') + '</span><span class="ct">播放</span></div>' +
    '<div class="ctx-item" data-ctx="next"><span class="ci">' + ico('queue-add') + '</span><span class="ct">下一首播放</span></div>' +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-ctx="like"><span class="ci">' + ico('heart', liked ? 'fill' : '') + '</span><span class="ct">' + (liked ? '取消收藏' : '收藏到我喜欢的') + '</span></div>' +
    '<div class="ctx-item" data-ctx="addpl"><span class="ci">' + ico('listmusic') + '</span><span class="ct">添加到歌单</span><span class="ck">' + ico('fwd') + '</span></div>' +
    '<div class="ctx-item" data-ctx="download"><span class="ci">' + ico('download') + '</span><span class="ct">下载这首</span></div>' +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-ctx="copy"><span class="ci">' + ico('copy') + '</span><span class="ct">复制歌名</span></div>' +
    '<div class="ctx-item" data-ctx="copyurl"><span class="ci">' + ico('link') + '</span><span class="ct">复制链接</span></div>' +
    (isQueue ? '<div class="ctx-sep"></div><div class="ctx-item ctx-danger" data-ctx="qdel"><span class="ci">' + ico('trash') + '</span><span class="ct">从播放队列移除</span></div>' : '') +
    (isPl ? '<div class="ctx-sep"></div><div class="ctx-item ctx-danger" data-ctx="pldel"><span class="ci">' + ico('trash') + '</span><span class="ct">从该歌单移除</span></div>' : '');
}
function ctxPlaylistHtml() {
  const list = library.playlists || [];
  const head = '<div class="ctx-head">添加到歌单</div>';
  const back = '<div class="ctx-sep"></div><div class="ctx-item" data-ctx="back"><span class="ci">' + ico('back') + '</span><span class="ct">返回</span></div>';
  if (!list.length) {
    return head + '<div class="ctx-empty">还没有歌单</div>' +
      '<div class="ctx-item" data-ctxnew="1"><span class="ci">' + ico('plus') + '</span><span class="ct">新建歌单并加入</span></div>' + back;
  }
  return head +
    list.map(p => '<div class="ctx-item" data-ctxpl="' + esc(p.id) + '"><span class="ci">' + ico('music') + '</span><span class="ct">' + esc(p.name) + '</span>' +
      '<span class="ck">' + p.songs.length + ' 首</span></div>').join('') +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-ctxnew="1"><span class="ci">' + ico('plus') + '</span><span class="ct">新建歌单并加入</span></div>' + back;
}
function placeCtx(x, y) {
  const menu = $('#ctxMenu');
  menu.classList.add('show');
  const r = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - r.width - 10));
  const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 10));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}
function openCtx(ev, song, list, index, listName) {
  if (!song) return;
  ctxTarget = { song, list: list || [song], index: index || 0, listName: listName || '' };
  const menu = $('#ctxMenu');
  menu.innerHTML = ctxMainHtml(song);
  menu.style.left = '-9999px'; menu.style.top = '-9999px';
  placeCtx(ev.clientX, ev.clientY);
}
function closeCtx() { const m = $('#ctxMenu'); if (m) m.classList.remove('show'); ctxTarget = null; }
async function ctxAction(act) {
  const ctx = ctxTarget;
  if (!ctx) return;
  const s = ctx.song;
  if (act === 'play') { withGesture(() => playSong(s, ctx.list, ctx.index)); closeCtx(); return; }
  if (act === 'next') {
    if (!queue.length) { queue = [s]; qIndex = 0; renderDrawer(); toast('已放入播放队列'); }
    else {
      const at = Math.max(0, qIndex) + 1;
      queue.splice(at, 0, Object.assign({}, s));
      renderDrawer(); toast('已设为下一首播放');
    }
    closeCtx(); return;
  }
  if (act === 'like') { toggleLike(s); closeCtx(); return; }
  if (act === 'addpl') { $('#ctxMenu').innerHTML = ctxPlaylistHtml(); placeCtx(parseInt($('#ctxMenu').style.left) || 200, parseInt($('#ctxMenu').style.top) || 200); return; }
  if (act === 'back') { $('#ctxMenu').innerHTML = ctxMainHtml(s); return; }
  if (act === 'download') {
    const r = await api('/api/dl/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) });
    toast(r && r.code === 0 ? '已加入下载队列：' + s.title.slice(0, 14) : ((r && r.message) || '下载失败'));
    closeCtx(); return;
  }
  if (act === 'copy') { copyText(s.title); closeCtx(); return; }
  if (act === 'copyurl') { copyText(songLink(s)); closeCtx(); return; }
  if (act === 'qdel') {
    const i = queue.findIndex(x => x.id === s.id);
    if (i >= 0) {
      queue.splice(i, 1);
      if (i < qIndex) qIndex--;
      if (qIndex >= queue.length) qIndex = queue.length - 1;
      renderDrawer(); toast('已从队列移除');
    }
    closeCtx(); return;
  }
  if (act === 'pldel') {
    const p = library.playlists.find(x => x.id === ctx.listName);
    if (p) {
      p.songs = p.songs.filter(x => x.id !== s.id);
      saveLibrary(); renderPlaylists(); renderCurrentViews(); toast('已从歌单移除');
    }
    closeCtx(); return;
  }
  closeCtx();
}
function ctxAddToPlaylist(plId) {
  const ctx = ctxTarget;
  const p = library.playlists.find(x => x.id === plId);
  if (!p || !ctx) { closeCtx(); return; }
  if (p.songs.some(x => x.id === ctx.song.id)) { toast('这首已经在歌单里了'); closeCtx(); return; }
  p.songs.push(Object.assign({}, ctx.song));
  saveLibrary(); renderPlaylists(); toast('已加入歌单「' + p.name + '」');
  closeCtx();
}
function ctxNewPlaylist() {
  const ctx = ctxTarget;
  if (!ctx) { closeCtx(); return; }
  const name = '我的歌单 ' + ((library.playlists || []).length + 1);
  const p = { id: 'pl-' + Date.now(), name, songs: [Object.assign({}, ctx.song)], at: Date.now() };
  library.playlists = library.playlists || [];
  library.playlists.unshift(p);
  saveLibrary(); renderPlaylists();
  toast('已新建歌单「' + name + '」并加入 1 首');
  closeCtx();
}

/* ---------- 事件绑定 ---------- */
// 临时诊断：把真实点击的来龙去脉记到应用日志里（problem：无法从外部判断用户点了什么）
function _dlg(msg) {
  try {
    fetch('/api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'error', source: 'cleartest', message: msg })
    });
  } catch (e) {}
}

let _clearGuard = 0;
// 供 HTML 内联 onmousedown 调用（最后一道兜底，哪怕事件绑定全丢也能清空）
window.__clearSearch = function () { _dlg('inline 触发'); try { clearSearchBox(); } catch (e) { _dlg('inline 异常 ' + e.message); } };
function clearSearchBox() {
  _dlg('进入 clearSearchBox, 清前 value=' + JSON.stringify(($('#searchInput') || {}).value));
  // mousedown 和 click 都会走到这里，用短时间去重避免逻辑跑两遍
  const now = Date.now();
  if (now - _clearGuard < 300) return;
  _clearGuard = now;
    $('#searchInput').value = '';
    searchKeyword = ''; lastSearchedKw = ''; searchPage = 1;
    clearTimeout(sgLiveTimer);
    // 清空要连带复位聚合状态，否则下次搜索会带着旧的列数据
    mixState = { catalog: [], qq: [], nc: [], bili: [], more: { catalog: true, qq: true, nc: true, bili: true } };
    mixFilter = 'all';
    plMix = { catalog: [], qq: [], nc: [], more: { catalog: true, qq: true, nc: true } };
    arMix = { catalog: [], qq: [], nc: [], more: { catalog: true, qq: true, nc: true }, err: { catalog: '', qq: '', nc: '' } };
    window._searchResults = []; searchPlResults = []; searchArResults = [];
    srchMore = false; srchBusy = false; srchTotal = 0;
    const list = $('#searchList');
    if (list) { list.innerHTML = ''; list.style.display = ''; }
    const plGrid = $('#searchPlGrid');
    if (plGrid) { plGrid.innerHTML = ''; plGrid.style.display = 'none'; }
    closeSuggest();
    // 回到发现页：只把搜索结果清空而仍停在空白搜索页，看起来就像"点了没反应"
    if (view === 'search') go('discover', false);
    $('#searchInput').focus();
    _dlg('清空完成, 清后 value=' + JSON.stringify(($('#searchInput') || {}).value));
}


function bind() {
  $$('.nav-item').forEach(b => b.onclick = () => go(b.dataset.view));
  // 云端歌单页内分类标签（QQ 音乐歌单 / 网易云歌单）：同一入口下切换，不新增历史记录
  $$('.cloud-tabs .cloud-tab').forEach(b => b.onclick = () => go(b.dataset.cloud, false));
  // 发现页「榜单歌曲」分段标签
  $$('#discTabs .disc-tab').forEach(b => b.onclick = () => setDiscTab(b.dataset.tab));
  // 设置页左侧分组导航：点击滚动到对应卡片
  $$('#settingsNav .sn-item').forEach(b => b.onclick = () => {
    const sec = b.dataset.sec;
    $$('#settingsNav .sn-item').forEach(x => x.classList.toggle('on', x === b));
    const card = $('#sec-' + sec);
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#btnBack').onclick = back; $('#btnForward').onclick = forward;
  $('#pdBack').onclick = back;
  $('#pdPlayAll').onclick = () => { const l = pdState.list; if (l.length) withGesture(() => playSong(l[0], l, 0)); else toast('这个歌单还没有歌曲'); };
  $('#pdShuffle').onclick = () => {
    const l = pdState.list;
    if (!l.length) { toast('这个歌单还没有歌曲'); return; }
    const i = Math.floor(Math.random() * l.length);
    userWantsPlay = true; playSong(l[i], l, i); toast('随机播放：' + l[i].title);
  };
  $('#btnTheme').onclick = () => { library.settings.theme = library.settings.theme === 'dark' ? 'light' : 'dark'; applyTheme(); saveLibrary(); };
  $('#settingTheme').onclick = $('#btnTheme').onclick;
  bindHotkeys();   // 全局快捷键录制 / 开关 / 恢复默认

  // 输入只做联想（不自动搜索、不刷新结果）：回车或点条目才真正搜索，避免打字阶段把搜索页刷得跳来跳去
  $('#searchInput').addEventListener('input', e => {
    searchKeyword = e.target.value.trim();
    // 打字阶段**不跳转页面**：只弹联想。真正切到搜索页由回车（runSearch）触发，
    // 这样在歌词页/MV 页边看边打字时不会突然被弹走，体验更稳。
    clearTimeout(sgTimer);
    sgTimer = setTimeout(openSuggest, 200);
    // 打字阶段不发任何搜索请求：之前搜过的结果先留在页面上，按回车才刷新
    clearTimeout(sgLiveTimer);
    sgLiveTimer = null;
  });
  $('#searchInput').addEventListener('focus', () => {
    // 聚焦只负责把搜索框自己的联想弹出来，不切页面（切页面交给回车）
    if (!$('#searchInput').value.trim()) { clearTimeout(sgTimer); openSuggest(); }
    else if (!$('#suggestPanel').classList.contains('show')) openSuggest();
  });
  $('#searchInput').addEventListener('blur', () => { setTimeout(() => { if (!sgHover) closeSuggest(); }, 140); });
  // 输入法组字状态：组字过程中绝不能拦截按键，否则中文拼音上不了屏
  let imeOn = false;
  $('#searchInput').addEventListener('compositionstart', () => { imeOn = true; });
  $('#searchInput').addEventListener('compositionend', () => { imeOn = false; });
  $('#searchInput').addEventListener('keydown', e => {
    if (e.isComposing || imeOn || e.keyCode === 229) return;   // 交给输入法处理
    const items = $$('#suggestPanel .sg-item');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return;
      e.preventDefault();
      sgIndex = e.key === 'ArrowDown'
        ? Math.min(items.length - 1, sgIndex + 1)
        : Math.max(0, sgIndex - 1);
      items.forEach((n, i) => n.classList.toggle('sg-active', i === sgIndex));
      if (items[sgIndex]) items[sgIndex].scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Escape') { closeSuggest(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (sgIndex >= 0 && items[sgIndex]) { items[sgIndex].click(); return; }
      runSearch($('#searchInput').value.trim());
    }
  });
  // 面板内点击：阻止 input 失焦，避免面板在点击前被关掉
  $('#suggestPanel').addEventListener('mousedown', e => { sgHover = true; e.preventDefault(); });
  document.addEventListener('mouseup', () => { sgHover = false; });
  $('#suggestPanel').addEventListener('click', e => {
    const clr = e.target.closest('[data-sgclear]');
    if (clr) { library.searchHistory = []; saveLibrary(); openSuggest(); return; }
    const hist = e.target.closest('[data-sghist]');
    if (hist) { runSearch(hist.dataset.sghist); return; }
    const go2 = e.target.closest('[data-sgsearch]');
    if (go2) { runSearch(go2.dataset.sgsearch); return; }
    const ix = e.target.closest('[data-sgidx]');
    if (ix) {
      const it = sgIdxRows[+ix.dataset.sgidx];
      if (it) {
        // 多歌手用「/、,&」串在一起，取第一位做搜索词，结果更准、搜索历史也干净
        const first = String(it.author || '').split(/\s*[\/、,，&]\s*/).filter(Boolean)[0] || '';
        runSearch(((it.title || '') + (first ? ' ' + first : '')).trim());
      }
      return;
    }
    const row = e.target.closest('[data-sgsong]');
    if (row) {
      const s = sgSongs.get(row.dataset.sgsong);
      if (s) { addSearchHistory(sgKw); closeSuggest(); $('#searchInput').blur(); withGesture(() => playInsert(s)); }
    }
  });
  // 清空按钮：用 document 级事件委托 + 捕获阶段。
  // 之前绑在元素自己身上，一旦上层有元素（建议面板/浮层）吃到事件，
  // 按钮就收不到点击，表现就是"点了没反应"。放在捕获阶段最外层，谁都拦不住。
  document.addEventListener('mousedown', e => {
    const btn = e.target && e.target.closest ? e.target.closest('#searchClear') : null;
    _dlg('捕获 mousedown target=' + (e.target && e.target.id || e.target && e.target.className || '?') + ' hit=' + !!btn);
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    clearSearchBox();
  }, true);
  document.addEventListener('click', e => {
    const btn = e.target && e.target.closest ? e.target.closest('#searchClear') : null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    clearSearchBox();
  }, true);
  // 键盘 Esc 也能清空，作为备用手段
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.activeElement === $('#searchInput')) {
      clearSearchBox();
    }
  });

  // 右键菜单
  document.addEventListener('contextmenu', e => {
    const plCard = e.target.closest('.pl-card');
    if (plCard) { e.preventDefault(); openPlCtx(e, plCard.dataset.id); return; }
    const row = e.target.closest('.song-row');
    const card = e.target.closest('.song-card');
    const drow = e.target.closest('.drawer-row');
    if (row) {
      e.preventDefault();
      const list = getList(row.dataset.list) || [];
      const i = Number(row.dataset.i);
      // 歌单详情页的元素 id 是 'pdList'，但"移出歌单"需要真正的歌单 id（pl-xxx），
      // 这里换成 pdState.id，否则右键菜单永远不会出现「从该歌单移除」。
      let ln = row.dataset.list;
      if (ln === 'pdList' && pdState && pdState.kind === 'local' && pdState.id) ln = pdState.id;
      openCtx(e, list[i], list, i, ln);
      return;
    }
    if (card) {
      e.preventDefault();
      const list = getList(card.dataset.list) || [];
      const i = Number(card.dataset.i);
      openCtx(e, list[i], list, i, card.dataset.list);
      return;
    }
    if (drow) {
      e.preventDefault();
      const i = Number(drow.dataset.i);
      openCtx(e, queue[i], queue, i, 'queue');
    }
  });
  $('#ctxMenu').addEventListener('click', e => {
    const plc = e.target.closest('[data-plctx]');
    if (plc) { plCtxAction(plc.dataset.plctx); return; }
    const add = e.target.closest('[data-ctxpl]');
    if (add) { ctxAddToPlaylist(add.dataset.ctxpl); return; }
    if (e.target.closest('[data-ctxnew]')) { ctxNewPlaylist(); return; }
    const it = e.target.closest('[data-ctx]');
    if (it) ctxAction(it.dataset.ctx);
  });
  document.addEventListener('mousedown', e => {
    if (!e.target.closest('#ctxMenu') && !e.target.closest('.song-row, .song-card, .drawer-row')) closeCtx();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeCtx(); });
  $('#content').addEventListener('scroll', closeCtx, { passive: true });
  window.addEventListener('resize', closeCtx);
  $('#searchPrev').onclick = () => { if (searchPage > 1) doSearch(searchPage - 1); };
  $('#searchNext').onclick = () => doSearch(searchPage + 1);
  // 搜索类型切换：歌曲 / 歌单
  $$('#searchTabs .st-tab').forEach(t => {
    t.onclick = () => {
      const v = t.dataset.st;
      if (searchType === v) return;
      searchType = v;
      $$('#searchTabs .st-tab').forEach(x => x.classList.toggle('on', x.dataset.st === v));
      // 歌单已是 QQ + 网易云双源聚合，不再需要"仅支持某音源"的提示
      const hint = $('#stHint');
      if (hint) hint.textContent = '';
      if (searchKeyword) doSearch(1);
    };
  });

  document.addEventListener('click', e => {
    // 作者名点击 → 歌手页（优先级最高：不能落到整行点播/收藏上）
    const arEl = e.target.closest ? e.target.closest('[data-ar]') : null;
    if (arEl) { e.preventDefault(); e.stopPropagation(); openArtistByName(arEl.dataset.ar); return; }
    const like = e.target.closest('[data-like]');
    if (like) { e.stopPropagation(); const id = like.dataset.like; const s = (getList(like.closest('.song-row') ? like.closest('.song-row').dataset.list : '') || []).find(x => x.id === id) || current; toggleLike(s); return; }
    const card = e.target.closest('.song-card');
    if (card) { const list = getList(card.dataset.list); withGesture(() => playSong(list[Number(card.dataset.i)], list, Number(card.dataset.i))); return; }
    const row = e.target.closest('.song-row');
    if (row) {
      const list = getList(row.dataset.list);
      const idx = Number(row.dataset.i);
      const song = list[idx];
      if (!song) return;
      // 搜索结果里的单曲用插播：放完回到原来在听的歌单
      if (row.dataset.list === 'searchList' && queue.length) { withGesture(() => playInsert(song)); return; }
      withGesture(() => playSong(song, list, idx)); return;
    }
    const folder = e.target.closest('.folder-card');
    if (folder) {
      if (folder.dataset.qqid) openQqPlaylist(folder.dataset.qqid);
      else if (folder.dataset.ncid) openNcPlaylist(folder.dataset.ncid);
      else openBiliFav(folder.dataset.id);
      return;
    }
    const dlPlay = e.target.closest('[data-dlplay]');
    if (dlPlay) { const t = dlTasks.find(x => x.id === dlPlay.dataset.dlplay); if (t && t.file) { audio.src = '/api/dl/file?id=' + t.id; audio.play().catch(() => {}); } return; }
    const dlCancel = e.target.closest('[data-dlcancel]');
    if (dlCancel) { api('/api/dl/cancel?id=' + dlCancel.dataset.dlcancel); return; }
    const dlRemove = e.target.closest('[data-dlremove]');
    if (dlRemove) { api('/api/dl/remove?id=' + dlRemove.dataset.dlremove).then(() => renderDownloads()); return; }
    const preset = e.target.closest('[data-preset]');
    if (preset) { const g = EQ_PRESETS[preset.dataset.preset]; library.settings.eqGains = g.slice(); library.settings.eqPreset = preset.dataset.preset; saveLibrary(); renderEq(); return; }
    const plMore = e.target.closest('[data-plmore]');
    if (plMore) { openPlCtx(e, plMore.dataset.plmore); return; }
    const pl = e.target.closest('.pl-card');
    if (pl) {
      if (plManage) { togglePlSel(pl.dataset.id); return; }
      const p = plById(pl.dataset.id); if (p) openLocalPlaylist(p); return;
    }
    const lyricLine = e.target.closest('.lyric-line');
    if (lyricLine) { const l = lyricLines[Number(lyricLine.dataset.i)]; if (l && audio.src) { audio.currentTime = l.t; withGesture(() => audio.play().catch(() => {})); } }
  });

  $('#btnPlay').onclick = () => withGesture(togglePlay);
  $('#btnPrev').onclick = () => withGesture(prev);
  $('#btnNext').onclick = () => withGesture(() => next(true));
  // 任何一次真实点击/按键都刷新"最近一次用户手势"时间戳（媒体键/自动流程不经过这里）
  ['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
    document.addEventListener(ev, () => { armedAt = Date.now(); }, true));
  $('#btnMode').onclick = cycleMode;
  $('#btnLike').onclick = () => toggleLike(current);
  $('#btnComment').onclick = () => openComments(current);
  $('#btnDownload').onclick = startCurrentDownload;
  $('#btnEqTag').onclick = () => go('eq');
  $('#btnVol').onclick = () => {
    audio.muted = !audio.muted;
    $('#btnVol').style.opacity = audio.muted ? '.42' : '';
    toast(audio.muted ? '已静音' : '已取消静音');
  };
  // 歌词入口：点底部封面进入歌曲详情 / 歌词二级页（原底部“词”按钮已去掉）
  $('#pCover').onclick = () => {
    if (!current) { toast('先在发现页或搜索页选一首歌'); return; }
    switchLyTab('lyric');
    toggleLyric(true);
  };
  $('#lyricClose').onclick = () => toggleLyric(false);
  $('#lyComment').onclick = () => openComments(current);
  if ($('#lyRematch')) $('#lyRematch').onclick = () => rematchLyric();
  $$('.ly-tabs button').forEach(b => b.onclick = () => switchLyTab(b.dataset.ly));
  $('#cmBack').onclick = () => back();
  $('#cmMore').onclick = () => loadComments(cmState.page + 1);

  /* MV */
  $('#btnMv').onclick = () => {
    if ($('#btnMv').disabled) return;
    openMv(current);
  };
  $('#mvBack').onclick = () => back();
  $('#mvFallback').onclick = () => {
    // 兜底：按B 站视频重新解析一次（有些歌的 cid 变了，重取即可）
    const s = mvState.song;
    if (!s) return;
    $('#mvEmpty').style.display = 'none';
    $('#mvLoading').style.display = 'flex';
    $('#mvLoadText').textContent = '正在重新解析…';
    loadMv('');
  };
  $('#mvFull').onclick = () => {
    const st = document.querySelector('.mv-stage');
    if (!st) return;
    const on = st.classList.toggle('mv-fs');
    setIco('#mvFull', on ? 'mv' : 'expand');
    $('#mvFull').title = on ? '退出全屏' : '网页全屏';
  };
  $('#mvComment').onclick = () => openComments(mvState.song || current);
  $('#mvVideo').onclick = () => {
    const v = $('#mvVideo');
    if (v.paused) v.play().catch(() => {}); else v.pause();
  };
  $('#mvQualities').onclick = e => {
    const b = e.target.closest('button[data-q]');
    if (!b) return;
    const key = b.dataset.q;
    if (!key || key === mvState.activeKey) return;
    mvState.activeKey = key;
    renderMvQualities();
    loadMv(key);
  };

  /* 顶栏空白处拖动窗口：pointer capture 跟随 + 每帧合并，避免消息洪泛导致卡顿 */
  const hostPost = msg => { try { window.chrome && window.chrome.webview && window.chrome.webview.postMessage(msg); } catch (e) {} };
  const barHit = el => el && el.closest && el.closest('.topbar') && !el.closest('input,button,a,textarea,select,.search-wrap,.suggest-panel');
  let dragOn = false, dragLast = null, dragRaf = 0;
  const flushDrag = () => {
    dragRaf = 0;
    if (dragOn && dragLast) hostPost({ type: 'dragmove', x: dragLast.x, y: dragLast.y });
  };
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !barHit(e.target)) return;
    dragOn = true; dragLast = null;
    hostPost({ type: 'dragstart', x: e.screenX, y: e.screenY });
    try { document.documentElement.setPointerCapture(e.pointerId); } catch (_) {}
  }, true);
  document.addEventListener('pointermove', e => {
    if (!dragOn) return;
    dragLast = { x: e.screenX, y: e.screenY };
    if (!dragRaf) dragRaf = requestAnimationFrame(flushDrag);
  }, true);
  const endDrag = () => {
    if (!dragOn) return;
    dragOn = false; dragLast = null;
    if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
    hostPost({ type: 'dragend' });
  };
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  window.addEventListener('blur', endDrag);
  document.addEventListener('dblclick', e => {
    if (!barHit(e.target)) return;
    hostPost({ type: 'dragdbl' });
  }, true);
  $('#btnDrawer').onclick = () => $('#drawer').classList.toggle('show');
  $('#drawerClose').onclick = () => $('#drawer').classList.remove('show');
  // 进度条：MV 页拖的是视频进度，其他时候拖音频
  $('#seek').addEventListener('input', e => {
    const m = activeMedia();
    const d = (m && isFinite(m.duration)) ? m.duration : 0;
    $('#curTime').textContent = secStr(d * e.target.value / 1000);
  });
  $('#seek').addEventListener('change', e => {
    const m = activeMedia();
    const d = (m && isFinite(m.duration)) ? m.duration : 0;
    if (!d) return;
    try { m.currentTime = d * e.target.value / 1000; } catch (x) {}
    if (m === audio) updateLyricHighlight();
  });
  // 音量一并落盘：以前每次启动都回到 80%，调过音量的用户每次都要重调
  $('#volume').addEventListener('input', e => {
    audio.volume = Number(e.target.value) / 100;
    library.settings.volume = Number(e.target.value);
    saveLibrary();
  });
  $('#drawerList').addEventListener('click', e => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); queue.splice(Number(del.dataset.del), 1); if (qIndex >= queue.length) qIndex = queue.length - 1; renderDrawer(); return; }
    const arEl = e.target.closest('[data-ar]');
    if (arEl) { e.preventDefault(); e.stopPropagation(); openArtistByName(arEl.dataset.ar); return; }
    const row = e.target.closest('.drawer-row');
    if (row) withGesture(() => playSong(queue[Number(row.dataset.i)], queue, Number(row.dataset.i)));
  });
  // 「随便听听」按钮已在改版中并入今日推荐大卡（hero 位置被卡片占据），
  // 这里保留逻辑但加存在性判断，避免空引用报错；同时暴露成全局函数供大卡调用。
  const heroPlayHandler = async () => {
    // 走设置里选定的音源（默认多源混合随机），不再固定只取B 站
    toast('正在挑选音乐…');
    const batch = await fetchRadioBatch();
    let list = batch.list.slice();
    if (list.length < 3) {
      // 当前源没取到就退回页面已有的池子，别让按钮点了没反应
      list = (window._popular || window._rank || []).slice();
      if (!list.length) { toast('曲库还没准备好，稍后再试'); return; }
    }
    // 从列表里随机起点，避免每次都从第一首开始
    const start = Math.floor(Math.random() * Math.min(list.length, 10));
    const rot = list.slice(start).concat(list.slice(0, start));
    withGesture(() => playSong(rot[0], rot, 0));
    if ((window._popular || []).length < 5) {
      window._popular = list.slice(0, 20);
      renderSimple($('#popularList'), window._popular, '暂无热门音乐');
    }
    setTimeout(() => toast('随便听听：来自「' + (batch.from || '本地列表') + '」，队列 ' + rot.length + ' 首'), 700);
  };
  const heroBtn = $('#heroPlay');
  if (heroBtn) heroBtn.onclick = heroPlayHandler;
  window.__radioPlay = heroPlayHandler;   // 供「今日推荐」大卡复用
  /* 发现页「查看全部 ›」：打开对应中文榜单歌单（热歌/新歌/飙升等） */
  $$('.more-btn[data-chart]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.chart;
      const c = (window._charts || []).find(x => x.id === id);
      openCatalogPlaylist(id, c || {});
    };
  });
  if ($('#rankMore')) $('#rankMore').onclick = () => { go('search'); $('#searchInput').value = '音乐'; searchKeyword = '音乐'; doSearch(1); };
  /* 新建歌单：弹输入框让用户起名，建出来就是空歌单，归到「我的歌单」分类。
   * 不带 importedFrom 字段 = 本地歌单，分组时自然落到「我的歌单」。 */
  if ($('#btnNewPlaylist')) $('#btnNewPlaylist').onclick = async () => {
    const name = await askText({
      title: '新建歌单',
      ok: '创建',
      placeholder: '给歌单起个名字，例如：通勤循环',
      value: ''
    });
    if (!name) return;
    const pl = {
      id: 'pl-' + Date.now(),
      name: name.trim(),
      songs: [],
      at: Date.now()
    };
    library.playlists.unshift(pl);
    saveLibrary();
    renderPlaylists();
    toast('已新建歌单「' + pl.name + '」，右键可删除或重命名');
    // 新建后自动展开「我的歌单」分组，让用户看到刚建的那个
    library.settings.plCollapsed = library.settings.plCollapsed || {};
    library.settings.plCollapsed.local = false;
    saveLibrary();
    renderPlaylists();
  };
  // 一键导入网易云 / QQ 音乐歌单
  if ($('#btnImportNc')) $('#btnImportNc').onclick = () => openImport('nc');
  if ($('#btnImportQq')) $('#btnImportQq').onclick = () => openImport('qq');
  if ($('#importClose')) $('#importClose').onclick = () => $('#importModal').classList.remove('show');
  if ($('#importDo')) $('#importDo').onclick = doImport;
  // 全选 / 取消全选
  if ($('#importAll')) {
    $('#importAll').onchange = e => {
      const on = e.target.checked;
      importPicked = new Set();
      $$('#importList .import-row').forEach(row => {
        row.classList.toggle('on', on);
        if (on) importPicked.add(row.dataset.id);
      });
      syncImportSel();
    };
  }
  if ($('#importModal')) $('#importModal').onclick = e => {
    if (e.target.id === 'importModal') $('#importModal').classList.remove('show');
  };
  // 歌单管理 / 批量管理
  $('#btnPlManage').onclick = () => setPlManage(!plManage);
  $('#plBulkDone').onclick = () => setPlManage(false);
  $('#plSelAll').onchange = e => {
    plSel.clear();
    if (e.target.checked) (library.playlists || []).forEach(p => plSel.add(p.id));
    renderPlaylists();
  };
  $('#plBulkDel').onclick = () => {
    if (!plSel.size) { toast('先勾选要删除的歌单'); return; }
    deletePlaylists(Array.from(plSel));
  };
  $('#plBulkMerge').onclick = () => mergeSelectedPlaylists();
  /* 侧栏账号胶囊：点开是多源登录面板（三列并排，各扫各的） */
  $('#btnLogin').onclick = () => openLoginHub();
  if ($('#hubClose')) $('#hubClose').onclick = () => { hubStopAll(); $('#loginHub').classList.remove('show'); };
  if ($('#loginHub')) $('#loginHub').onclick = e => {
    if (e.target === $('#loginHub')) { hubStopAll(); $('#loginHub').classList.remove('show'); }
  };
  $('#settingLoginBtn').onclick = async () => {
    if ((await api('/api/status')).logged) { await api('/api/logout'); syncLoginUI(); toast('已退出B 站登录'); }
    else openLogin('bili');
  };
  $('#ncSettingLoginBtn').onclick = async () => {
    if ((await api('/api/nc/status')).logged) { await api('/api/nc/logout'); syncLoginUI(); toast('已退出网易云登录'); }
    else openLogin('netease');
  };
  if ($('#qqSettingLoginBtn')) $('#qqSettingLoginBtn').onclick = async () => {
    const st = await api('/api/qq/status');
    /* 本地有 cookie 但已过期（expired）→ 按钮显示的是「重新登录」，点了应该走登录，
     * 不该走"退出登录"分支（不然用户点了等于白点）。 */
    if (st && st.logged && !st.expired) { await api('/api/qq/logout'); syncLoginUI(); toast('已退出QQ 音乐登录'); if (view === 'qq-fav') loadQqFolders(); }
    else openLogin('qq');
  };
  $$('#sourceSeg button').forEach(b => b.onclick = () => switchSource(b.dataset.v));
  $('#modalClose').onclick = closeLogin;
  $('#qrRefresh').onclick = refreshQR;
  if ($('#btnBrowserLogin')) $('#btnBrowserLogin').onclick = () => {
    if (loginPlatform === 'qq') qqBrowserLogin();
    else if (loginPlatform === 'bili') biliBrowserLogin();
    else neteaseBrowserLogin();
  };
  if ($('#btnPasteToggle')) $('#btnPasteToggle').onclick = () => {
    const box = $('#pasteBox');
    box.style.display = box.style.display === 'none' ? 'block' : 'none';
  };
  if ($('#btnPasteSave')) $('#btnPasteSave').onclick = () => {
    if (loginPlatform === 'qq') qqPasteCookie();
    else if (loginPlatform === 'bili') biliPasteCookie();
    else neteasePasteCookie();
  };
  $('#loginModal').addEventListener('click', e => { if (e.target.id === 'loginModal') closeLogin(); });
  $('#settingQuality').onchange = e => { library.settings.quality = e.target.value === 'exhigh' || e.target.value === 'lossless' || e.target.value === 'higher' ? e.target.value : Number(e.target.value); saveLibrary(); toast('音质设置已保存，下次播放生效'); };
  (function bindDesktopLyric() {
    const btn = $('#settingDesktopLyric');
    if (!btn) return;
    btn.onclick = () => {
      // 在普通浏览器里没有外壳，桌面歌词不可用
      if (!hasWebView()) { toast('桌面歌词需要在应用里使用'); return; }
      setDesktopLyric(!desktopLyricOn);
    };

    // 底部播放栏的「词」按钮（和QQ 音乐一致，随手开关）
    const barBtn = $('#btnDesktopLyric');
    if (barBtn) {
      barBtn.onclick = () => {
        if (!hasWebView()) { toast('桌面歌词需要在应用里使用'); return; }
        setDesktopLyric(!desktopLyricOn);
      };
    }

    const saveDl = patch => {
      library.settings.desktopLyric = Object.assign(dlStyle(), patch);
      saveLibrary();
      if (desktopLyricOn) pushDlStyle();
    };

    const fs = $('#dlFontSize'), fsVal = $('#dlFontSizeVal');
    const op = $('#dlOpacity'), opVal = $('#dlOpacityVal');
    const ln = $('#dlLines'), lk = $('#dlLock');

    // 关闭行为：每次询问 / 最小化到托盘 / 直接退出
    const ca = $('#closeAction');
    if (ca) {
      ca.value = library.settings.closeAction || 'ask';
      ca.onchange = e => {
        library.settings.closeAction = e.target.value;
        // 选了具体行为就同时标记"不再提醒"，否则设置这项就没意义了
        library.settings.closeDontAsk = e.target.value !== 'ask';
        saveLibrary();
        // 同时立刻推给外壳，避免关窗口时防抖还没写盘
        postToShell({ type: 'closePref', action: e.target.value, dontAsk: e.target.value !== 'ask' });
        const sub = $('#closeActionSub');
        if (sub) sub.textContent = e.target.value === 'ask' ? '每次关闭都会询问'
          : (e.target.value === 'tray' ? '关闭时收进系统托盘，继续放歌' : '关闭时直接退出程序');
      };
      const sub = $('#closeActionSub');
      const v = ca.value;
      if (sub) sub.textContent = v === 'ask' ? '每次关闭都会询问'
        : (v === 'tray' ? '关闭时收进系统托盘，继续放歌' : '关闭时直接退出程序');
    }

    if (fs) {
      fs.value = String(dlStyle().fontSize);
      if (fsVal) fsVal.textContent = fs.value;
      fs.oninput = e => {
        if (fsVal) fsVal.textContent = e.target.value;
        saveDl({ fontSize: Number(e.target.value) });   // 拖动实时生效
      };
    }
    if (op) {
      op.value = String(Math.round(dlStyle().opacity * 100));
      if (opVal) opVal.textContent = op.value + '%';
      op.oninput = e => {
        if (opVal) opVal.textContent = e.target.value + '%';
        saveDl({ opacity: Number(e.target.value) / 100 });
      };
    }
    // 两种颜色：歌词本身 + 播放进度
    const tc = $('#dlTextColor'), tcVal = $('#dlTextColorVal');
    const lc = $('#dlLitColor'), lcVal = $('#dlLitColorVal');
    if (tc) {
      tc.value = dlStyle().textColor;
      if (tcVal) tcVal.textContent = tc.value.toUpperCase();
      tc.oninput = e => {
        const v = e.target.value.toUpperCase();
        if (tcVal) tcVal.textContent = v;
        saveDl({ textColor: v });
      };
    }
    if (lc) {
      lc.value = dlStyle().litColor;
      if (lcVal) lcVal.textContent = lc.value.toUpperCase();
      lc.oninput = e => {
        const v = e.target.value.toUpperCase();
        if (lcVal) lcVal.textContent = v;
        saveDl({ litColor: v });
      };
    }
    if (ln) {
      ln.value = dlStyle().twoLines ? '2' : '1';
      ln.onchange = e => saveDl({ twoLines: e.target.value === '2' });
    }
    if (lk) {
      lk.checked = dlStyle().locked;
      lk.onchange = e => {
        saveDl({ locked: e.target.checked });
        if (desktopLyricOn) toast(e.target.checked ? '歌词已锁定，鼠标可穿透' : '歌词已解锁，可拖动');
      };
    }
  })();
  $('#eqEnable').onchange = e => { library.settings.eqEnabled = e.target.checked; saveLibrary(); if (e.target.checked) initAudioEq(); eqEnabled = e.target.checked; applyEq(); };

  // 音量统一开关：默认开启（关闭后增益节点恒为 1，等于不处理）
  const loudSw = $('#loudNormalize');
  if (loudSw) {
    const on = library.settings.loudnessNormalize !== false;
    loudSw.checked = on;
    loudSw.onchange = e => {
      library.settings.loudnessNormalize = e.target.checked;
      saveLibrary();
      if (e.target.checked) {
        if (!audioCtx) { try { initAudioEq(); } catch (err) {} }
        // 用平滑过渡，别"啪"一下把音量从 1 跳到 1.75（用户体感就是"突然变大"）
        applyLoudGain(current);
        toast('已开启音量统一');
      } else {
        if (loudGainNode) { try { loudGainNode.gain.value = 1; } catch (err) {} }
        toast('已关闭音量统一');
      }
      // 下次切歌/重播会按开关状态重新应用（loudNormalizeOn 为 false 时恒按 1）
      const sub = $('#loudSub');
      if (sub) sub.textContent = e.target.checked
        ? '拉平不同音源的音量差异；每首歌首次播放会采样一次，之后直接应用'
        : '已关闭，各音源按原始音量播放';
    };
  }
  $('#eqReset').onclick = () => { library.settings.eqGains = EQ_PRESETS['原声'].slice(); library.settings.eqPreset = '原声'; saveLibrary(); renderEq(); };
  $('#eqBands').addEventListener('input', e => {
    const b = e.target.closest('[data-eq]'); if (!b) return;
    const gains = (library.settings.eqGains || EQ_PRESETS['原声']).slice();
    gains[Number(b.dataset.eq)] = Number(b.value);
    library.settings.eqGains = gains; library.settings.eqPreset = '';
    b.nextElementSibling.textContent = (b.value > 0 ? '+' : '') + b.value + 'dB';
    saveLibrary(); applyEq();
  });
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowRight' && e.altKey) next(true);
    if (e.code === 'ArrowLeft' && e.altKey) prev();
  });
}

/* 启动预选：从多源随便挑一首歌放进播放条，但不播放。
 * 只设置 current 并刷新 UI；audio 不 load、不 play，所以不会出声、也不会消耗流量。 */
let _startupPicked = false;
async function pickStartupSong() {
  if (_startupPicked || current) return;   // 已有当前歌曲就别覆盖
  _startupPicked = true;
  // 说明：这里只是"启动时放条空歌在播放条上"，别动 current/queue/audio。
  // 之前有个坑：如果启动过一会儿（网络慢）才回来，而此时用户已经点了歌，
  // 这里把 presetSong 设上了 —— 之后再按播放/下一首会读到它，行为莫名。
  // 所以回来时再检查一次：用户已经开播了就别设。


  const pool = [];
  // 三个源各拿一小批候选，任一成功即可
  const tryPush = (r, key) => {
    const list = (r && (r.list || r.songs)) || [];
    list.slice(0, 12).forEach(x => { if (x && x.id && x.title) pool.push(x); });
  };
  const [qq, nc, bili] = await Promise.all([
    fetchSafe(() => api('/api/qq/toplist?id=26')),
    fetchSafe(() => api('/api/nc/recommend')),
    fetchSafe(() => api('/api/recommend'))
  ]);
  tryPush(qq);
  tryPush(nc);
  if (bili) { tryPush({ list: bili.popular || bili.rank || [] }); }

  if (!pool.length) return;
  if (current || audio.src) return;   // 回来时用户已经点歌开播了，别再设"启动预设"
  const pick = pool[Math.floor(Math.random() * pool.length)];
  if (!pick || !pick.id) return;

  // 关键：只记到 presetSong 并刷新播放条，绝不碰 current / queue / audio，
  // 否则会触发播放流程把歌真的放出来（用户要求"只展示不播放"）。
  presetSong = pick;
  presetPool = pool.slice();
  renderPresetBar();
  // 启动预选只是"摆一首歌等你点"，不是用户要求出声：恢复引擎不该自动把它放出来。
  // 只有用户按了播放键/下一首/点了歌，wantOn 才会变 true。
  if (!wantOn) { clearStallWatch(); }
}

/* 把待播歌曲画到播放条上（不播放） */
function renderPresetBar() {
  const s = presetSong;
  if (!s) return;
  $('#pTitle').textContent = s.title || '-';
  $('#pArtist').innerHTML = s.author ? artistLinks(s.author) : '-';
  $('#pCover').style.backgroundImage = s.pic ? 'url("' + pic(s.pic) + '")' : '';
  const ld = $('#lyricTitle'); if (ld) ld.textContent = s.title || '-';
  const la = $('#lyricArtist'); if (la) la.innerHTML = s.author ? artistLinks(s.author) : '-';
  // 启动时播放条上只是「预设」，并没有真正在播：播放键必须是「播放」而不是「暂停」，
  // 并且给出可点提示（否则一打开就看见暂停图标，点一下反而变成"暂停"，像没反应）
  try {
    const bp = $('#btnPlay');
    if (bp) { setIco('#btnPlay', 'play', 'fill'); bp.title = '点这里开始播放'; }
  } catch (e) {}
}

/* 今日推荐横排的左右翻页按钮（替代底部那根滚动条）
   行为对齐常见音乐客户端：鼠标进入这一行才浮出，一次翻一屏，到头自动收起。 */
function initDrNav() {
  const wrap = $('#dailyRecWrap'), row = $('#dailyRecCards');
  const prev = $('#drNavPrev'), next = $('#drNavNext');
  if (!wrap || !row || !prev || !next) return;

  // 一屏宽度：减去一点重叠，让用户能看出"还有下一张"
  const pageStep = () => Math.max(220, row.clientWidth - 56);

  const sync = () => {
    const max = row.scrollWidth - row.clientWidth;
    const atStart = row.scrollLeft <= 2;
    const atEnd = max <= 2 || row.scrollLeft >= max - 2;
    prev.classList.toggle('is-off', atStart);
    next.classList.toggle('is-off', atEnd);
    // 内容不够一屏时两个按钮都不出现
    wrap.classList.toggle('dr-nav-none', max <= 2);
  };

  prev.onclick = e => { e.stopPropagation(); row.scrollBy({ left: -pageStep(), behavior: 'smooth' }); };
  next.onclick = e => { e.stopPropagation(); row.scrollBy({ left: pageStep(), behavior: 'smooth' }); };

  row.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  // 卡片是异步渲染的，尺寸变了要重新判断一次"到没到头"
  if (window.ResizeObserver) new ResizeObserver(sync).observe(row);
  window.__drNavSync = sync;
  sync();
}

async function init() {
  const lib = await api('/api/library');
  library = Object.assign(library, lib || {});
  /* 换源缓存（song._altBvid 等）只活在内存里，不落盘；每次启动/刷新都是干净的。
   * 如果哪天把换源结果做成了持久化，记得在这里带版本号做校验，别让旧算法留下的错配继续生效。 */
  library.settings = Object.assign({ theme: 'dark', quality: 80, eqGains: EQ_PRESETS['原声'].slice(), eqEnabled: false }, library.settings || {});
  if (!Array.isArray(library.settings.eqGains)) library.settings.eqGains = EQ_PRESETS['原声'].slice();
  ['favorites', 'history', 'playlists', 'searchHistory'].forEach(k => { if (!Array.isArray(library[k])) library[k] = []; });
  // 老数据兜底：早期版本存的歌单可能没有 id，导致"移出歌单/重命名/删除"全部失效。
  // 启动时统一补一个稳定 id，并按 name+at 去重修复。
  (function fixPlaylistIds() {
    let dirty = false;
    (library.playlists || []).forEach((p, i) => {
      if (!p) return;
      if (!p.id) { p.id = 'pl-fix-' + (p.at || Date.now()) + '-' + i; dirty = true; }
      if (!Array.isArray(p.songs)) { p.songs = []; dirty = true; }
    });
    if (dirty) saveLibrary();
  })();
  applyTheme();
  // 音量恢复：设置里存的是 0-100，缺省 80
  const vol = Number(library.settings.volume);
  const volPct = Number.isFinite(vol) && vol >= 0 && vol <= 100 ? vol : 80;
  audio.volume = volPct / 100;
  { const ve = $('#volume'); if (ve) ve.value = volPct; }
  applyMode(library.settings.playMode || 0, false);   // 恢复上次的播放模式（随机/单曲循环）
  migrateLoudnessIfNeeded();   // 旧口径的响度增益表（测量点在增益之后，数值虚高）作废重测
  viewStack = ['discover']; viewPos = 0;
  bind(); syncLoginUI(); loadDiscover();
  initDrNav();   // 今日推荐横排的左右翻页按钮

  // 每日推荐：查看全部 / 收起
  const rdAll = $('#dailyRecAll');
  if (rdAll) {
    rdAll.onclick = () => {
      const full = $('#dailyRecFull');
      if (!full) return;
      const open = full.style.display !== 'none';
      full.style.display = open ? 'none' : '';
      rdAll.textContent = open ? ('查看全部 ' + ((window._dailyRecList || []).length || '') + ' 首 ›') : '收起 ‹';
      if (!open) full.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }
  const rdFold = $('#dailyRecFold');
  if (rdFold) {
    rdFold.onclick = () => {
      const full = $('#dailyRecFull');
      if (full) full.style.display = 'none';
      const a = $('#dailyRecAll');
      if (a) a.textContent = '查看全部 ' + ((window._dailyRecList || []).length || '') + ' 首 ›';
    };
  }

  // 每日推荐：换一批 / 播放全部
  const rdShuffle = $('#dailyRecShuffle');
  if (rdShuffle) {
    rdShuffle.onclick = async () => {
      // 队列里备好了就直接切，不闪「生成中…」，这是预生成的全部意义
      const ready = recBatches.length > 0;
      if (!ready) { rdShuffle.disabled = true; rdShuffle.textContent = '生成中…'; }
      try {
        _knownCache = null;              // 重建前先让已知库失效
        const rec = await nextRecBatch(); // 优先取预生成的批次
        library.dailyRec = rec;           // 切过去的那批才是「今天看到的」，重启后要还原它
        saveLibrary();
        renderDailyRec(rec);              // 必须重绘，否则界面还是旧数据
        toast('今日推荐换好了');
      } catch (e) { toast('换一批失败：' + (e.message || '')); }
      finally { rdShuffle.disabled = false; rdShuffle.textContent = '换一批'; }
    };
  }
  const recPlayAll = () => {
    const list = window._dailyRecList || [];
    if (!list.length) { toast('还没有推荐歌曲'); return; }
    withGesture(() => playSong(list[0], list, 0));
    toast('播放今日推荐 ' + list.length + ' 首');
  };
  const rdPlay = $('#dailyRecPlayAll');
  if (rdPlay) rdPlay.onclick = recPlayAll;
  const heroPlay = $('#dailyHeroPlay');
  if (heroPlay) heroPlay.onclick = recPlayAll;
  // 恢复上次的桌面歌词开关（用户关掉软件前是开着的，下次启动就自动开）
  if (dlStyle().enabled) {
    setTimeout(() => { try { setDesktopLyric(true); } catch (e) {} }, 600);
  }
  // 启动时随便挑一首填进播放条（只展示不播放）：三个源各取一批，随机选一首，
  // 这样一打开就有歌可点，不用先去找。失败就算了，不影响启动。
  pickStartupSong().catch(() => {});
  initUpdateUI().catch(() => {});   // 版本显示 / 更新检查入口（不阻塞启动）
  // 登录态兜底同步：窗口重新获得焦点、以及每 12 秒回读一次，保证账号状态不会停在旧值
  window.addEventListener('focus', () => syncLoginUI().catch(() => {}));
  setInterval(() => { if (!altBusy && !document.hidden) syncLoginUI().catch(() => {}); }, 12000);
  // 响度归一化也需要音频图，所以播放时无条件建图（EQ 关闭时只是滤波器增益为 0）
  audio.addEventListener('play', () => { if (!audioCtx) { try { initAudioEq(); } catch (e) {} } });
  /* 兜底：用户意图=在放但此刻音频没在放（且不是待播/解析中/MV），每 5 秒巡检一次自动拉起。 */
  setInterval(() => {
    if (!wantOn || mvActive() || mvBusy() || resolvingPlay) return;
    if (pendingPlay && audio.src) return;
    if (!audio.paused && !audio.ended) return;
    ensurePlaying('periodic');
  }, 5000);
  /* 「没暂停就继续放」的兜底触发：切回窗口/恢复可见/重新联网时，
   * 只要用户意图还在"放"（wantOn），而此刻没声音，就立刻想办法续上。 */
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && wantOn) setTimeout(() => { if (wantOn && !mvActive() && !resolvingPlay) ensurePlaying('visibility'); }, 300);
  });
  window.addEventListener('focus', () => {
    if (wantOn) setTimeout(() => { if (wantOn && !mvActive() && !resolvingPlay) ensurePlaying('visibility'); }, 300);
  });
  window.addEventListener('pageshow', () => {
    if (wantOn) setTimeout(() => { if (wantOn && !mvActive() && !resolvingPlay) ensurePlaying('visibility'); }, 300);
  });
  window.addEventListener('online', () => {
    if (wantOn) setTimeout(() => { if (wantOn && !mvActive() && !resolvingPlay) ensurePlaying('visibility'); }, 500);
  });
  // 定时巡检（每 5 秒）：用户意图=在放，但既没在解析、也没在放、也没待播 → 自动拉起
  setInterval(() => {
    if (!wantOn || mvActive() || mvBusy() || resolvingPlay) return;
    if (pendingPlay && audio.src) return;
    if (!audio.paused && !audio.ended) { armStallWatch(); return; }
    ensurePlaying('periodic');
  }, 5000);
}
init();
