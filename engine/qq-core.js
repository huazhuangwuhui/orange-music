/* QQ 音乐接口层
 * ① 歌词源：网易云对周杰伦等曲目不提供歌词，只有翻唱，严格匹配会全部落空，QQ 音乐有正版曲库；
 * ② 音源：扫码登录（ptlogin2 二维码 + qm_keyst 凭证）→ 读「我的歌单」→ vkey 取播放地址。
 * 接口均为非官方，字段以线上实测为准；某个接口失效时只影响对应功能，不影响其它音源。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');
const COOKIE_FILE = path.join(DATA_DIR, 'qq-cookies.json');

/* ---------------- 凭证存取 ---------------- */
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {} }
function readJSON(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJSON(f, o) { try { ensureDir(); fs.writeFileSync(f, JSON.stringify(o, null, 2), 'utf8'); } catch (e) {} }

let jar = readJSON(COOKIE_FILE, {});          // cookie 原样保存
let meta = jar.__meta || {};                  // { uin, name, avatar }
let profile = null;
function cookieHeader() {
  return Object.keys(jar).filter(k => k.indexOf('__') !== 0)
    .map(k => k + '=' + jar[k]).join('; ');
}
function isLogged() {
  // 只有「音乐凭证」才算登录：p_skey/skey 这类 QQ 网页 cookie 不是音乐登录态，
  // 用它们去调歌单接口只会拿到 code 80030，界面上却显示已登录，反而更误导。
  return !!(jar.qqmusic_key || jar.qm_keyst || jar.musickey || jar.psrf_qqmusic_key);
}
function saveJar() { jar.__meta = meta; writeJSON(COOKIE_FILE, jar); }
/* soft=true：登录链路专用。QQ 的 Set-Cookie 会穿插 Expires=1970 的「墓碑」，
   一路吞掉会把上一步刚拿到的 p_skey 清成空，导致后面换 musickey 失败。 */
function absorb(headers, soft) {
  let list = [];
  try { list = headers.getSetCookie ? headers.getSetCookie() : []; } catch (e) { list = []; }
  if (!list.length) {
    const one = headers.get('set-cookie');
    if (one) list = one.split(/,(?=[^;]+?=)/);
  }
  let changed = false;
  list.forEach(line => {
    const seg = String(line).split(';')[0];
    const i = seg.indexOf('=');
    if (i <= 0) return;
    const k = seg.slice(0, i).trim(), v = seg.slice(i + 1).trim();
    if (!k) return;
    if (v === '' || v === 'deleted') {
      if (soft && jar[k]) return;          // 软模式：已有值不被空值覆盖
      if (jar[k] != null) { delete jar[k]; changed = true; }
      return;
    }
    if (jar[k] !== v) { jar[k] = v; changed = true; }
  });
  if (changed) saveJar();
  return changed;
}
function uinFrom(s) {
  const n = String(s == null ? '' : s).replace(/^o0*/, '').replace(/\D/g, '');
  return n || '';
}
function myUin() { return meta.uin || uinFrom(jar.uin) || uinFrom(jar.p_uin) || ''; }

/* ---------------- 通用请求 ---------------- */
async function getJson(url, referer) {
  const h = { 'User-Agent': UA, 'Referer': referer || 'https://y.qq.com/' };
  if (cookieHeader()) h.Cookie = cookieHeader();
  const r = await fetch(url, { headers: h });
  absorb(r.headers);
  const text = await r.text();
  let d = null;
  try { d = JSON.parse(text); } catch (e) { return { d: null, text }; }
  return { d, text };
}
async function postJSON(url, body, referer) {
  const h = { 'User-Agent': UA, 'Referer': referer || 'https://y.qq.com/', 'Content-Type': 'application/json' };
  if (cookieHeader()) h.Cookie = cookieHeader();
  const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
  absorb(r.headers);
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { return null; }
}
function cgi(module, method, param) {
  const uin = myUin();
  const body = {
    comm: { ct: 24, cv: 0, format: 'json', uin: uin || 0 },
    req: { module, method, param: param || {} }
  };
  return postJSON('https://u.y.qq.com/cgi-bin/musicu.fcg', body);
}

/* ---------------- 扫码登录 ---------------- */
/* ptqrtoken = hash33(qrsig)，QQ 前端同一套算法 */
function hash33(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 33 + str.charCodeAt(i)) & 0x7fffffff;
  return h;
}
const U1 = 'https://graph.qq.com/oauth2.0/login_jump';
const APPID = '716027609';
const DAID = '383';
const THIRD_AID = '100497308';

async function qrGenerate() {
  const url = 'https://ssl.ptlogin2.qq.com/ptqrshow?appid=' + APPID + '&e=2&l=M&s=3&d=72&v=4&t=' + Date.now()
    + '&daid=' + DAID + '&pt_3rd_aid=' + THIRD_AID + '&u1=' + encodeURIComponent(U1);
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Referer': 'https://xui.ptlogin2.qq.com/' } });
  absorb(r.headers);
  const buf = Buffer.from(await r.arrayBuffer());
  const sig = (jar.qrsig || '');
  if (!sig || !buf.length) return { code: -1, message: '二维码获取失败，请检查网络' };
  return { code: 0, key: sig, png: 'data:image/png;base64,' + buf.toString('base64') };
}

