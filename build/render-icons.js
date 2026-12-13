// 用无头 Chromium 把 note.svg 渲染成任务栏所需的各个尺寸 PNG（透明底）。
// 比 GDI+ 手绘路径可靠：SVG 里形状就是所见即所得，缩放由浏览器负责抗锯齿。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHROME = 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
const PORT = 9433;
const ROOT = 'F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build';
const OUT = path.join(ROOT, 'msix-assets');
const UDD = 'C:/Users/Administrator/AppData/Local/Temp/cz-icon-profile';
const SIZES = [16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 128, 256];

const svg = fs.readFileSync(path.join(ROOT, 'note.svg'), 'utf8');
// 浅色任务栏需要深色图标：Windows 不会给 MSIX 应用自动反色，
// 只提供白色版的话，浅色任务栏上图标几乎看不见。
const svgDark = fs.readFileSync(path.join(ROOT, 'note-dark.svg'), 'utf8');
function html(size, dark) {
  // 小尺寸把音符稍微放大，视觉重量才够
  const pad = size <= 48 ? 0.06 : 0.10;
  const body = dark ? svgDark : svg;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent}
    #box{width:${size}px;height:${size}px;box-sizing:border-box;padding:${(size * pad).toFixed(2)}px}
    svg{display:block;width:100%;height:100%}
  </style></head><body><div id="box">${body}</div></body></html>`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function json(p) {
  for (let i = 0; i < 80; i++) {
    try { return await (await fetch('http://127.0.0.1:' + PORT + p)).json(); }
    catch (e) { await sleep(150); }
  }
  throw new Error('devtools not ready');
}

(async () => {
  fs.rmSync(UDD, { recursive: true, force: true });
  const proc = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UDD,
    '--hide-scrollbars', '--default-background-color=00000000',
    '--no-first-run', '--no-default-browser-check', 'about:blank'
  ], { stdio: 'ignore' });

  const ver = await json('/json/version');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params, sid) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params: params || {}, sessionId: sid }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error('timeout ' + method)); } }, 20000);
  });
  await new Promise(r => ws.addEventListener('open', r));
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const h = pending.get(m.id); pending.delete(m.id);
      m.error ? h.rej(new Error(m.error.message)) : h.res(m.result);
    }
  });

  for (const dark of [false, true]) {
    for (const size of SIZES) {
      const tmp = path.join(ROOT, '_icon_tmp.html');
      fs.writeFileSync(tmp, html(size, dark), 'utf8');
      const t = await send('Target.createTarget', { url: 'file:///' + tmp.replace(/\\/g, '/') });
      const att = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      const sid = att.sessionId;
      await send('Page.enable', {}, sid);
      // 关键：必须显式把默认背景设成全透明，否则截图会带一层不透明白底，
      // 存成 PNG 就是 3 通道、任务栏上显示成一个白方块（就是用户看到的样子）。
      await send('Emulation.setDefaultBackgroundColorOverride', {
        color: { r: 0, g: 0, b: 0, a: 0 }
      }, sid);
      await send('Emulation.setDeviceMetricsOverride', {
        width: size, height: size, deviceScaleFactor: 1, mobile: false
      }, sid);
      await sleep(300);
      const shot = await send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: false, fromSurface: true,
        clip: { x: 0, y: 0, width: size, height: size, scale: 1 }
      }, sid);
      // 白色版走标准名；深色版加 altform-dark 后缀（配对 altform-unplated 一起用）
      const name = dark
        ? 'Square44x44Logo_altform-dark_targetsize-' + size + '.png'
        : 'Square44x44Logo_targetsize-' + size + '.png';
      const file = path.join(OUT, name);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log('  ' + (dark ? 'dark ' : 'light') + ' ' + size + ' -> ' + name + ' (' + fs.statSync(file).size + 'B)');
      await send('Target.closeTarget', { targetId: t.targetId });
    }
  }
  fs.rmSync(path.join(ROOT, '_icon_tmp.html'), { force: true });
  try { await send('Browser.close'); } catch (e) {}
  try { proc.kill(); } catch (e) {}
  console.log('done');
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
