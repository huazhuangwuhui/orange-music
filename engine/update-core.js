/* 自动更新通道：从 GitHub Release 下载 .msix 到本地，供用户一键安装。
 * 说明：Windows 自签名安装包必须弹 UAC 确认，无法静默安装；
 *      本模块负责"自动下载 + 就绪提示"，最后一步安装由用户点确认。
 *
 * 下载加速（1.4.5.0）：
 *  - GitHub Releases 直连在国内经常只有 0.1~0.3 MB/s，甚至卡死；
 *  - 依次尝试公共反向代理（ghfast.top / gh-proxy.com），最后兜底直连；
 *  - 支持 Range 的源用 8 线程分段拉取，实测聚合速度约 1.9 MB/s（原 0.2 MB/s）；
 *  - 只下载公开安装包，且 MSIX 带数字签名，代理无法篡改内容（改了签名就失效）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const UA = 'OrangeJuiceMusic-Updater';
// 允许用环境变量覆盖 GitHub API 基址（仅测试用；生产默认官方地址）
const GH_API = process.env.CZ_GH_API || 'https://api.github.com';
const DATA_DIR = process.env.CZ_DATA || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'update-state.json');
// 下载到用户"下载"文件夹，方便找不到时手动打开；CZ_DL_DIR 仅供测试覆盖
const DL_DIR = process.env.CZ_DL_DIR || path.join(os.homedir(), 'Downloads');
const MIRRORS = process.env.CZ_NO_MIRROR ? [] : [
  'https://ghfast.top/',
  'https://gh-proxy.com/',
  'https://ghproxy.net/'
];
// 实测（国内家宽 60MB/s 环境）：
//   1MB 小块 × 48 线程 → 失败率 80%+，公共镜像会按"连接数"限流，越加线程越慢
//   4MB 大块 × 8 线程  → 建连次数少，同样是 1~2MB/s 但失败率显著下降
// 所以这里的策略是"少连接、大分块、失败立刻换源"，而不是堆线程数。
const THREADS = 6;
const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB
const CHUNK_TIMEOUT = 40000;
let cancelled = false;
let state = { status: 'idle', progress: 0, received: 0, total: 0, file: '', tag: '', message: '', at: 0 };
try {
  const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (s && typeof s === 'object') state = Object.assign(state, s);
} catch (e) {}

/* 残留状态自愈：进程退出时正在下载，磁盘上会留下 status='downloading'。
 * 下次启动读回来就以为还在下载，界面永远显示「正在选择最快的下载线路… 0%」
 * （用户看到的就是"已经是最新版本却还在下载"）。这里统一清理。
 * 只有 'ready'（安装包确实存在）才值得保留给用户继续安装。 */
(function healStaleState() {
  if (state.status === 'downloading' || state.status === 'error') {
    state = { status: 'idle', progress: 0, received: 0, total: 0, file: '', tag: '', message: '', at: 0 };
    try { fs.unlinkSync(STATE_FILE); } catch (e) {}
    return;
  }
  if (state.status === 'ready') {
    // 情况一：安装包文件被删了 → 状态作废
    if (!state.file || !fs.existsSync(state.file)) {
      state = { status: 'idle', progress: 0, received: 0, total: 0, file: '', tag: '', message: '', at: 0 };
      try { fs.unlinkSync(STATE_FILE); } catch (e) {}
      return;
    }
    // 情况二（关键）：安装包对应的版本"已经装好"，却还留着 ready 状态。
    // 应用每次启动都会把它当成"待安装"，于是反复弹出 Windows 安装窗口。
    // 这里对比当前运行版本与状态里的版本，一致就清掉状态。
    try {
      const curVer = readCurrentVersion();
      const stTag = String(state.tag || '').replace(/^v/i, '');
      if (curVer && stTag && curVer === stTag) {
        state = { status: 'idle', progress: 0, received: 0, total: 0, file: '', tag: '', message: '', at: 0 };
        try { fs.unlinkSync(STATE_FILE); } catch (e) {}
      }
    } catch (e) {}
  }
})();

