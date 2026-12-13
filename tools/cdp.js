// 后台验证：连接到已运行 App 的 WebView2（CZ_DEBUG=1 时开的 9333 端口），在页面里执行 JS
// 用法: node tools/cdp.js <port> "<js1>" "<js2>" ...
const PORT = process.argv[2] || 9333;
const EXPRS = process.argv.slice(3);

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); break; } catch (e) { await sleep(250); }
  }
  if (!list) { console.log('NO_DEVTOOLS'); process.exit(1); }
  const page = list.find(t => t.type === 'page' && /127\.0\.0\.1|localhost/.test(t.url || '')) || list.find(t => t.type === 'page');
  if (!page) { console.log('NO_PAGE'); process.exit(1); }
  console.log('attached:', page.url);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  const send = (method, params) => new Promise((res, rej) => {
    const mid = ++id; pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error('timeout ' + method)); } }, 15000);
  });
  await new Promise(r => ws.addEventListener('open', r));
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const h = pending.get(m.id); pending.delete(m.id); m.error ? h.rej(new Error(m.error.message)) : h.res(m.result); }
  });

  await send('Runtime.enable');
  for (const js of EXPRS) {
    try {
      const r = await send('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true });
      const err = r.exceptionDetails ? ('EX ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text)) : '';
      console.log((err || JSON.stringify(r.result && r.result.value)).slice(0, 500));
    } catch (e) { console.log('ERR ' + e.message); }
    await sleep(400);
  }
  try { ws.close(); } catch (e) {}
  process.exit(0);
})().catch(e => { console.log('ERR ' + e.message); process.exit(1); });