/* ---- 扫码之后的凭证升级（这里是上一版卡住的真正原因） ----
 * QQ 扫码成功只给「QQ 网页 cookie」（uin / skey / p_skey …），里面没有任何音乐凭证。
 * 直接拿它调歌单接口只会得到 code 80030（未登录），所以必须再走两步：
 *   ② graph.qq.com/oauth2.0/authorize（POST，g_tk 由 skey 家族算）换 authorization code
 *   ③ musicu.fcg  QQConnectLogin.LoginServer / QQLogin  用 code 换 musickey（= qm_keyst）
 */
const OAUTH = 'https://graph.qq.com/oauth2.0/authorize';
const OAUTH_REDIRECT = 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/';
const CLIENT_ID = '100497308';
const MUSICU = [
  'https://u.y.qq.com/cgi-bin/musicu.fcg',
  'https://szu.y.qq.com/cgi-bin/musicu.fcg',
  'https://shu.y.qq.com/cgi-bin/musicu.fcg'
];

function log(msg) { try { console.log('[qq] ' + msg); } catch (e) {} }

/* QQ 音乐 g_tk：seed 5381，h += (h<<5) + charCode */
function gtkOf(key) {
  if (!key) return 5381;
  let h = 5381;
  for (let i = 0; i < key.length; i++) h += (h << 5) + key.charCodeAt(i);
  return h & 0x7fffffff;
}

function normalizeJar() {
  const first = (...xs) => { for (const x of xs) { if (x && String(x).trim()) return String(x).trim(); } return ''; };
  if (!jar.uin) jar.uin = first(jar.ptui_loginuin, jar.luin, jar.pt2gguin, jar.superuin, jar.p_uin, jar.musicid, jar.userid, jar.wxuin);
  const key = first(jar.musickey, jar.qqmusic_key, jar.qm_keyst, jar.psrf_qqmusic_key);
  if (key) { jar.qqmusic_key = key; jar.qm_keyst = key; }
  if (!jar.musicid && jar.uin) jar.musicid = jar.uin;
}

/* ① 跟随 check_sig 的跳转链，逐跳收 Set-Cookie（最多 8 跳） */
async function followForCookies(startUrl) {
  let url = startUrl;
  let ref = 'https://xui.ptlogin2.qq.com/';
  for (let i = 0; i < 8 && url; i++) {
    let r;
    try {
      const h = { 'User-Agent': UA, Referer: ref };
      if (cookieHeader()) h.Cookie = cookieHeader();
      r = await fetch(url, { headers: h, redirect: 'manual' });
    } catch (e) { log('hop fail ' + e.message); break; }
    absorb(r.headers, true);
    const loc = r.headers.get('location');
    if (!loc || r.status < 300 || r.status >= 400) { try { await r.text(); } catch (e) {} break; }
    url = /^https?:/i.test(loc) ? loc : new URL(loc, url).toString();
    ref = url;
  }
}

/* ②③ OAuth 换 code → QQLogin 换 musickey */
async function exchangeMusickey() {
  const skey = jar.p_skey || jar.skey || jar.p_lskey || jar.lskey || '';
  const form = new URLSearchParams();
  form.set('response_type', 'code');
  form.set('client_id', CLIENT_ID);
  form.set('redirect_uri', OAUTH_REDIRECT);
  form.set('scope', 'all');
  form.set('state', 'state');
  form.set('switch', '');
  form.set('from_ptlogin', '1');
  form.set('src', '1');
  form.set('update_auth', '1');
  form.set('openapi', '80901010_1030');
  form.set('g_tk', String(gtkOf(skey)));
  form.set('auth_time', String(Date.now()));
  form.set('ui', 'DFEC5395-9E69-4D3E-96A6-300BB770874D');

  let loc = '';
  try {
    const r = await fetch(OAUTH, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: 'https://xui.ptlogin2.qq.com/',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader()
      },
      body: form.toString(),
      redirect: 'manual'
    });
    absorb(r.headers, true);
    loc = r.headers.get('location') || '';
  } catch (e) { log('oauth fail ' + e.message); return false; }

  let code = (loc.match(/[?&]code=([^&]+)/) || [])[1] || '';
  if (!code) code = (loc.match(/code%3D([^&%]+)/) || [])[1] || '';
  if (!code) { log('oauth no code: ' + loc.slice(0, 160)); return false; }
  log('oauth code ok');

  const payload = JSON.stringify({
    comm: { g_tk: 5381, platform: 'yqq', ct: 24, cv: 0 },
    req: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } }
  });

  for (const api of MUSICU) {
    let r2, body = '';
    try {
      r2 = await fetch(api, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: OAUTH_REDIRECT,
          Origin: 'https://y.qq.com',
          Accept: '*/*',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookieHeader()
        },
        body: payload
      });
      body = await r2.text();
    } catch (e) { log('qqlogin fail ' + e.message); continue; }
    absorb(r2.headers, true);
    if (r2.status !== 200) { log('qqlogin http ' + r2.status); continue; }
    let j = null;
    try { j = JSON.parse(body); } catch (e) { log('qqlogin not json'); continue; }
    const rc = j.req && j.req.code;
    if (j.code !== 0 || (rc !== undefined && Number(rc) !== 0)) {
      log('qqlogin api ' + ((j.req && (j.req.message || j.req.msg)) || j.msg || j.message || ('code ' + rc)));
      continue;
    }
    // uin/musicid 可能超过 2^53，JSON.parse 会四舍五入，优先从原文正则取
    const mid = (/"?(?:musicid|musicId|userid)"?\s*:\s*"?(\d{5,20})/.exec(body) || [])[1] || '';
    const key = (/"musickey"\s*:\s*"([^"]+)"/.exec(body) || [])[1]
      || (j.req && j.req.data && (j.req.data.musickey || j.req.data.music_key || j.req.data.qqmusic_key)) || '';
    const rk = (/"refresh_key"\s*:\s*"([^"]+)"/.exec(body) || [])[1] || '';
    const rt = (/"refresh_token"\s*:\s*"([^"]+)"/.exec(body) || [])[1] || '';
    if (mid) { jar.musicid = mid; if (!jar.uin) jar.uin = mid; }
    if (key) { jar.musickey = key; jar.qqmusic_key = key; jar.qm_keyst = key; }
    if (rk) jar.refresh_key = rk;
    if (rt) jar.refresh_token = rt;
    saveJar();
    log('qqlogin ' + (key ? 'ok key=' + String(key).slice(0, 6) + '…' : 'EMPTY key') + ' uin=' + (jar.uin || '?'));
    if (key) return true;
  }
  return false;
}

