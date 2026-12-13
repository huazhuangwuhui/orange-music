/*
 * 后台浏览器桥：不用 Electron / Puppeteer，直接用 CDP 驱动系统自带的 Microsoft Edge。
 *   - 出码与轮询都在 Edge 的页面上下文里 fetch（带完整浏览器指纹），从而绕过网易云 8821 风控
 *   - cookie 直接读 Edge 持久化配置目录，登录态可跨进程复用
 * 对外接口与 Electron 版一致：{ unikey, open, poll, read, close, clear, info, visibleLogin, silentLogin }
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');
const PROFILE_DIR = path.join(DATA_DIR, 'edge-profile');
const MUSIC = 'https://music.163.com';

function findBrowser() {
  const cands = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- 极简 CDP 客户端 ---------------- */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || 'CDP error'));
        else p.resolve(m.result || {});
      }
    });
    ws.addEventListener('close', () => {
      for (const [, p] of this.pending) p.reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify(msg)); } catch (e) { this.pending.delete(id); reject(e); }
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); }
      }, 20000);
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(url); } catch (e) { return reject(e); }
    const t = setTimeout(() => reject(new Error('连接调试端口超时')), 15000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(ws); });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('无法连接浏览器调试端口')); });
  });
}

/* ---------------- 启动 / 关闭浏览器 ---------------- */
let state = null;   // { proc, cdp, sessionId, targetId, headless }

async function launch(headless, url) {
  const exe = findBrowser();
  if (!exe) throw new Error('未找到 Microsoft Edge 浏览器（网易云登录需要）');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const portFile = path.join(PROFILE_DIR, 'DevToolsActivePort');
  try { fs.unlinkSync(portFile); } catch (e) {}

  const args = [
    '--remote-debugging-port=0',
    '--user-data-dir=' + PROFILE_DIR,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,Translate'
  ];
  if (headless) args.unshift('--headless=new', '--disable-gpu', '--mute-audio');
  args.push(url || 'about:blank');

  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: !!headless });

  let port = 0;
  for (let i = 0; i < 150; i++) {
    await sleep(100);
    try {
      const txt = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (txt[0]) { port = parseInt(txt[0], 10); if (port > 0) break; }
    } catch (e) {}
  }
  if (!port) { try { proc.kill(); } catch (e) {} throw new Error('浏览器调试端口启动失败'); }

  let ver = null;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json/version');
      if (r.ok) { ver = await r.json(); break; }
    } catch (e) {}
    await sleep(150);
  }
  if (!ver || !ver.webSocketDebuggerUrl) { try { proc.kill(); } catch (e) {} throw new Error('浏览器调试接口未就绪'); }

  const ws = await connectWs(ver.webSocketDebuggerUrl);
  return { proc, cdp: new Cdp(ws), sessionId: null, targetId: null, headless };
}

async function dispose() {
  const s = state;
  state = null;
  if (!s) return;
  try { s.cdp.close(); } catch (e) {}
  try { if (s.proc && !s.proc.killed) s.proc.kill(); } catch (e) {}
  await sleep(250);
}

async function attachPage(s) {
  if (s.sessionId && s.targetId) return s;
  const { targetId } = await s.cdp.send('Target.createTarget', { url: MUSIC + '/' });
  const { sessionId } = await s.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  s.targetId = targetId;
  s.sessionId = sessionId;
  try { await s.cdp.send('Page.enable', {}, sessionId); } catch (e) {}
  try { await s.cdp.send('Network.enable', {}, sessionId); } catch (e) {}
  // 等页面 ready，最多 15 秒
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try {
      const st = await evalJs(s, 'document.readyState');
      if (st === 'complete' || st === 'interactive') break;
    } catch (e) {}
  }
  return s;
}

async function ensure(headless = true) {
  if (state && state.cdp && state.proc && !state.proc.killed && state.headless === headless) {
    return attachPage(state);
  }
  await dispose();
  state = await launch(headless);
  return attachPage(state);
}

async function evalJs(s, expr) {
  const r = await s.cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, s.sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面脚本执行失败');
  return r.result ? r.result.value : undefined;
}

async function getAllCookies(s) {
  const r = await s.cdp.send('Network.getAllCookies', {}, s.sessionId);
  const map = {};
  for (const c of (r.cookies || [])) {
    if (!/music\.163\.com/.test(c.domain || '')) continue;
    map[c.name] = c.value;
  }
  return map;
}

