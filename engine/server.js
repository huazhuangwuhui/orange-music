/*
 * 橙汁音乐 - 无界面引擎入口
 * 只启动本地 HTTP 服务，界面由 WinUI3 宿主的 WebView2 加载。
 * 启动后向 stdout 输出 "CZ_PORT <port>"，宿主据此导航。
 */
'use strict';
const path = require('path');
const bili = require('./bili-core');
const netease = require('./netease-core');
const bridge = require('./browser-bridge');

const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');

// 把浏览器桥接到网易云模块：扫码登录 / 可见登录 / 静默登录
netease.setScanBridge({
  unikey: () => bridge.unikey(),
  open: k => bridge.open(k),
  poll: k => bridge.poll(k),
  read: () => bridge.read(),
  close: () => bridge.close(),
  clear: () => bridge.clear(),
  info: () => bridge.info()
});
netease.setBrowserLogin(() => bridge.visibleLogin());

const server = bili.createServer();
server.on('error', e => {
  console.error('SERVER_ERROR ' + e.message);
  process.exit(1);
});
server.listen(Number(process.env.CZ_PORT) || 0, '127.0.0.1', () => {
  const port = server.address().port;
  console.log('CZ_PORT ' + port);
  console.log('CZ_DATA ' + DATA_DIR);
  startHeal(port);
});

/* 启动自愈：本地凭证丢了但浏览器配置里还有登录态 → 静默补回，用户无感 */
async function startHeal(port) {
  if (netease.isLogged()) return;
  try {
    const r = await bridge.silentLogin();
    if (r && r.ok && r.cookies) {
      netease.importCookies(r.cookies);
      if (netease.isLogged()) console.log('CZ_HEAL ok');
    }
  } catch (e) { console.log('CZ_HEAL fail ' + e.message); }
}

/* 宿主关闭时（stdin 关闭或收到 shutdown）优雅退出；仅在宿主显式要求监视 stdin 时启用 */
function shutdown() {
  try { bridge.dispose(); } catch (e) {}
  try { server.close(); } catch (e) {}
  setTimeout(() => process.exit(0), 200);
}
if (process.env.CZ_WATCH_STDIN === '1') {
  process.stdin.on('data', d => {
    if (String(d).indexOf('shutdown') >= 0) shutdown();
  });
  process.stdin.on('end', shutdown);
}

/* 父进程看门狗：宿主被强杀（任务管理器结束进程）时，引擎自己退出，避免残留 node 进程 */
if (process.env.CZ_PARENT_PID) {
  const ppid = Number(process.env.CZ_PARENT_PID);
  setInterval(() => {
    try { process.kill(ppid, 0); } catch (e) { shutdown(); }
  }, 3000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', e => {
  console.error('UNCAUGHT ' + (e && e.stack || e));
  try { bili.logError('fatal', 'engine', e && e.message || String(e), e && e.stack); } catch (_) {}
});
process.on('unhandledRejection', e => {
  console.error('UNHANDLED_REJECTION ' + (e && e.stack || e));
  try { bili.logError('error', 'engine', 'unhandledRejection: ' + (e && e.message || String(e)), e && e.stack); } catch (_) {}
});
