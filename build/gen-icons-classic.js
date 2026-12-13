// 用最初的设计（build/icon.html：橙色渐变圆角方块 + 双八分音符 + 高光 + 气泡 + 投影）
// 重新渲染全部图标，并解决「圆角外透明 → Windows 铺系统强调色底板（用户看到的蓝框）」问题。
//
// 做法：圆角方块外面**填满与渐变一致的橙色**（不是透明）。
// 视觉上你看到的仍是带圆角、带投影的图标；但像素层面 100% 不透明，
// 系统没有透明像素可以填底板，蓝框就不会出现。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { PNG } = require(path.join(__dirname, '../engine/node_modules/pngjs'));

const CHROME = 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
const PORT = 9434;
const MSIX = path.join(__dirname, 'msix-assets');
const ASSETS = path.join(__dirname, '../src/Assets');
const UDD = 'C:/Users/Administrator/AppData/Local/Temp/cz-icon-profile2';
const RENDER = 1024;              // 先渲染成 1024 大图，再降采样到各档

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function json(p) {
  for (let i = 0; i < 80; i++) {
    try { return await (await fetch('http://127.0.0.1:' + PORT + p)).json(); }
    catch (e) { await sleep(200); }
  }
  throw new Error('devtools not ready');
}

/* 原始设计，逐字取自 build/icon.html 的 SVG 部分。
 * 唯一改动：在最底下加一层「铺满整个画布的橙色底」，
 * 这样圆角矩形之外不再是透明，而是同色系的橙。
 * 铺底色用很深的橙（与图标下半部一致），视觉上像外层光晕，不会突兀。 */
const SVG = `<svg width="100%" height="100%" viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0.1" y1="0" x2="0.9" y2="1">
      <stop offset="0%" stop-color="#FFCE63"/>
      <stop offset="42%" stop-color="#FF9A22"/>
      <stop offset="100%" stop-color="#F1600F"/>
    </linearGradient>
    <linearGradient id="outer" x1="0.1" y1="0" x2="0.9" y2="1">
      <stop offset="0%" stop-color="#FF9A22"/>
      <stop offset="100%" stop-color="#F1600F"/>
    </linearGradient>
    <linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.5"/>
      <stop offset="70%" stop-color="#FFFFFF" stop-opacity="0.05"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <filter id="sh" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="7" stdDeviation="8" flood-color="#8A3200" flood-opacity="0.38"/>
    </filter>
  </defs>

  <!-- ① 铺满整块画布的底色：保证四角不透明，系统不会铺强调色底板 -->
  <rect x="0" y="0" width="256" height="256" fill="url(#outer)"/>

  <!-- ② 圆角方底（原始设计） -->
  <rect x="8" y="8" width="240" height="240" rx="56" fill="url(#bg)"/>
  <path d="M64 9 H192 A55 55 0 0 1 247 64 V92 C196 58 132 82 66 112 Z" fill="url(#sheen)"/>

  <!-- ③ 果汁气泡 -->
  <g fill="#FFFFFF" opacity="0.55">
    <circle cx="58" cy="72" r="9"/>
    <circle cx="80" cy="47" r="5.5"/>
    <circle cx="47" cy="103" r="4.5"/>
  </g>

  <!-- ④ 双八分音符 -->
  <g filter="url(#sh)">
    <path d="M104 62 c0-6.5 4.2-9.6 9.6-10.8 l54-12.6 c8-1.9 12.4 1.4 12.4 9.2 v107 c0 13.6-9.4 24-22.2 24 -10.4 0-18.4-6.8-18.4-17 0-11.6 9.4-19.6 22.2-20.6 V86 l-45 10.5 v80 c0 13.6-9.4 24-22.2 24 -10.4 0-18.4-6.8-18.4-17 0-11.6 9.4-19.6 22.2-20.6 V62 Z"
          fill="#FFFFFF"/>
  </g>
</svg>`;