async function resolveLogin(sigUrl) {
  await followForCookies(sigUrl);
  normalizeJar();
  log('after redirect: uin=' + (jar.uin || '?') + ' skey=' + (jar.skey ? 'y' : 'n') + ' p_skey=' + (jar.p_skey ? 'y' : 'n'));
  if (!isLogged()) await exchangeMusickey();
  // 收尾：访问一次个人页，部分账号的音乐 cookie 在这一跳才落地
  try {
    const h = { 'User-Agent': UA, Referer: 'https://y.qq.com/' };
    if (cookieHeader()) h.Cookie = cookieHeader();
    const r = await fetch('https://y.qq.com/portal/profile.html', { headers: h, redirect: 'manual' });
    absorb(r.headers, true);
    try { await r.text(); } catch (e) {}
  } catch (e) {}
  normalizeJar();
  saveJar();
  return isLogged();
}

async function qrPoll(key) {
  const sig = key || jar.qrsig || '';
  if (!sig) return { status: 'expired', message: '二维码已失效，请刷新' };
  const url = 'https://ssl.ptlogin2.qq.com/ptqrlogin?u1=' + encodeURIComponent(U1)
    + '&ptqrtoken=' + hash33(sig)
    + '&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-' + Date.now()
    + '&js_ver=20102616&js_type=1&login_sig=&pt_uistyle=40&aid=' + APPID + '&daid=' + DAID
    + '&pt_3rd_aid=' + THIRD_AID + '&has_onekey=1&pttype=1&service=ptqrlogin&nodirect=0';
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Referer': 'https://xui.ptlogin2.qq.com/', Cookie: 'qrsig=' + sig } });
  absorb(r.headers, true);
  const text = await r.text();
  const m = /ptuiCB\('(\d+)','\d+','([^']*)','[^']*','([^']*)'/.exec(text);
  if (!m) return { status: 'wait', message: '等待扫码' };
  const code = m[1], target = m[2], msg = m[3];
  if (code === '66') return { status: 'wait', message: '请用手机 QQ 扫描二维码' };
  if (code === '67') return { status: 'scan', message: '已扫码，请在手机上点「确认登录」' };
  if (code === '65') return { status: 'expired', message: '二维码已过期，请刷新' };
  if (code !== '0') return { status: 'error', message: msg || ('登录失败（' + code + '）') };

  const uin = uinFrom((/[?&]uin=([^&]+)/.exec(target) || [])[1]);
  if (uin) meta.uin = uin;
  const ok = await resolveLogin(target);
  if (!ok) {
    const hasQQ = !!(jar.skey || jar.p_skey || jar.uin);
    return {
      status: 'error',
      message: hasQQ
        ? 'QQ 已确认登录，但换成音乐凭证时被拒绝（OAuth/QQLogin）。请重试一次；仍失败请把 startup.log 发我'
        : '已确认登录，但没收到 QQ 的登录 Cookie（可能被网络或安全软件拦了），请重试一次'
    };
  }
  meta.uin = myUin();
  saveJar();
  profile = null;
  const prof = await getProfile(true);
  return { status: 'ok', message: '登录成功', profile: prof };
}

async function logout() {
  jar = {}; meta = {}; profile = null;
  saveJar();
  try { fs.unlinkSync(COOKIE_FILE); } catch (e) {}
  return { code: 0, logged: false };
}

/* 手动粘贴 Cookie 兜底：从浏览器 y.qq.com 复制的整段 Cookie 直接灌进来。
   必须含音乐凭证（qm_keyst / qqmusic_key / musickey / psrf_qqmusic_key）与 uin。 */
/* 登录态探针：GetLoginUserInfo 在未登录/假凭证时明确回 500003 / subcode 860100001，
   真登录时回 code 0 + 用户资料。用它来判定「这段凭证平台认不认」，比读歌单靠谱
   （GetPlaylistByUin 对匿名请求也返回对方公开歌单，不能当登录校验）。 */
