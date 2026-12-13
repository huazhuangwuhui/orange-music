// 用无头 Chromium 把「开源 SVG 图标 + 橙色渐变底」渲染成高清 PNG。
// 图标来源：Material Symbols Rounded（Google 官方，Apache 2.0，可自由商用）
// 截图走 Target.attachToTarget 会话（与项目里验证过的 shot.js 一致）。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
const PORT = 9433;
const DIR = path.join(__dirname, 'dl-icons');
const OUT = path.join(__dirname, 'candidates');
const SIZE = 1024;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function json(p) {
  for (let i = 0; i < 80; i++) {
    try { return await (await fetch('http://127.0.0.1:' + PORT + p)).json(); }
    catch (e) { await sleep(200); }
  }
  throw new Error('devtools not ready');
}

const CANDIDATES = [
  { file: 'ms_music_note.svg', name: 'A_music_note' },
  { file: 'ms_library_music.svg', name: 'B_library_music' },
  { file: 'ms_audiotrack.svg', name: 'C_audiotrack' },
  { file: 'ms_album.svg', name: 'D_album' },
  { file: 'ms_graphic_eq.svg', name: 'E_graphic_eq' },
  { file: 'ms_queue_music.svg', name: 'F_queue_music' },
];

const BG = 'linear-gradient(160deg,#FFD35E 0%,#FFB13A 40%,#FF861A 100%)';

function extract(svgText) {
  const vb = (svgText.match(/viewBox="([^"]+)"/) || [])[1] || '0 0 24 24';
  const paths = [...svgText.matchAll(/<path[^>]*d="([^"]+)"[^>]*\/?>/g)].map(m => m[1]);
  return { viewBox: vb, body: paths.map(d => `<path d="${d}"/>`).join('') };
}

function html(viewBox, body) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden}
    .icon{width:${SIZE}px;height:${SIZE}px;position:relative;
      background:${BG};display:flex;align-items:center;justify-content:center;overflow:hidden}
    .icon::before{content:'';position:absolute;left:-8%;top:-14%;width:74%;height:74%;
      background:radial-gradient(circle,rgba(255,255,255,.5) 0%,rgba(255,255,255,0) 70%)}
    svg{width:60%;height:60%;position:relative;z-index:1;
      filter:drop-shadow(0 ${Math.round(SIZE*0.012)}px ${Math.round(SIZE*0.026)}px rgba(180,80,0,.30))}
    svg path{fill:#fff}
  </style></head><body>
    <div class="icon"><svg viewBox="${viewBox}" xmlns="http://www.w3.org/2000/svg">${body}</svg></div>
  </body></html>`;
}

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  const p = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT,
    '--user-data-dir=C:/Users/Administrator/AppData/Local/Temp/cz-icon-profile',
    '--window-size=1100,1100', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--hide-scrollbars', '--force-device-scale-factor=1', 'about:blank',
  ], { stdio: 'ignore' });

  const ver = await json('/json/version');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params, sessionId) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params: params || {}, sessionId }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error('timeout ' + method)); } }, 20000);
  });
  const opened = new Promise(r => ws.addEventListener('open', r));
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const h = pending.get(m.id); pending.delete(m.id);
      m.error ? h.rej(new Error(m.error.message)) : h.res(m.result);
    }
  });
  await opened;

  const t = await send('Target.createTarget', { url: 'about:blank' });
  const att = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const sid = att.sessionId;
  await send('Page.enable', {}, sid);
  await send('Runtime.enable', {}, sid);
  // 截图默认不带 alpha，必须覆盖背景为全透明
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }, sid);
  await send('Emulation.setDeviceMetricsOverride', { width: SIZE, height: SIZE, deviceScaleFactor: 1, mobile: false }, sid);

  for (const c of CANDIDATES) {
    const f = path.join(DIR, c.file);
    if (!fs.existsSync(f)) { console.log('跳过 ' + c.file); continue; }
    const { viewBox, body } = extract(fs.readFileSync(f, 'utf8'));
    const doc = html(viewBox, body);
    const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(doc);
    await send('Page.navigate', { url: dataUrl }, sid);
    await sleep(900);
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sid);
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(path.join(OUT, c.name + '.png'), buf);
    console.log('已渲染 ' + c.name + ' (' + buf.length + 'B)');
  }

  try { await send('Browser.close'); } catch (e) {}
  try { p.kill(); } catch (e) {}
  console.log('完成 -> ' + OUT);
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