/* ---------------- 对外接口 ---------------- */
async function read() {
  const s = await ensure(true);
  return getAllCookies(s);
}

async function unikey() {
  try {
    const s = await ensure(true);
    const key = await evalJs(s,
      "(async()=>{try{const r=await fetch('" + MUSIC + "/api/login/qrcode/unikey?type=1',{credentials:'include',headers:{Accept:'application/json'}});const j=await r.json();return (j&&j.unikey)||''}catch(e){return ''}})()");
    return { ok: !!key, key: key || '' };
  } catch (e) { return { ok: false, message: e.message }; }
}

async function open(key) {
  try {
    const s = await ensure(true);
    const url = MUSIC + '/login?codekey=' + encodeURIComponent(key);
    await s.cdp.send('Page.navigate', { url }, s.sessionId).catch(() => {});
    return { ok: true };
  } catch (e) { return { ok: false, message: e.message }; }
}

async function poll(key) {
  try {
    const s = await ensure(true);
    const safe = String(key).replace(/[^A-Za-z0-9_-]/g, '');
    const code = await evalJs(s,
      "(async()=>{try{const r=await fetch('" + MUSIC + "/api/login/qrcode/client/login?key=' + encodeURIComponent('" + safe + "') + '&type=1',{credentials:'include',headers:{Accept:'application/json'}});const j=await r.json();return (j&&typeof j.code==='number')?j.code:-1}catch(e){return -1}})()");
    const cookies = await getAllCookies(s);
    return { ok: true, code, cookies };
  } catch (e) { return { ok: false, message: e.message }; }
}

async function close() {
  const s = state;
  if (!s) return;
  try { if (s.targetId) await s.cdp.send('Target.closeTarget', { targetId: s.targetId }); } catch (e) {}
  s.targetId = null; s.sessionId = null;
}

async function clear() {
  await dispose();
  for (let i = 0; i < 6; i++) {
    try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); break; } catch (e) { await sleep(400); }
  }
}

async function info() {
  const s = state;
  if (!s || !s.cdp || !s.proc || s.proc.killed) return { alive: false };
  try {
    const map = s.sessionId ? await getAllCookies(s) : {};
    let url = '';
    try { url = await evalJs(s, 'location.href'); } catch (e) {}
    return { alive: true, url, cookies: Object.keys(map) };
  } catch (e) { return { alive: false, message: e.message }; }
}

/* 可见窗口登录：用户自己输入账号密码，成功后取凭证并关窗 */
async function visibleLogin(timeoutMs = 300000) {
  await dispose();
  let s;
  try {
    s = await launch(false, MUSIC + '/#/login');
    state = s;
    // 可见模式下先附着到已有页面，避免多开一个标签
    try {
      const { targetInfos } = await s.cdp.send('Target.getTargets');
      const pg = (targetInfos || []).find(t => t.type === 'page' && /163\.com/.test(t.url || ''))
        || (targetInfos || []).find(t => t.type === 'page');
      if (pg) {
        const { sessionId } = await s.cdp.send('Target.attachToTarget', { targetId: pg.targetId, flatten: true });
        s.targetId = pg.targetId; s.sessionId = sessionId;
        try { await s.cdp.send('Network.enable', {}, sessionId); } catch (e) {}
      } else { await attachPage(s); }
    } catch (e) { await attachPage(s); }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(800);
      try {
        if (s.proc.killed) return { ok: false, message: '登录窗口已关闭' };
        const map = s.sessionId ? await getAllCookies(s) : {};
        if (map.MUSIC_U) { await dispose(); return { ok: true, cookies: map }; }
      } catch (e) {}
    }
    await dispose();
    return { ok: false, message: '等待登录超时，请重试' };
  } catch (e) {
    await dispose();
    return { ok: false, message: e.message };
  }
}

/* 静默登录：配置目录里还留着登录态时直接取回，全程不弹窗 */
async function silentLogin() {
  try {
    const s = await ensure(true);
    // 先访问一次站点，让 cookie 罐加载完整
    try { await s.cdp.send('Page.navigate', { url: MUSIC + '/' }, s.sessionId); } catch (e) {}
    for (let i = 0; i < 12; i++) {
      await sleep(300);
      const map = await getAllCookies(s);
      if (map.MUSIC_U) { return { ok: true, cookies: map }; }
    }
    const map = await getAllCookies(s);
    return { ok: !!(map && map.MUSIC_U), cookies: map };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

module.exports = { read, unikey, open, poll, close, clear, info, visibleLogin, silentLogin, dispose };