async function probeAuthed() {
  try {
    const { comm } = authedComm();
    const j = await postJSON(MUSICU[0], { comm, req_0: { module: 'music.UserInfo.userInfo', method: 'GetLoginUserInfo', param: {} } });
    const res = j && j.req_0;
    if (res && Number(res.code) === 0 && res.data) return { state: 'ok', data: res.data };
    if (res && (Number(res.code) === 500003 || Number(res.subcode) === 860100001)) return { state: 'anonymous', code: res.code };
    return { state: 'unknown', code: res && res.code };
  } catch (e) { return { state: 'unknown' }; }
}

async function importCookie(raw) {
  const txt = String(raw || '').replace(/^\s*Cookie\s*:\s*/i, '').trim();
  if (!txt) return { ok: false, message: '请先粘贴 Cookie' };
  const backup = JSON.stringify(jar);
  let n = 0;
  txt.split(/[;\r\n]+/).forEach(seg => {
    const s = seg.trim();
    if (!s) return;
    const i = s.indexOf('=');
    if (i <= 0) return;
    const k = s.slice(0, i).trim(), v = s.slice(i + 1).trim();
    if (!k || /\s/.test(k)) return;
    jar[k] = v.replace(/^"|"$/g, '');
    n++;
  });
  normalizeJar();
  const fail = (msg) => { jar = JSON.parse(backup); saveJar(); return { ok: false, message: msg }; };
  if (!n) return fail('没解析出任何 Cookie，请确认复制的是 `k=v; k=v` 形式');
  if (!isLogged()) return fail('这段 Cookie 里没有音乐凭证（需要 qm_keyst= 或 qqmusic_key= / musickey=）');
  if (!myUin()) return fail('这段 Cookie 里没有 uin，请把整段都复制过来（含 uin= 或 qqmusic_uin=）');

  const probe = await probeAuthed();
  if (probe.state === 'anonymous') {
    log('import-cookie rejected: platform says anonymous');
    return fail('平台不认这段凭证（回 500003，说明没登录或已过期），请重新从浏览器复制整段 Cookie');
  }
  saveJar();
  profile = null;
  const prof = await getProfile(true);
  if (probe.state === 'ok' && probe.data) {
    const nick = probe.data.nick || probe.data.nickname || '';
    if (nick) { prof.name = nick; }
    if (probe.data.headurl) prof.avatar = probe.data.headurl;
    profile = prof;
    saveJar();
  }
  return {
    ok: true,
    profile: prof,
    verified: probe.state === 'ok',
    message: probe.state === 'ok' ? '登录成功' : '凭证已保存，但平台没回确认（网络波动），播放失败就重新复制一次'
  };
}

async function getProfile(force) {
  if (!isLogged()) return null;
  if (profile && !force) return profile;
  const uin = myUin();
  const out = { name: '', uin, avatar: '', vip: false };
  // 先走带登录态的 GetLoginUserInfo（有头像/昵称/会员标记），失败再退回公开页
  try {
    const p = await probeAuthed();
    const v = p.state === 'ok' ? p.data : null;
    if (v) {
      out.name = v.nick || v.nickname || '';
      out.avatar = v.headurl || v.avatar || '';
      out.vip = !!(v.isVip || v.vip || v.vipType);
    }
  } catch (e) {}
  if (!out.name) {
    try {
      const d = await getJson('https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=' + uin
        + '&format=json&inCharset=GB2312&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0');
      const data = d.d && d.d.data;
      if (data) out.name = data.hostname || '';
    } catch (e) {}
  }
  if (!out.name) out.name = uin ? ('QQ ' + uin) : '已登录';
  profile = out;
  meta.name = out.name;
  saveJar();
  return out;
}

/* ---------------- 歌单 ---------------- */
/* 带登录态的 musicu comm：缺 authst / 真实版本号 / uid 时，上游一律按未登录处理（code 80030） */
function authedComm() {
  const uin = myUin();
  const key = jar.qqmusic_key || jar.qm_keyst || jar.musickey || '';
  let loginType = jar.tmeLoginType;
  if (!loginType) loginType = (key && String(key).slice(0, 3) === 'W_X') ? '1' : '2';
  const comm = {
    ct: 11, cv: 14090008, v: 14090008, format: 'json',
    inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, platform: 'yqq.json',
    needNewCode: 1, tmeAppID: 'qqmusic', uid: uin, qq: uin, loginUin: uin
  };
  if (key) { comm.authst = key; comm.tmeLoginType = loginType; }
  return { comm, uin, key };
}

async function musicu(module, method, param) {
  const { comm, uin } = authedComm();
  const body = { comm, req_0: { module, method, param: param || {} } };
  let last = null;
  for (const api of MUSICU) {
    const j = await postJSON(api, body).catch(() => null);
    if (!j) continue;
    const res = j.req_0 || j[module];
    if (res) return { res, uin };
    last = j;
  }
  return { res: last, uin };
}

