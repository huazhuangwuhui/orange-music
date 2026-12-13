// 从 1024x1024 的标准主图（Material Symbols 白音符 + 橙色渐变底）生成全部 Windows 图标资产。
// 主图特点：满幅不透明、无圆角、无透明角 —— 这样 Windows 不会在图标外侧铺系统强调色底板。
const fs = require('fs');
const path = require('path');
const { PNG } = require(path.join(__dirname, '../engine/node_modules/pngjs'));

const ROOT = path.join(__dirname, '..');
const SRC = path.join(__dirname, 'candidates', 'A_music_note.png');
const MSIX = path.join(__dirname, 'msix-assets');
const ASSETS = path.join(ROOT, 'src/Assets');

const src = PNG.sync.read(fs.readFileSync(SRC));
console.log('主图 ' + src.width + 'x' + src.height);

/* 面积平均重采样（按 alpha 加权，避免边缘发暗） */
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

/* 从主图裁中心正方形再缩放。ratio<1 时放大主体，小尺寸靠这个保住辨识度 */
function cropResize(ratio, size) {
  const side = Math.round(src.width * ratio);
  const ox = Math.round((src.width - side) / 2);
  const oy = Math.round((src.height - side) / 2);
  const c = new PNG({ width: side, height: side });
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = ((y + oy) * src.width + (x + ox)) * 4;
      const o = (y * side + x) * 4;
      c.data[o] = src.data[i]; c.data[o + 1] = src.data[i + 1];
      c.data[o + 2] = src.data[i + 2]; c.data[o + 3] = src.data[i + 3];
    }
  }
  return resize(c, size, size);
}

const SMALL = [16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 128, 256];
let count = 0;
function save(dir, name, img) {
  fs.writeFileSync(path.join(dir, name), PNG.sync.write(img));
  count++;
}

/* 分档：
 * · 16~32：裁中心 82%，音符放大后在任务栏仍能辨认
 * · 40~96：裁 90%
 * · 128+ ：用整幅
 * 全部不加圆角、不留透明边 */
function build(size) {
  const r = size <= 32 ? 0.82 : (size <= 96 ? 0.90 : 1);
  return cropResize(r, size);
}

// 1) src/Assets + build/icon_*.png
for (const dir of [ASSETS, __dirname]) {
  for (const s of [16, 24, 32, 48, 64, 128, 256]) save(dir, 'icon_' + s + '.png', build(s));
}

// 2) MSIX 各档
save(MSIX, 'Square44x44Logo.png', build(44));
for (const s of SMALL) {
  const img = build(s);
  for (const pre of ['Square44x44Logo_targetsize-', 'Square44x44Logo_altform-dark_targetsize-']) {
    save(MSIX, pre + s + '.png', img);
  }
}
save(MSIX, 'Square44x44Logo_altform-unplated.png', build(44));
save(MSIX, 'Square44x44Logo_altform-unplated_targetsize-44.png', build(44));

// 3) 磁贴：150 方形 + 310x150 横幅（横幅取主图中部横条）
save(MSIX, 'Square150x150Logo.png', build(150));
save(MSIX, 'StoreLogo.png', build(50));

(function wide() {
  const W = 310, H = 150;
  const out = new PNG({ width: W, height: H });
  const bandH = Math.round(src.width * H / W);
  const oy = Math.round((src.height - bandH) / 2);
  const strip = new PNG({ width: src.width, height: bandH });
  for (let y = 0; y < bandH; y++) {
    for (let x = 0; x < src.width; x++) {
      const i = ((y + oy) * src.width + x) * 4, o = (y * src.width + x) * 4;
      strip.data[o] = src.data[i]; strip.data[o + 1] = src.data[i + 1];
      strip.data[o + 2] = src.data[i + 2]; strip.data[o + 3] = src.data[i + 3];
    }
  }
  const sc = resize(strip, W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    out.data[i] = sc.data[i]; out.data[i + 1] = sc.data[i + 1];
    out.data[i + 2] = sc.data[i + 2]; out.data[i + 3] = 255;
  }
  save(MSIX, 'Wide310x150Logo.png', out);
})();

// 4) AppIcon.ico（内嵌 PNG，Vista+ 支持）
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
  count += 2;
})();

console.log('完成，共 ' + count + ' 个文件');