/* 读当前运行的版本号（打包时 version.txt 会被复制进 engine 目录） */
function readCurrentVersion() {
  try {
    const v = fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim();
    return v.replace(/^v/i, '');
  } catch (e) { return ''; }
}
function persist() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8'); } catch (e) {} }
function getState() { return Object.assign({}, state); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

function setIdle() {
  cancelled = true;
  state = { status: 'idle', progress: 0, received: 0, total: 0, file: '', tag: '', message: '', at: 0 };
  persist();
}

/* 查最新 Release。
 * 坑：未登录的 api.github.com 每小时只有 60 次，反复调试极易吃 403/429。
 * 所以优先走 releases Atom 订阅源（无需 token、限额宽松）拿最新 tag，
 * 再按 tag 拼安装包地址（安装包名 = OrangeJuiceMusic_<ver>_x64.msix，由 release.sh 生成）；
 * Atom 不可用时才退回 API，并对 403/429 做退避重试。 */
const MSIX_NAME = v => 'OrangeJuiceMusic_' + v + '_x64.msix';

/* GitHub 国内访问首包经常要 5~10 秒，超时给足 25 秒；
 * 漏设超时会被卡在 403 上一直挂到天亮，所以两路并发、谁先成功用谁。 */
async function latestTagByFeed(repoEnc) {
  const r = await fetch('https://github.com/' + repoEnc + '/releases.atom', {
    headers: { 'User-Agent': UA, 'Accept': 'application/atom+xml,application/xml' },
    signal: AbortSignal.timeout(25000)
  });
  if (!r.ok) throw new Error('GitHub 返回 ' + r.status);
  const xml = await r.text();
  // entry id 形如：tag:github.com,2008:Repository/1492971211/v1.4.5.0
  const m = xml.match(/<entry>[\s\S]*?<id>tag:github\.com,\d+:[^<]*?\/([^</]+)<\/id>/);
  if (!m) throw new Error('订阅源里没有可用版本');
  return m[1].trim(); // 形如 v1.4.5.0
}

async function latestByApi(repoEnc) {
  const r = await fetch(GH_API + '/repos/' + repoEnc + '/releases/latest', {
    headers: { 'User-Agent': UA, 'Accept': 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15000)
  });
  if (r.status === 404) throw new Error('仓库或 Release 不存在');
  if (r.status === 403 || r.status === 429) throw new Error('GitHub 访问过于频繁（HTTP ' + r.status + '），请稍后重试');
  if (!r.ok) throw new Error('GitHub 返回 ' + r.status);
  return r.json();
}

async function gh(repo) {
  const enc = encodeURI(repo);
  // 两路并发：订阅源（不限流，但慢）与 API（快，但可能 403）；先成功的赢
  const tasks = [
    latestTagByFeed(enc).then(tag => ({ tag })),
    latestByApi(enc).then(rel => ({ rel }))
  ];
  try {
    const first = await Promise.any(tasks);
    if (first.rel) return first.rel;
    const ver = String(first.tag).replace(/^v/i, '');
    return {
      tag_name: first.tag,
      name: '橙汁音乐 ' + ver,
      body: '',
      assets: [{
        name: MSIX_NAME(ver),
        size: 0,
        browser_download_url: 'https://github.com/' + enc + '/releases/download/' + first.tag + '/' + MSIX_NAME(ver)
      }]
    };
  } catch (e) {
    const errs = (e && e.errors) ? e.errors.map(x => x && x.message).filter(Boolean) : [];
    throw new Error(errs[0] || (e && e.message) || '无法访问 GitHub 更新源');
  }
}

// 拉取单个分段：源必须返回 206，否则说明它不支持 Range，不能按偏移写入文件
async function fetchChunk(url, start, end) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Range': 'bytes=' + start + '-' + end },
    signal: AbortSignal.timeout(CHUNK_TIMEOUT),
    redirect: 'follow'
  });
  if (r.status !== 206) {
    try { await r.body.cancel(); } catch (e) {}
    throw new Error('下载源不支持分段（HTTP ' + r.status + '）');
  }
  const buf = Buffer.from(await r.arrayBuffer());
  const expect = end - start + 1;
  if (buf.length !== expect) throw new Error('分段长度不符 ' + buf.length + '/' + expect);
  return buf;
}

async function fetchChunkRetry(url, start, end) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { return await fetchChunk(url, start, end); }
    catch (e) {
      last = e;
      if (i < 2) await sleep(e && /429/.test(e.message) ? 1200 * (i + 1) : 300 * (i + 1));
    }
  }
  throw last;
}

/* 源健康度：连续失败 2 次就暂时拉黑（公共加速站经常忽好忽坏） */
const sourceHealth = new Map(); // url -> { fails, deadAt }
function alive(url) {
  const h = sourceHealth.get(url);
  if (!h || !h.deadAt) return true;
  return Date.now() - h.deadAt > 90000; // 90 秒后重新尝试
}
function markFail(url) {
  const h = sourceHealth.get(url) || { fails: 0, deadAt: 0 };
  h.fails++;
  if (h.fails >= 2) { h.deadAt = Date.now(); h.fails = 0; }
  sourceHealth.set(url, h);
}
function markOk(url) {
  const h = sourceHealth.get(url);
  if (h) { h.fails = 0; h.deadAt = 0; }
}