async function userPlaylists() {
  if (!isLogged()) return { code: -1, message: '请先登录 QQ 音乐' };
  // uin 必须是字符串，数值会触发上游 code 10006
  const { res, uin } = await musicu('music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin: String(myUin() || '') });
  if (!res) return { code: -1, message: '我的歌单接口无响应，请稍后重试' };
  if (Number(res.code) !== 0) {
    const why = res.message || res.msg || ('code ' + res.code);
    log('playlists fail uin=' + (uin || '?') + ' ' + why);
    return { code: -1, message: '读取我的歌单失败：' + why };
  }
  const arr = (res.data && res.data.v_playlist) || [];
  const own = arr.map(p => ({
    id: String(p.tid || p.dirId || ''),
    dirId: p.dirId,
    name: p.dirName || '未命名歌单',
    count: p.songNum || 0,
    cover: p.bigpicUrl || p.picUrl || '',
    special: p.dirId === 201,
    kind: p.dirId === 201 ? 'default' : 'own'
  })).filter(x => x.id);
  // 收藏的别人的歌单不在 GetPlaylistByUin 里，要单独读一次；失败不影响自建歌单
  let fav = [];
  try { fav = await favPlaylists(); } catch (e) { log('fav playlists fail: ' + e.message); }
  const seen = new Set(own.map(x => x.id));
  const list = own.concat(fav.filter(x => x.id && !seen.has(x.id)));
  return { code: 0, list, total: list.length, own: own.length, fav: fav.length };
}

/* 收藏的歌单：GetPlaylistByUin 只给自建歌单，收藏走 PlaylistFavRead/GetPlaylistFavInfo。
   该接口不同版本字段名不一致（tid/dissid、dirName/name…），这里统一兜一遍。 */
async function favPlaylists() {
  if (!isLogged()) return [];
  const uin = String(myUin() || '');
  if (!uin) return [];
  const out = [];
  for (let page = 0; page < 6; page++) {
    const { res } = await musicu('music.musicasset.PlaylistFavRead', 'GetPlaylistFavInfo', { uin, offset: page * 50, size: 50 });
    const data = res && res.data;
    if (!data) break;
    const arr = (data.v_list || data.list || data.playlists || []);
    arr.forEach(p => {
      const id = String(p.tid || p.dissid || p.dirId || p.content_id || p.id || '');
      if (!id || id === '0') return;
      out.push({
        id,
        dirId: Number(p.dirId || 0) || 0,
        name: p.name || p.dirName || p.dissname || p.title || p.playlistName || '未命名歌单',
        count: Number(p.songNum || p.songnum || p.song_cnt || p.count || p.songCount || 0) || 0,
        cover: p.cover || p.picUrl || p.picurl || p.logo || p.coverUrl || p.imgurl || '',
        creator: p.creator || p.nick || p.hostName || p.creatorName || '',
        kind: 'fav'
      });
    });
    const hasMore = data.hasmore || data.hasMore;
    if (!hasMore || arr.length < 50) break;
  }
  log('fav playlists: ' + out.length);
  return out;
}

function coverOf(albumMid) {
  if (!albumMid) return '';
  return 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + albumMid + '.jpg';
}

/* 秒 → m:ss。搜索结果只给 interval（秒），列表要显示 "03:58" 时用它 */
function fmtDur(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(n / 60), s = n % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function fmtDate(sec) {
  const n = Number(sec) || 0;
  if (!n) return '';
  const d = new Date(n * 1000);
  const p = x => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/* 评论接口要的是数字 songid，不是 songmid。搜索结果与歌单里都带 songid，
   但老数据/收藏可能只有 mid，这里再查一次单曲详情补上。 */
async function songIdOf(mid) {
  const m = String(mid || '').replace(/^qq-/, '').trim();
  if (!m) return '';
  if (/^\d+$/.test(m)) return m;
  const { d } = await getJson('https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid='
    + encodeURIComponent(m) + '&format=json&platform=yqq&needNewCode=0');
  const s = d && d.data && d.data[0];
  return String((s && (s.id || s.songid)) || '');
}

/* ---------------- 评论 ---------------- */
/* 老接口 fcg_global_comment_hot 已下线（404），改走 musicu 的 globalComment.CommentRead。
   新版分页不是 pageNum，而是游标 lastCommentSeqNo = 上一页最后一条的 SeqNo。 */
async function comments(mid, page = 1, cursor) {
  const sid = await songIdOf(mid);
  if (!sid) return { code: -1, message: '这首歌没有对应的评论（找不到歌曲 ID）', list: [] };
  const comm = {
    ct: 24, cv: 4747474, v: 4747474, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8',
    notice: 0, platform: 'yqq.json', needNewCode: 1, uin: String(myUin() || '0'),
    g_tk_new_20200303: 5381, g_tk: 5381
  };
  const param = {
    bizType: 1, bizId: sid, lastCommentSeqNo: String(cursor || ''),
    pageSize: 20, pageNum: 0, from: 0, cmtType: 1
  };
  const body = { comm, req_1: { module: 'music.globalComment.CommentRead', method: 'GetNewCommentList', param } };
  let res = null;
  for (const api of MUSICU) {
    const j = await postJSON(api, body).catch(() => null);
    if (j && j.req_1) { res = j.req_1; break; }
  }
  if (!res) return { code: -1, message: '评论接口没有响应，稍后再试', list: [] };
  if (Number(res.code) !== 0) {
    log('comments fail sid=' + sid + ' code=' + res.code + ' msg=' + (res.message || ''));
    const map = { 40000: '这首歌的评论区不开放', 10000: '评论接口需要登录，先在「登录」里扫码' };
    return { code: res.code, message: map[res.code] || ('评论读取失败（code ' + res.code + '）'), list: [] };
  }
  const d = res.data || {};
  const cl = d.CommentList || {};
  const arr = cl.Comments || [];
  const clean = s => String(s == null ? '' : s).replace(/\[图片\]/g, '[图]').replace(/\s+/g, ' ').trim();
  const mapOne = c => ({
    id: c.CmId || c.SeqNo || '',
    user: c.Nick || 'QQ 音乐用户',
    avatar: c.Avatar || '',
    text: clean(c.Content),
    like: Number(c.PraiseNum || 0) || 0,
    time: fmtDate(c.PubTime),
    replies: ((c.RepliedComments || c.SubComments || []) || []).slice(0, 3).map(r => ({
      user: r.Nick || '',
      text: clean(r.Content)
    })).filter(r => r.text)
  });
  const list = arr.map(mapOne).filter(x => x.text);
  const nextCursor = arr.length ? String(arr[arr.length - 1].SeqNo || '') : '';
  const total = Number(d.TotalCmNum || cl.Total || 0) || 0;
  return { code: 0, list, total, page: Number(page) || 1, more: !!(cl.HasMore && nextCursor && nextCursor !== cursor), cursor: nextCursor };
}

async function playlistSongs(tid) {
  const uin = myUin();
  const url = 'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0'
    + '&disstid=' + encodeURIComponent(tid) + '&format=json&g_tk=5381&loginUin=' + (uin || 0)
    + '&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0';
  const { d } = await getJson(url);
  const cd = d && d.cdlist && d.cdlist[0];
  if (!cd) return { code: -1, message: (d && d.message) || '歌单读取失败' };
  const songs = (cd.songlist || []).map(s => ({
    id: 'qq-' + (s.songmid || s.mid || ''),
    mid: s.songmid || s.mid || '',
    source: 'qq',
    title: s.songname || s.name || '',
    author: (s.singer || []).map(x => x.name).filter(Boolean).join(' / '),
    album: s.albumname || (s.album && s.album.name) || '',
    pic: coverOf(s.albummid || (s.album && s.album.mid)),
    durationSec: Number(s.interval) || 0,
    duration: fmtDur(Number(s.interval) || 0),
    durationMs: (Number(s.interval) || 0) * 1000
  })).filter(x => x.mid && x.title);
  return {
    code: 0,
    name: cd.dissname || '歌单',
    cover: cd.logo || '',
    sub: cd.dissname || '',
    desc: String(cd.desc || '').replace(/<[^>]*>/g, ''),
    list: songs,
    total: cd.songnum || songs.length
  };
}

/* 排行榜（不需要登录）：热歌 26 / 新歌 27 / 飙升 62 / 流行指数 4 */
async function toplist(topid, n = 20) {
  const id = Number(topid) || 26;
  const url = 'https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=' + id
    + '&format=json&platform=yqq&needNewCode=0&tpl=3&page=detail&type=top&song_begin=0&song_num=' + (Number(n) || 20);
  const { d } = await getJson(url);
  if (!d || Number(d.code) !== 0) {
    log('toplist fail id=' + id + ' code=' + (d && d.code));
    return { code: (d && d.code) || -1, message: '排行榜读取失败，稍后再试', list: [] };
  }
  const list = ((d.songlist || [])).map(x => x && x.data).filter(Boolean).map(s => ({
    id: 'qq-' + (s.songmid || s.mid || ''),
    mid: s.songmid || s.mid || '',
    source: 'qq',
    title: String(s.songname || s.name || '').replace(/<[^>]*>/g, ''),
    author: (s.singer || []).map(x => x.name).filter(Boolean).join(' / '),
    album: s.albumname || (s.album && s.album.name) || '',
    pic: coverOf(s.albummid || (s.album && s.album.mid)),
    durationSec: Number(s.interval) || 0,
    duration: fmtDur(Number(s.interval) || 0),
    durationMs: (Number(s.interval) || 0) * 1000
  })).filter(x => x.mid && x.title);
  const name = (d.topinfo && (d.topinfo.ListName || d.topinfo.listname)) || 'QQ 音乐排行榜';
  return { code: 0, name, list, total: list.length };
}

/* 搜索：给我自己的界面用（返回可直接播放的结构） */
async function searchSongs(keyword, page = 1, n = 20) {
  // ⚠️ 旧的 client_search_cp 已下线（返回 500 空 body），换 client_search 的 search_cp。
  // 字段名与旧接口完全一致（songmid/songname/singer/albummid/interval），多页可用。
  const url = 'https://c.y.qq.com/soso/fcgi-bin/search_cp?w=' + encodeURIComponent(String(keyword || ''))
    + '&format=json&n=' + n + '&p=' + page;
  const { d } = await getJson(url);
  const body = (d && d.data && d.data.song) || {};
  const list = (body.list || []).map(s => ({
    id: 'qq-' + (s.songmid || s.mid || ''),
    mid: s.songmid || s.mid || '',
    source: 'qq',
    title: String(s.songname || s.name || '').replace(/<[^>]*>/g, ''),
    author: (s.singer || []).map(x => x.name).filter(Boolean).join(' / '),
    album: s.albumname || (s.album && s.album.name) || '',
    pic: coverOf(s.albummid || (s.album && s.album.mid)),
    durationSec: Number(s.interval) || 0,
    duration: fmtDur(Number(s.interval) || 0),   // 列表里显示的 m:ss，缺了时长列就是空的
    durationMs: (Number(s.interval) || 0) * 1000
  })).filter(x => x.mid && x.title);
  return { code: 0, list, total: body.totalnum || list.length, page, hasMore: list.length >= n };
}

/* 歌单搜索：search_type=3 → body.songlist.list
 * ⚠️ 必须带登录态（cookies + uin），未登录时该接口返回的 songlist 为空列表。
 * 未登录的公开接口 search_cp 只返回歌曲，搜不到歌单，这是 QQ 侧的限制。 */
async function searchPlaylists(keyword, page = 1, n = 30) {
  if (!isLogged()) {
    return { code: -1, message: 'QQ 音乐歌单搜索需要先登录', list: [], total: 0, page };
  }
  const d = await cgi('music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
    query: String(keyword || ''), num_per_page: n, page_num: page, search_type: 3
  });
  const body = d && d.req && d.req.data && d.req.data.body;
  const sl = (body && body.songlist) || {};
  const list = (sl.list || []).map(p => ({
    id: 'qqpl-' + (p.dissid || p.tid || ''),
    plId: String(p.dissid || p.tid || ''),
    source: 'qq',
    name: String(p.dissname || p.title || '').replace(/<[^>]*>/g, ''),
    cover: String(p.imgurl || p.cover || '').replace(/^http:/, 'https:'),
    count: Number(p.song_count || p.songnum) || 0,
    playCount: Number(p.listennum || 0),
    creator: (p.creator && (p.creator.name || p.creator.nick)) || p.nickname || '',
    desc: String(p.introduction || '').slice(0, 80)
  })).filter(x => x.plId && x.name);
  // 接口未返回总数，用「已取到的条数达到单页上限」来推断还有没有下一页
  return { code: 0, list, total: Number(sl.sum) || 0, page, hasMore: (sl.list || []).length >= n };
}

/* 播放地址：需要登录凭证，未登录一律拿不到 purl */
async function songUrl(mid) {
  if (!mid) return { code: -1, message: '缺少歌曲标识' };
  if (!isLogged()) return { code: -1, message: 'QQ 音乐需要登录后才能播放，先在「登录」里扫码' };
  const { comm, uin, key } = authedComm();
  const guid = String(1000000000 + (Date.now() % 800000000));
  const body = {
    comm: { ...comm, uin: uin || 0, ct: 24, cv: 14090008, v: 14090008 },
    req_0: {
      module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
      param: { guid, songmid: [String(mid)], songtype: [0], uin: String(uin || ''), loginflag: 1, platform: '20' }
    }
  };
  if (key) { body.comm.authst = key; }
  let d = null;
  for (const api of MUSICU) {
    d = await postJSON(api, body).catch(() => null);
    if (d && d.req_0 && d.req_0.data) break;
  }
  const data = d && d.req_0 && d.req_0.data;
  const info = data && (data.midurlinfo || [])[0];
  const sip = (data && data.sip && data.sip[0]) || 'https://ws.stream.qqmusic.qq.com/';
  if (!info || !info.purl) {
    log('vkey empty mid=' + mid + ' code=' + ((d && d.req_0 && d.req_0.code) || '?'));
    return { code: -1, message: '这首歌没有可播放的音源（可能无版权或需要会员），换一首试试' };
  }
  const purl = String(info.purl);
  const quality = /\.flac/i.test(purl) ? 'SQ 无损' : (/\.m4a/i.test(purl) ? 'HQ 高品质' : '标准音质');
  return { code: 0, url: sip + purl, quality };
}

/* ---------------- 歌词（原有能力，保留） ---------------- */
/* 严格匹配会落空时，用 QQ 正版曲库兜底 */
async function search(keyword, n = 15) {
  // 同样走 search_cp：client_search_cp 已下线，歌词兜底搜索也会一起失效
  const url = 'https://c.y.qq.com/soso/fcgi-bin/search_cp?w=' + encodeURIComponent(String(keyword || ''))
    + '&format=json&n=' + n + '&p=1';
  const { d } = await getJson(url);
  const list = (d && d.data && d.data.song && d.data.song.list) || [];
  return list.map(s => ({
    id: s.songmid || s.mid || '',
    title: s.songname || s.name || '',
    author: (s.singer || []).map(x => x.name).filter(Boolean).join(' / '),
    album: (s.albumname || (s.album && s.album.name) || ''),
    durationMs: (Number(s.interval) || 0) * 1000,
    source: 'qq'
  })).filter(x => x.id && x.title);
}

function ts(str) {
  // 支持 [mm:ss.xx] / [mm:ss:xx] / [hh:mm:ss.xxx]
  const parts = str.split(':');
  if (parts.length < 2) return null;
  const sec = parseFloat(parts[parts.length - 1]);
  const min = parseInt(parts[parts.length - 2], 10);
  const hr = parts.length > 2 ? parseInt(parts[0], 10) : 0;
  if (!isFinite(sec) || !isFinite(min) || !isFinite(hr)) return null;
  return hr * 3600 + min * 60 + sec;
}

function parseLrc(text) {
  if (!text) return [];
  const out = [];
  const tag = /\[([^\]]+)\]/g;
  String(text).split(/\r?\n/).forEach(line => {
    const stamps = [];
    let m, lastEnd = 0;
    tag.lastIndex = 0;
    while ((m = tag.exec(line))) {
      const t = ts(m[1]);
      if (t != null) { stamps.push(t); lastEnd = tag.lastIndex; }
    }
    if (!stamps.length) return;
    const lyricText = line.slice(lastEnd).trim();
    if (!lyricText) return;
    stamps.forEach(t => out.push({ t, text: lyricText }));
  });
  out.sort((a, b) => a.t - b.t);
  // 合并同一时间的重复行
  const merged = [];
  for (const l of out) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.t - l.t) < 0.01) { if (prev.text.indexOf(l.text) < 0) prev.text += ' / ' + l.text; continue; }
    merged.push(l);
  }
  return merged;
}

