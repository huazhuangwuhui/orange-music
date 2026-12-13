// 用原版图标（build/icon_256.png：橙底白色音符）重新生成全部图标资产。
// 覆盖：src/Assets/、msix-assets/、build/AppIcon.ico、build/icon_NN.png
// 只做重采样，不改图形本身 —— 用户要求「就用原来那个图标」。
const fs = require('fs');
const path = require('path');
const { PNG } = require(path.join(__dirname, '../engine/node_modules/pngjs'));

const ROOT = path.join(__dirname, '..');
const SRC = path.join(__dirname, 'icon_256.png');
const MSIX = path.join(__dirname, 'msix-assets');
const ASSETS = path.join(ROOT, 'src/Assets');

const src = PNG.sync.read(fs.readFileSync(SRC));
console.log('source: ' + src.width + 'x' + src.height);

/* 面积平均重采样（比最近邻平滑，缩到 16px 时音符边缘不会锯齿乱跳） */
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
          // 按 alpha 加权，避免透明边缘把颜色拉暗（形成黑边）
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

function write(dir, name, png, forceWhite) {
  const buf = PNG.sync.write(png);
  fs.writeFileSync(path.join(dir, name), buf);
  return buf;
}

/* 任务栏的小尺寸 Logo：Windows 会把 Square44x44Logo 缩放显示，
 * 留一点内边距，避免 16/20/24 档贴着任务栏边界显得过大。 */
function withPadding(png, ratio) {
  const s = png.width;
  const inner = Math.round(s * ratio);
  const off = Math.round((s - inner) / 2);
  const tmp = resize(src, inner, inner);
  const out = new PNG({ width: s, height: s });
  out.data.fill(0);
  for (let y = 0; y < inner; y++) {
    for (let x = 0; x < inner; x++) {
      const i = (y * inner + x) * 4, o = ((y + off) * s + (x + off)) * 4;
      out.data[o] = tmp.data[i];
      out.data[o + 1] = tmp.data[i + 1];
      out.data[o + 2] = tmp.data[i + 2];
      out.data[o + 3] = tmp.data[i + 3];
    }
  }
  return out;
}

const SMALL = [16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 128, 256];
const wrote = [];

// 1) src/Assets 与 build/icon_*.png —— WPF 窗口图标 / 绿色版 exe 图标
for (const [dir, tag] of [[ASSETS, 'Assets'], [__dirname, 'build']]) {
  for (const s of [16, 24, 32, 48, 64, 128, 256]) {
    write(dir, 'icon_' + s + '.png', resize(src, s, s));
    wrote.push(tag + '/icon_' + s + '.png');
  }
}

// 2) MSIX 资产
const targets = {
  'Square44x44Logo.png': 44,
  'Square150x150Logo.png': 150,
  'Wide310x150Logo.png': null,
  'StoreLogo.png': 50,
};
write(MSIX, 'Square44x44Logo.png', resize(src, 44, 44));
wrote.push('Square44x44Logo.png');

// 小尺寸/任务栏档位
for (const s of SMALL) {
  const pad = s <= 32 ? 0.94 : 1;      // 小尺寸略收一点
  const img = pad < 1 ? withPadding(resize(src, s, s), pad) : resize(src, s, s);
  for (const pre of ['Square44x44Logo_targetsize-', 'Square44x44Logo_altform-dark_targetsize-']) {
    write(MSIX, pre + s + '.png', img);
    wrote.push(pre + s + '.png');
  }
}
// unplated：任务栏实际取用的变体，不留白边，撑满
write(MSIX, 'Square44x44Logo_altform-unplated.png', resize(src, 44, 44));
write(MSIX, 'Square44x44Logo_altform-unplated_targetsize-44.png', resize(src, 44, 44));
wrote.push('unplated 44');

write(MSIX, 'Square150x150Logo.png', resize(src, 150, 150));
write(MSIX, 'StoreLogo.png', resize(src, 50, 50));
wrote.push('Square150x150Logo.png', 'StoreLogo.png');

// Wide310x150：宽幅磁贴，图标居中放，背景取原图橙色
(function wide() {
  const W = 310, H = 150, side = 110;
  const out = new PNG({ width: W, height: H });
  const ico = resize(src, side, side);
  const px = Math.round((W - side) / 2), py = Math.round((H - side) / 2);
  // 背景采样原图中心偏上的橙色
  const bi = (40 * src.width + 128) * 4;
  const bg = [src.data[bi], src.data[bi + 1], src.data[bi + 2]];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      out.data[o] = bg[0]; out.data[o + 1] = bg[1]; out.data[o + 2] = bg[2]; out.data[o + 3] = 255;
    }
  }
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = (y * side + x) * 4;
      const al = ico.data[i + 3] / 255;
      if (!al) continue;
      const o = ((y + py) * W + (x + px)) * 4;
      for (let k = 0; k < 3; k++) out.data[o + k] = Math.round(ico.data[i + k] * al + out.data[o + k] * (1 - al));
      out.data[o + 3] = 255;
    }
  }
  write(MSIX, 'Wide310x150Logo.png', out);
  wrote.push('Wide310x150Logo.png');
})();

// 3) AppIcon.ico（塞 PNG 数据，Vista+ 支持）
(function ico() {
  const SIZES = [16, 24, 32, 48, 64, 128, 256];
  const pngs = SIZES.map(s => ({ size: s, data: PNG.sync.write(resize(src, s, s)) }));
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
  wrote.push('AppIcon.ico x2 (' + buf.length + 'B)');
})();

console.log('done, ' + wrote.length + ' files');
