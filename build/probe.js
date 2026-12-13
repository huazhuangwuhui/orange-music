// 诊断工具：打开页面 → 抓所有 pageerror / console.error 的完整堆栈 → 执行动作
// 用法: node build/probe.js <url> [jsAction ...]
const { spawn } = require('child_process');
const fs = require('fs');

const CHROME = 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
const PORT = 9422;
const URL_ = process.argv[2];
const ACTIONS = process.argv.slice(3);
const UDD = 'C:/Users/Administrator/AppData/Local/Temp/cz-probe-profile';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function json(pathname) {
  for (let i = 0; i < 60; i++) {
    try { return await (await fetch('http://127.0.0.1:' + PORT + pathname)).json(); }
    catch (e) { await sleep(200); }
  }
  throw new Error('devtools not ready');
}

(async () => {
  fs.rmSync(UDD, { recursive: true, force: true });
  const p = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UDD,
    '--window-size=1360,880', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', 'about:blank'
  ], { stdio: 'ignore' });

  const ver = await json('/json/version');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const errors = [];
  const send = (method, params, sessionId) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params: params || {}, sessionId }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error('timeout ' + method)); } }, 20000);
  });
  await new Promise(r => ws.addEventListener('open', r));
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const h = pending.get(m.id); pending.delete(m.id);
      m.error ? h.rej(new Error(m.error.message)) : h.res(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      const ex = d.exception || {};
      errors.push('[exception] ' + (ex.description || d.text || '').split('\n').slice(0, 6).join(' | '));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push('[console.error] ' + (m.params.args || []).map(a => a.description || a.value).join(' ').slice(0, 400));
    }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      errors.push('[log] ' + m.params.entry.text.slice(0, 300));
    }
  });

  const t = await send('Target.createTarget', { url: 'about:blank' });
  const att = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const sid = att.sessionId;
  await send('Page.enable', {}, sid);
  await send('Runtime.enable', {}, sid);
  await send('Log.enable', {}, sid);
  await send('Page.navigate', { url: URL_ }, sid);
  await sleep(3000);
  if (errors.length) { console.log('--- 载入阶段错误 ---'); errors.forEach(e => console.log(e)); }
  errors.length = 0;

  for (const js of ACTIONS) {
    try {
      const r = await send('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true }, sid);
      const v = r.result && (r.result.value !== undefined ? r.result.value : r.result.description);
      console.log('> ' + js.slice(0, 70));
      console.log('  = ' + JSON.stringify(v).slice(0, 500));
      if (r.exceptionDetails) {
        const ex = r.exceptionDetails.exception || {};
        console.log('  !! ' + (ex.description || r.exceptionDetails.text || '').split('\n').slice(0, 8).join('\n  !! '));
      }
    } catch (e) { console.log('  !! throw ' + e.message); }
    await sleep(1500);
    if (errors.length) { errors.forEach(e => console.log('  [async] ' + e)); errors.length = 0; }
  }

  try { await send('Browser.close'); } catch (e) {}
  try { p.kill(); } catch (e) {}
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