async function lyric(mid) {
  if (!mid) return { type: '', lines: [] };
  const cf = path.join(DATA_DIR, 'cache', 'lyric', crypto.createHash('md5').update('qq-' + mid).digest('hex') + '.json');
  let out = { type: '', lines: [] };
  try {
    out = await fetchLyricRaw(mid);
    if ((out.lines || []).length) {
      try { fs.mkdirSync(path.dirname(cf), { recursive: true }); fs.writeFileSync(cf, JSON.stringify(out), 'utf8'); } catch (e) {}
      return out;
    }
  } catch (e) {}
  const cached = readJSON(cf, null);
  if (cached && (cached.lines || []).length) return Object.assign({ fromCache: true }, cached);
  return out;
}
async function fetchLyricRaw(mid) {
  const url = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' + encodeURIComponent(mid)
    + '&format=json&nobase64=1&g_tk=5381';
  const { d } = await getJson(url, 'https://y.qq.com/portal/player.html');
  let raw = d && (d.lyric || d.lrc);
  if (!raw) {
    // 未开 nobase64 时会返回 base64
    const b = d && d.lyric;
    if (b) { try { raw = Buffer.from(String(b), 'base64').toString('utf8'); } catch (e) {} }
  }
  if (!raw) return { type: '', lines: [] };
  if (typeof raw === 'string') {
    raw = raw.replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  }
  const lines = parseLrc(raw);
  let trans = [];
  if (d && d.trans) {
    const t = String(d.trans).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    trans = parseLrc(t);
  }
  if (trans.length) {
    const map = new Map(trans.map(x => [Math.round(x.t * 100) / 100, x.text]));
    lines.forEach(l => { const k = Math.round(l.t * 100) / 100; if (map.has(k)) l.trans = map.get(k); });
  }
  lines.forEach((l, i) => {
    l.words = [];
    l.end = i + 1 < lines.length ? lines[i + 1].t : l.t + 6;
    if (l.trans == null) l.trans = '';
  });
  return { type: 'lrc', lines };
}

