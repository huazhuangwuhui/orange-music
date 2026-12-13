// 用 CDP 驱动无头 Chromium：打开页面 → 依次执行动作 → 截图
// 用法: node shot.js <url> <out.png> [jsAction ...]
const { spawn } = require('child_process');
const fs = require('fs');

const CHROME = 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
const PORT = 9411;
const URL_ = process.argv[2];
const OUT = process.argv[3];
const ACTIONS = process.argv.slice(4);
const UDD = 'C:/Users/Administrator/AppData/Local/Temp/cz-shot-profile';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function json(pathname) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + pathname);
      return await r.json();
    } catch (e) { await sleep(200); }
  }
  throw new Error('devtools not ready');
}

(async () => {
  fs.rmSync(UDD, { recursive: true, force: true });
  const p = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UDD,
    '--window-size=1360,880', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--disable-gpu', '--no-first-run', '--no-default-browser-check', 'about:blank'
  ], { stdio: 'ignore', detached: false });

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
    if (m.id && pending.has(m.id)) { const h = pending.get(m.id); pending.delete(m.id); m.error ? h.rej(new Error(m.error.message)) : h.res(m.result); }
  });
  await opened;

  const t = await send('Target.createTarget', { url: 'about:blank' });
  const att = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const sid = att.sessionId;
  await send('Page.enable', {}, sid);
  await send('Runtime.enable', {}, sid);
  await send('Page.navigate', { url: URL_ }, sid);
  await sleep(2500);

  for (const js of ACTIONS) {
    const r = await send('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true }, sid);
    console.log('action', js.slice(0, 60), '->', JSON.stringify(r.result && r.result.value).slice(0, 200));
    await sleep(1800);
  }

  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sid);
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('saved', OUT, fs.statSync(OUT).size);
  try { await send('Browser.close'); } catch (e) {}
  try { p.kill(); } catch (e) {}
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
