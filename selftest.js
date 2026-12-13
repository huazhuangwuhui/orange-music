#!/usr/bin/env node
/*
 * 橙汁音乐 · 打包前自检
 * 用法：node selftest.js
 * 作用：打包前跑一遍确定性回归检查，避免"打包了才发现没生效"。
 *
 * 分两类：
 *   [硬] 本地确定性检查 —— 失败则 exit 1，中止打包（语法/版本/布局/代理逻辑）
 *   [软] 依赖第三方网络 —— 失败只警告不中止（搜索/歌词，网易云随时可能抽风）
 *
 * 脚本自包含：自己启动一个临时引擎实例，测完自动关掉，不碰用户正在用的实例。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = __dirname;
const PORT = 18900 + Math.floor(Math.random() * 80); // 随机端口，避免冲突
const DATA = path.join(ROOT, 'devdata', 'selftest');
const BASE = 'http://127.0.0.1:' + PORT;

let hardFail = 0, softFail = 0;
const ok = m => console.log('  \x1b[32m✓\x1b[0m ' + m);
const warn = m => { softFail++; console.log('  \x1b[33m⚠\x1b[0m ' + m + '（仅警告，不中止打包）'); };
const fail = m => { hardFail++; console.log('  \x1b[31m✗\x1b[0m ' + m); };
const head = m => console.log('\n\x1b[36m▸ ' + m + '\x1b[0m');
const read = p => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch (e) { return ''; } };

async function http(url, opts = {}, timeout = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const txt = await r.text();
    let body; try { body = JSON.parse(txt); } catch (e) { body = txt; }
    return { status: r.status, ct: r.headers.get('content-type') || '', body };
  } finally { clearTimeout(t); }
}

async function main() {
  // ==================== 1. 本地确定性检查（硬） ====================
  head('1/5 语法与编译');
  {
    let syntaxOk = true;
    for (const f of ['bili-core.js', 'netease-core.js', 'qq-core.js', 'server.js', 'download-core.js', 'qr-core.js', 'update-core.js']) {
      if (!fs.existsSync(path.join(ROOT, 'engine', f))) continue;
      try { execSync('node --check "' + path.join(ROOT, 'engine', f) + '"', { stdio: 'pipe' }); }
      catch (e) { fail('engine/' + f + ' 语法错误'); syntaxOk = false; }
    }
    try { execSync('node --check "' + path.join(ROOT, 'engine', 'src', 'app.js') + '"', { stdio: 'pipe' }); }
    catch (e) { fail('app.js 语法错误'); syntaxOk = false; }
    if (syntaxOk) ok('全部 JS 语法通过');
  }

  head('2/5 版本号一致性');
  {
    const ver = read('version.txt').replace(/[\s\r\n]/g, '');
    const manifest = read('build/AppxManifest.xml');
    const csproj = read('src/OrangeJuiceMusic.csproj');
    if (!ver) fail('version.txt 为空');
    else {
      ok('version.txt = ' + ver);
      if (manifest.indexOf('Version="' + ver + '"') < 0) fail('AppxManifest.xml 版本与 version.txt 不一致');
      else ok('AppxManifest.xml 同步');
      // csproj 惯例：FileVersion 四段、Version 三段（见 bump-version.sh）
      const ver3 = ver.split('.').slice(0, 3).join('.');
      const fileVerOk = csproj.indexOf('<FileVersion>' + ver + '</FileVersion>') >= 0;
      const verOk = csproj.indexOf('<Version>' + ver3 + '</Version>') >= 0;
      if (fileVerOk && verOk) ok('csproj 同步（FileVersion ' + ver + ' / Version ' + ver3 + '）');
      else fail('csproj 版本与 version.txt 不一致（期望 FileVersion=' + ver + ', Version=' + ver3 + '）');
    }
  }

  head('3/5 主题按钮防回归（上次"点不到"的坑）');
  {
    const css = read('engine/src/styles.css');
    const xaml = read('src/MainWindow.xaml');
    const html = read('engine/src/index.html');
    const js = read('engine/src/app.js');

    const mr = (css.match(/\.top-right\{[^}]*margin-right:(\d+)px/) || [])[1];
    const bw = (css.match(/\.top-right \.round-btn\{[^}]*width:(\d+)px/) || [])[1];
    const dm = (xaml.match(/x:Name="DragBar"[^>]*?Margin="0,0,(\d+),0"/s) || [])[1];
    if (!mr || !bw || !dm) { fail('未能解析主题按钮/DragBar 定位值，无法验证防重叠'); }
    else {
      const btnRightEdge = 12 + Number(mr);
      const btnLeftEdge = btnRightEdge + Number(bw);
      const dragStart = Number(dm);
      if (btnLeftEdge <= dragStart) ok('主题按钮(右' + btnRightEdge + '~' + btnLeftEdge + 'px) 与拖拽区(右' + dragStart + 'px起) 无重叠，可点击');
      else fail('主题按钮被 DragBar 覆盖！按钮左缘' + btnLeftEdge + 'px > 拖拽区起点' + dragStart + 'px → 点击会被吞');
    }
    if (html.indexOf('id="btnTheme"') < 0) fail('index.html 缺少 #btnTheme');
    if (!/__mediaKey/.test(js)) fail('app.js 缺少 window.__mediaKey（系统媒体键）');
    if (!/DEFAULT_UPDATE_REPO/.test(js)) fail('app.js 缺少默认更新源');
    if (!/COVER_PH|img-fallback/.test(js)) fail('app.js 缺少封面降级逻辑');
    if (!/renderUpdateState/.test(js)) fail('app.js 缺少自动更新渲染逻辑');
    if (html.indexOf('id="updateNowBtn"') < 0) fail('index.html 缺少「更新」按钮 #updateNowBtn');
    if (!/autoInstall/.test(js)) fail('app.js 缺少自动安装逻辑');
    if (html.indexOf('id="updateRepoInput"') >= 0) fail('index.html 仍残留更新源输入框 #updateRepoInput（应已移除）');
    // 歌词双色：两个取色控件 + 前后端字段都要在
    if (html.indexOf('id="dlTextColor"') < 0 || html.indexOf('id="dlLitColor"') < 0)
      fail('index.html 缺少歌词取色控件 #dlTextColor / #dlLitColor');
    if (!/textColor/.test(js) || !/litColor/.test(js)) fail('app.js 缺少歌词颜色字段（textColor/litColor）');
    if (!/_litR/.test(read('src/LyricHost.cs')))
      fail('LyricHost.cs 未支持自定义进度颜色');
    // 残留下载状态自愈
    const updaterSrc = read('engine/update-core.js');
    if (!/healStaleState/.test(updaterSrc))
      fail('update-core.js 缺少残留 downloading 状态自愈逻辑（会导致显示假进度）');
    // 已安装版本必须让 ready 状态作废，否则每次启动都弹 Windows 安装窗口
    if (!/readCurrentVersion/.test(updaterSrc))
      fail('update-core.js 缺少「已安装版本清理 ready 状态」逻辑（会导致每次启动弹安装窗）');
    if (!/_updateFlowActive/.test(js))
      fail('app.js 缺少用户主动更新标记，可能在启动时自动触发安装窗口');
    // 三源聚合（发现页 + 搜索）
    if (!/loadDiscoverMix/.test(js)) fail('app.js 缺少三源聚合发现页 loadDiscoverMix');
    if (!/doSearchMix/.test(js)) fail('app.js 缺少三源聚合搜索 doSearchMix');
    if (!/discoverMode/.test(js)) fail('app.js 缺少发现页聚合模式开关');
    if (!/sr-grid/.test(read('engine/src/styles.css'))) fail('styles.css 缺少三列并排样式 .sr-grid');
    if (!/sr-grid-/.test(js)) fail('app.js 聚合搜索未输出三列并排结构');
    // 聚合搜索必须支持往下拉加载更多
    if (!/mixState/.test(js)) fail('app.js 聚合搜索缺少分页累积状态 mixState（会导致无法加载更多）');
    // 歌单搜索也必须双源聚合
    if (!/search-playlist/.test(js)) fail('app.js 缺少歌单搜索接口调用');
    if (!/plMix/.test(js)) fail('app.js 歌单搜索缺少按源累积状态 plMix（无法两列并排+加载更多）');
    if (/歌单搜索仅支持网易云音源/.test(js)) fail('app.js 仍残留「歌单搜索仅支持网易云音源」提示');
    if (!/pickStartupSong/.test(js)) fail('app.js 缺少启动随机预选歌曲逻辑');
    if (!/ensureQueueFromPreset/.test(js)) fail('app.js 缺少预选队列补齐（点下一首会没反应）');
    if (!/enabled: !!d\.enabled/.test(js)) fail('app.js 桌面歌词开关未持久化（重启后会被重置）');
    if (!/橙汁音乐 正在播放中/.test(js)) fail('app.js 缺少无歌词占位文案');
    if (!/_hover/.test(read('src/LyricHost.cs'))) fail('LyricHost 缺少鼠标悬停底板逻辑');
    if (!/FinishLayer/.test(read('src/LyricHost.cs'))) fail('LyricHost 缺少 alpha 反推处理（会出灰方块）');
    if (!/id="closeAction"/.test(html)) fail('index.html 缺少关闭行为设置项 #closeAction');
    if (!/TrayIcon/.test(read('src/MainWindow.xaml.cs'))) fail('MainWindow 未接入托盘');
    // 网易云歌单必须用 v6 接口：老接口 /api/playlist/detail 返回残缺数据（trackCount/trackIds 都错），
    // 是"歌单只显示 20 首"的根因，不能改回去。
    const ncCore = read('engine/netease-core.js');
    if (!/v6\/playlist\/detail/.test(ncCore)) fail('netease-core 未使用 v6 歌单接口（老接口数据残缺，会导致歌单只显示 20 首）');
    // 每日推荐：算法四阶段 + 发现页区块 + 行为埋点
    if (!/function buildDailyRecommend/.test(js)) fail('app.js 缺少每日推荐算法 buildDailyRecommend');
    if (!/function buildProfile/.test(js)) fail('app.js 缺少画像 buildProfile');
    if (!/function recallCandidates/.test(js)) fail('app.js 缺少召回 recallCandidates');
    if (!/function settleTrack/.test(js)) fail('app.js 缺少播放行为埋点 settleTrack（推荐会缺关键信号）');
    if (!/dailyRecList/.test(html)) fail('index.html 缺少每日推荐区块 #dailyRecList');
    if (!/dailyRecPlayAll/.test(html)) fail('index.html 缺少每日推荐「播放全部」按钮');
    // 卡片化：hero 位置换成横向卡片
    if (!/dailyRecCards/.test(html)) fail('index.html 缺少每日推荐卡片区 #dailyRecCards');
    if (!/dr-card-main/.test(read('engine/src/styles.css'))) fail('styles.css 缺少每日推荐大卡样式');
    // 推荐音源设置要真正作用于推荐
    if (!/function searchBySource/.test(js)) fail('app.js 缺少多源搜索 searchBySource（推荐不会跟随音源设置）');
    if (!/function fetchHotBySources/.test(js)) fail('app.js 缺少多源热门保底');
    // 推荐必须过滤「已知歌曲」（QQ/Spotify 的做法），否则会推一堆听烂的老歌
    if (!/function buildKnownSongs/.test(js)) fail('app.js 缺少已知歌曲库 buildKnownSongs');
    if (!/function isKnown/.test(js)) fail('app.js 缺少 isKnown 过滤');
    if (!/!isKnown\(x\)/.test(js)) fail('推荐主流程未用 isKnown 过滤（会推出已收藏/已听过的歌）');
    // 函数被调用但没定义 → 推荐流程会抛异常、静默返回旧缓存（踩过一次）
    if (/contentKind\(/.test(js) && !/function contentKind/.test(js)) {
      fail('app.js 调用了 contentKind 但没有定义（推荐会抛异常并退化成旧缓存）');
    }
    if (/isKnown\(/.test(js) && !/function isKnown/.test(js)) {
      fail('app.js 调用了 isKnown 但没有定义');
    }
    // applyDiscHead 按下标改名会覆盖掉「今日推荐」标题并清空日期 span，必须排除
    if (!/dr-actions'\)\)/.test(js) && !/querySelector\('\.dr-actions'\)/.test(js)) {
      fail('app.js applyDiscHead 未排除「今日推荐」栏（会把标题覆盖成排行榜、日期清空）');
    }
    // 音量归一化
    if (!/function analyzeLoudness/.test(js)) fail('app.js 缺少响度归一化 analyzeLoudness');
    if (!/loudGainNode/.test(js)) fail('app.js 音频图缺少响度增益节点');
    if (/request\(BASE \+ '\/api\/playlist\/detail\?id='/.test(ncCore) && !/v6\/playlist\/detail/.test(ncCore)) fail('netease-core 仍依赖老歌单接口');
    if (!/clearSearchBox/.test(js)) fail('app.js 缺少搜索清空逻辑 clearSearchBox');
    if (!/radioSourceKeys/.test(js)) fail('app.js 缺少多选音源 radioSourceKeys');
    if (!/id="radioSourceGroup"/.test(html)) fail('index.html 缺少多选音源复选框组');
    if (/id="settingRadioSource"/.test(html)) fail('index.html 仍残留单选音源下拉 #settingRadioSource');
    if (/B 站 \/ 网易云 \/ QQ 音乐 三音源/.test(html)) fail('index.html 发现页描述文字未移除');
    if (/id="sourceSeg"/.test(html)) fail('index.html 仍残留音源切换按钮 #sourceSeg（聚合后应移除）');
    const updater = read('engine/update-core.js');
    if (!/ghfast\.top/.test(updater) || !/['"]Range['"]/.test(updater) || !/Promise\.all/.test(updater))
      fail('update-core.js 缺少多线程加速下载逻辑（加速源/Range/Promise.all）');
    if (html.indexOf('id="sideVersion"') < 0) fail('index.html 缺少侧栏版本号 #sideVersion');
    if (!/\$\('#sideVersion'\)/.test(js)) fail('app.js 未把真实版本写入侧栏 #sideVersion');
    const codeBehind = read('src/MainWindow.xaml.cs');
    if (codeBehind.indexOf('"openLocal"') < 0) fail('MainWindow.xaml.cs 缺少 openLocal 处理');
    if (html.indexOf('id="btnTheme"') >= 0 && /__mediaKey/.test(js) && /DEFAULT_UPDATE_REPO/.test(js) && /COVER_PH|img-fallback/.test(js) && /renderUpdateState/.test(js))
      ok('关键 DOM 与函数齐全（主题/媒体键/更新源/封面降级/自动更新）');
  }

  // ==================== 2. 启动临时引擎 ====================
  head('4/5 启动临时验证引擎（端口 ' + PORT + '）');
  try { fs.mkdirSync(DATA, { recursive: true }); } catch (e) {}
  const engine = spawn(process.execPath, [path.join(ROOT, 'engine', 'server.js')], {
    cwd: path.join(ROOT, 'engine'),
    env: { ...process.env, CZ_PORT: String(PORT), CZ_DATA: DATA.replace(/\\/g, '/') },
    stdio: 'ignore', detached: false
  });
  async function waitReady() {
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 250));
      try { const r = await http(BASE + '/api/version', {}, 1000); if (r.status === 200) return true; } catch (e) {}
    }
    return false;
  }
  const engineUp = await waitReady();
  if (!engineUp) fail('临时引擎未能启动');
  else ok('引擎就绪');

  // ==================== 3. 运行时检查 ====================
  if (engineUp) {
    head('5/5 运行时接口检查');
    try {
      const r = await http(BASE + '/api/version');
      if (r.status === 200 && r.body && r.body.version) ok('/api/version → ' + r.body.version);
      else fail('/api/version 返回异常：' + JSON.stringify(r.body).slice(0, 80));
    } catch (e) { fail('/api/version 请求失败：' + e.message); }

    try {
      const r = await http(BASE + '/img?url=' + encodeURIComponent('http://evil.com/x.jpg'));
      if (r.status === 200 && /svg|image/.test(r.ct)) ok('/img 非法URL → 占位图降级（' + r.status + ' ' + r.ct + '）');
      else fail('/img 非法URL 未降级（' + r.status + ' ' + r.ct + '）');
    } catch (e) { fail('/img 代理检查失败：' + e.message); }

    try {
      await http(BASE + '/api/log', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: 'info', source: 'selftest', message: '自检探针' }) });
      const r = await http(BASE + '/api/log');
      if (r.body && typeof r.body.text === 'string' && r.body.text.indexOf('自检探针') >= 0) ok('/api/log 上报+读取闭环');
      else fail('/api/log 落盘异常');
    } catch (e) { fail('/api/log 检查失败：' + e.message); }

    try {
      const r = await http(BASE + '/api/nc/search?keyword=' + encodeURIComponent('陈奕迅') + '&page=1', {}, 12000);
      const list = (r.body && r.body.list) || [];
      const withPic = list.filter(s => s.pic).length;
      if (list.length && withPic === list.length) ok('网易云搜索封面 ' + withPic + '/' + list.length);
      else if (!list.length) warn('网易云搜索无结果（网络/频控？）');
      else warn('网易云搜索部分封面为空 ' + withPic + '/' + list.length);
    } catch (e) { warn('网易云搜索超时/异常：' + e.message); }

    try {
      const r = await http(BASE + '/api/nc/lyric?id=2668397359', {}, 12000);
      const lines = (r.body && r.body.lines) || [];
      if (lines.length) ok('网易云歌词 ' + lines.length + ' 行');
      else warn('该歌曲无歌词或网络异常');
    } catch (e) { warn('歌词接口超时/异常：' + e.message); }

    try {
      const r = await http(BASE + '/api/update/check?repo=' + encodeURIComponent('huazhuangwuhui/orange-music'), {}, 12000);
      if (r.body && typeof r.body.ok === 'boolean') ok('更新检查接口正常（' + (r.body.message || ('tag ' + (r.body.tag || ''))) + '）');
      else warn('更新检查返回异常：' + JSON.stringify(r.body).slice(0, 80));
    } catch (e) { warn('更新检查超时/异常：' + e.message); }
  }

  try { process.kill(engine.pid); } catch (e) {}
  console.log('\n' + '─'.repeat(50));
  if (hardFail === 0) {
    console.log('\x1b[32m自检通过\x1b[0m：确定性检查全部 OK' + (softFail ? '，' + softFail + ' 项网络检查仅警告' : ''));
    process.exit(0);
  } else {
    console.log('\x1b[31m自检未通过\x1b[0m：' + hardFail + ' 项硬检查失败，已中止打包');
    process.exit(1);
  }
}

main().catch(e => { console.error('自检脚本异常：', e); process.exit(1); });