/* ---------------- 路由 ---------------- */
async function handle(p, u, sendJSON) {
  if (p === '/api/qq/status') return sendJSON({ logged: isLogged(), profile: await getProfile() });
  if (p === '/api/qq/qr/generate') return sendJSON(await qrGenerate().catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/qq/qr/poll') return sendJSON(await qrPoll(u.searchParams.get('key')).catch(e => ({ status: 'error', message: e.message })));
  if (p === '/api/qq/logout') return sendJSON(await logout());
  if (p === '/api/qq/import-cookie') return sendJSON(await importCookie(u.searchParams.get('cookie')).catch(e => ({ ok: false, message: e.message })));
  if (p === '/api/qq/playlists') return sendJSON(await userPlaylists().catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/qq/playlist') return sendJSON(await playlistSongs(u.searchParams.get('id')).catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/qq/toplist') return sendJSON(await toplist(
    Number(u.searchParams.get('id')) || 26,
    Number(u.searchParams.get('n')) || 20
  ).catch(e => ({ code: -1, message: e.message, list: [] })));
  if (p === '/api/qq/comments') return sendJSON(await comments(
    u.searchParams.get('id'),
    Number(u.searchParams.get('page')) || 1,
    u.searchParams.get('cursor') || ''
  ).catch(e => ({ code: -1, message: e.message, list: [] })));
  if (p === '/api/qq/search') return sendJSON(await searchSongs(u.searchParams.get('keyword') || '', Number(u.searchParams.get('page')) || 1, 30).catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/qq/search-playlist') return sendJSON(await searchPlaylists(u.searchParams.get('keyword') || '', Number(u.searchParams.get('page')) || 1).catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/qq/url') return sendJSON(await songUrl(u.searchParams.get('id')).catch(e => ({ code: -1, message: e.message })));
  if (p === '/api/qq/lyric') return sendJSON(await lyric(u.searchParams.get('id')).catch(e => ({ code: -1, lines: [] })));
  return false;
}

module.exports = { handle, search, lyric, searchSongs, searchPlaylists, songUrl, isLogged, getProfile, qrGenerate, qrPoll, userPlaylists, favPlaylists, playlistSongs, comments, toplist, importCookie };