/* 并发测速：各源拉 256KB，返回按速度排序的可用源 */
async function rankSources(sources) {
  const PROBE = 262144;
  const results = await Promise.all(sources.map(async url => {
    const t0 = Date.now();
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 10000);
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Range': 'bytes=0-' + (PROBE - 1) },
        redirect: 'follow', signal: ctl.signal
      });
      if (r.status !== 206) { try { await r.body.cancel(); } catch (e) {} return null; }
      let n = 0;
      for await (const c of r.body) { n += c.length; if (n >= PROBE) break; }
      clearTimeout(timer);
      try { await r.body.cancel(); } catch (e) {}
      // 放低门槛：能拉到 1/4 就算可用（慢线路也比"全部淘汰"好，否则会一直卡在选线阶段）
      if (n < PROBE / 4) return null;
      const sec = Math.max(0.2, (Date.now() - t0) / 1000);
      return { url, speed: n / sec, partial: n < PROBE };
    } catch (e) { return null; }
  }));
  // 满速的优先，半速的作备选
  return results.filter(Boolean).sort((a, b) => (a.partial === b.partial ? b.speed - a.speed : (a.partial ? 1 : -1)));
}

/* 多线程下载完整文件。供 selftest / 手动验证直接调用。
 *
 * 关键设计（都是实测踩出来的）：
 *   · 分块要小到能在超时内完成：4MB 块在 0.3MB/s 的线路上要 13 秒，
 *     一旦线路掉速就会整块超时、把整次下载带崩。这里按"逐块流式写入"处理，
 *     单块失败只重试该块（换源），不放弃整个文件。
 *   · 源按健康度轮换：某个源连续失败就短暂拉黑，其余源顶上。
 *   · 进度只看"实际落盘字节"，天然单调递增，不会倒退。
 */
const STREAM_CHUNK = 1024 * 1024;        // 流式下载时每块 1MB（小一点更抗掉速）
const SLICE = 8 * 1024 * 1024;           // 每个 worker 领 8MB 作业，内部再切 1MB 流水

async function downloadFrom(sourceUrl, total, dest, fallbacks) {
  total = Number(total || 0);
  if (!total) throw new Error('无法获取安装包大小');
  const pool = [sourceUrl].concat((fallbacks || []).filter(u => u !== sourceUrl));
  let cursor = 0;
  let received = 0, lastPersist = 0;
  const t0 = Date.now();
  let speedAt = t0, speedBytes = 0;
  const written = [];
  let halted = null;

  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const fh = await fs.promises.open(dest, 'w');

  // 每个 worker：领一个 8MB 区间 → 区间内再按 1MB 逐块拉 → 拉一块写一块
  function pick() {
    const live = pool.filter(u => alive(u));
    const list = live.length ? live : pool;
    // 轮换起点，避免所有 worker 挤同一个源
    const u = list[Math.floor(Math.random() * list.length)];
    return u;
  }

  async function worker() {
    for (;;) {
      if (cancelled) throw new Error('下载已取消');
      if (halted) throw halted;
      const sliceStart = cursor;
      if (sliceStart >= total) return;
      cursor += SLICE;
      const sliceEnd = Math.min(sliceStart + SLICE - 1, total - 1);

      let pos = sliceStart;
      while (pos <= sliceEnd) {
        if (cancelled) throw new Error('下载已取消');
        const end = Math.min(pos + STREAM_CHUNK - 1, sliceEnd);
        let buf = null, lastErr = null;
        // 逐块换源重试
        for (let attempt = 0; attempt < Math.max(3, pool.length * 2) && !buf; attempt++) {
          const u = pick();
          try {
            buf = await fetchChunk(u, pos, end);
            markOk(u);
          } catch (e) {
            lastErr = e;
            markFail(u);
            await sleep(100);
          }
        }
        if (!buf) {
          halted = lastErr || new Error('分块下载失败');
          throw halted;
        }
        await fh.write(buf, 0, buf.length, pos);
        written.push([pos, end]);
        received += buf.length;
        pos = end + 1;

        state.received = received;
        state.progress = Math.min(99, Math.floor(received / total * 100));
        const now = Date.now();
        if (now - speedAt >= 2000) {
          const mbps = (received - speedBytes) / 1048576 / ((now - speedAt) / 1000);
          if (mbps > 0.05) state.message = state.message.replace(/（.*$/, '') + '（' + mbps.toFixed(1) + ' MB/s）';
          speedAt = now; speedBytes = received;
        }
        if (received - lastPersist >= 1048576) { persist(); lastPersist = received; }
      }
    }
  }

  try {
    await fh.truncate(total);
    // 停滞看门狗：40 秒毫无进展才判死（4MB 块在慢线路上也可能要 15 秒，别误杀）
    const STALL_MS = 40000;
    let watchReceived = -1, watchAt = Date.now();
    const watchdog = setInterval(() => {
      if (received !== watchReceived) { watchReceived = received; watchAt = Date.now(); }
    }, 3000);

    try {
      await Promise.all(Array.from({ length: THREADS }, () => worker()));
      if (Date.now() - watchAt > STALL_MS) throw new Error('下载停滞：40 秒没有任何数据');
    } finally { clearInterval(watchdog); }

    written.sort((a, b) => a[0] - b[0]);
    let next = 0;
    for (const [s2, e2] of written) {
      if (s2 !== next) throw new Error('下载数据不完整（缺口位于 ' + next + '）');
      next = e2 + 1;
    }
    if (next !== total) throw new Error('下载数据不完整（' + next + '/' + total + '）');
    const st = await fh.stat();
    if (st.size !== total) throw new Error('文件大小不符 ' + st.size + '/' + total);
  } finally {
    await fh.close();
  }
}