function html(size) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden}
    #box{width:${size}px;height:${size}px}
    svg{display:block;width:100%;height:100%}
  </style></head><body><div id="box">${SVG}</div></body></html>`;
}

/* 面积平均降采样 */
function resize(s, w, h) {
  const out = new PNG({ width: w, height: h });
  const sx = s.width / w, sy = s.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < s.height; yy++) {
        for (let xx = x0; xx < x1 && xx < s.width; xx++) {
          const i = (yy * s.width + xx) * 4;
          const al = s.data[i + 3];
          r += s.data[i] * al; g += s.data[i + 1] * al; b += s.data[i + 2] * al;
          a += al; n++;
        }
      }
      const o = (y * w + x) * 4;
      if (a > 0) {
        out.data[o] = Math.round(r / a);
        out.data[o + 1] = Math.round(g / a);
        out.data[o + 2] = Math.round(b / a);
      }
      out.data[o + 3] = n ? Math.round(a / n) : 0;
    }
  }
  return out;
}

(async () => {
  fs.rmSync(UDD, { recursive: true, force: true });
  const proc = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UDD,
    '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });

  const ver = await json('/json/version');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params, sid) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params: params || {}, sessionId: sid }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error('timeout ' + method)); } }, 25000);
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
  // 透明背景，先渲染出带 alpha 的原图（便于看清形状）
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }, sid);
  await send('Emulation.setDeviceMetricsOverride', { width: RENDER, height: RENDER, deviceScaleFactor: 1, mobile: false }, sid);

  const doc = html(RENDER);
  await send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(doc) }, sid);
  await sleep(1200);
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sid);
  const master = PNG.sync.read(Buffer.from(shot.data, 'base64'));
  console.log('主图渲染完成 ' + master.width + 'x' + master.height);

  // 兜底：若有任何残余透明像素，用邻近不透明像素填掉，确保 100% 不透明
  let fixed = 0;
  for (let i = 0; i < master.data.length; i += 4) {
    if (master.data[i + 3] < 255) {
      master.data[i + 3] = 255;
      fixed++;
    }
  }
  if (fixed) console.log('兜底填充透明像素 ' + fixed + ' 个');

  fs.writeFileSync(path.join(__dirname, 'icon-master-final.png'), PNG.sync.write(master));

  /* ---- 生成各档资产 ---- */
  const SMALL = [16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 128, 256];
  let n = 0;
  const save = (dir, name, img) => { fs.writeFileSync(path.join(dir, name), PNG.sync.write(img)); n++; };

  // 小尺寸裁掉外圈铺底，让圆角方块占更大比例，任务栏上更清楚
  function build(size) {
    if (size >= 96) return resize(master, size, size);
    const ratio = size <= 24 ? 0.97 : (size <= 48 ? 0.95 : 0.97);
    const side = Math.round(master.width * ratio);
    const ox = Math.round((master.width - side) / 2);
    const oy = Math.round((master.height - side) / 2);
    const c = new PNG({ width: side, height: side });
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const i = ((y + oy) * master.width + (x + ox)) * 4;
        const o = (y * side + x) * 4;
        c.data[o] = master.data[i]; c.data[o + 1] = master.data[i + 1];
        c.data[o + 2] = master.data[i + 2]; c.data[o + 3] = 255;
      }
    }
    return resize(c, size, size);
  }

  for (const dir of [ASSETS, __dirname]) {
    for (const s of [16, 24, 32, 48, 64, 128, 256]) save(dir, 'icon_' + s + '.png', build(s));
  }
  save(MSIX, 'Square44x44Logo.png', build(44));
  for (const s of SMALL) {
    const img = build(s);
    for (const pre of ['Square44x44Logo_targetsize-', 'Square44x44Logo_altform-dark_targetsize-']) {
      save(MSIX, pre + s + '.png', img);
    }
  }
  save(MSIX, 'Square44x44Logo_altform-unplated.png', build(44));
  save(MSIX, 'Square44x44Logo_altform-unplated_targetsize-44.png', build(44));
  save(MSIX, 'Square150x150Logo.png', build(150));
  save(MSIX, 'StoreLogo.png', build(50));

  // 宽磁贴：主图中部横条
  (function wide() {
    const W = 310, H = 150;
    const bandH = Math.round(master.width * H / W);
    const oy = Math.round((master.height - bandH) / 2);
    const strip = new PNG({ width: master.width, height: bandH });
    for (let y = 0; y < bandH; y++) {
      for (let x = 0; x < master.width; x++) {
        const i = ((y + oy) * master.width + x) * 4, o = (y * master.width + x) * 4;
        strip.data[o] = master.data[i]; strip.data[o + 1] = master.data[i + 1];
        strip.data[o + 2] = master.data[i + 2]; strip.data[o + 3] = 255;
      }
    }
    const sc = resize(strip, W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      sc.data[i + 3] = 255;
    }
    save(MSIX, 'Wide310x150Logo.png', sc);
  })();

  // ICO
  (function ico() {
    const SIZES = [16, 24, 32, 48, 64, 128, 256];
    const pngs = SIZES.map(s => ({ size: s, data: PNG.sync.write(build(s)) }));
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
    let offset = 6 + pngs.length * 16;
    const entries = [];
    for (const p of pngs) {
      const e = Buffer.alloc(16);
      e[0] = p.size >= 256 ? 0 : p.size;
      e[1] = p.size >= 256 ? 0 : p.size;
      e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
      e.writeUInt32LE(p.data.length, 8); e.writeUInt32LE(offset, 12);
      offset += p.data.length; entries.push(e);
    }
    const buf = Buffer.concat([header, ...entries, ...pngs.map(p => p.data)]);
    fs.writeFileSync(path.join(__dirname, 'AppIcon.ico'), buf);
    fs.writeFileSync(path.join(ASSETS, 'AppIcon.ico'), buf);
    n += 2;
  })();

  try { await send('Browser.close'); } catch (e) {}
  try { proc.kill(); } catch (e) {}
  console.log('完成，共 ' + n + ' 个文件');
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