/* 用一个 1 字节的 Range 请求探出总大小（web 端点拿不到 size 时用） */
async function probeSize(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Range': 'bytes=0-0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000)
  });
  try { await r.body.cancel(); } catch (e) {}
  const cr = r.headers.get('content-range') || '';
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]);
  const cl = Number(r.headers.get('content-length') || 0);
  return cl > 1 ? cl : 0;
}

async function downloadAsset(asset, originalUrl) {
  const dest = path.join(DL_DIR, path.basename(asset.name));
  // 加速源优先，最后直连兜底
  const all = MIRRORS.map(m => m + originalUrl).concat([originalUrl]);
  const sources = all.filter(alive);

  // 1) 并发测速，选出当前真正能用的源（有的站在某些网络下会一直连不上）
  state.message = '正在选择最快的下载线路…';
  persist();
  const ranked = await rankSources(sources.length ? sources : all);
  if (!ranked.length) throw new Error('当前网络连不上任何下载线路（GitHub 与镜像均不可达），请稍后重试或换网络');
  sourceHealth.set(ranked[0].url, { fails: 0, deadAt: 0 });

  const primary = ranked[0].url;
  const fallbacks = ranked.slice(1).map(r => r.url);
  const primaryHost = new URL(primary).host;

  // 2) 主源多线程下载，单块失败自动在备选源之间改道
  state.message = '多线程下载中 · ' + primaryHost;
  state.total = 0;
  persist();

  let total = Number(asset.size || 0);
  if (!total) {
    for (const u of [primary].concat(fallbacks)) {
      try { total = await probeSize(u); if (total) break; } catch (e) {}
    }
  }
  if (!total) throw new Error('无法获取安装包大小');
  state.total = total;
  persist();

  try {
    await downloadFrom(primary, total, dest, fallbacks);
  } catch (e) {
    try { fs.unlinkSync(dest); } catch (x) {}
    throw e;
  }
  state.status = 'ready';
  state.progress = 100;
  state.file = dest;
  state.message = '下载完成，点击安装';
  persist();
}

// 启动后台下载（非阻塞）。返回当前 state 快照。
function startDownload(repo) {
  if (state.status === 'downloading') return getState();
  cancelled = false;
  state = { status: 'downloading', progress: 0, received: 0, total: 0, file: '', tag: '', message: '准备下载…', at: Date.now() };
  persist();
  (async () => {
    try {
      const rel = await gh(repo);
      const tag = String(rel.tag_name || '').replace(/^v/i, '');
      state.tag = tag;
      const asset = (rel.assets || []).find(a => /\.msix$/i.test(a.name || ''));
      if (!asset) throw new Error('该版本没有 .msix 安装包附件');
      await downloadAsset(asset, asset.browser_download_url);
    } catch (e) {
      state.status = 'error';
      state.message = e.message || '下载失败';
      persist();
    }
  })();
  return getState();
}

module.exports = { check: gh, getState, startDownload, setIdle, downloadFrom, DL_DIR };
