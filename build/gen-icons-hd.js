// 从高清主图（build/icon-master.png，2048x2048，已去水印）生成全部图标资源。
// 与旧版 restore-icons.js 的区别：
//  · 主图是「满幅」设计（音符+果汁飞溅填满画面），没有圆角方块底。
//  · 小尺寸（16/20/24）直接缩会让飞溅细节糊掉，所以小尺寸改成「裁中心 + 加圆角遮罩」，保住识别度。
//  · unplated 变体不留内边距（Windows 会自己贴到任务栏），targetsize 档留 4% 边距。
const fs = require('fs');
const path = require('path');
const { PNG } = require(path.join(__dirname, '../engine/node_modules/pngjs'));

const ROOT = path.join(__dirname, '..');
const SRC = path.join(__dirname, 'icon-master.png');
const MSIX = path.join(__dirname, 'msix-assets');
const ASSETS = path.join(ROOT, 'src/Assets');

const src = PNG.sync.read(fs.readFileSync(SRC));
console.log('主图 ' + src.width + 'x' + src.height);

/* 面积平均重采样，按 alpha 加权（透明边缘不会拉出黑边） */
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

/* 从主图裁一块正方形再缩放。ratio<1 表示只取中心区域（放大主体，小尺寸靠这个保识别度） */
function cropResize(ratio, size) {
  const side = Math.round(src.width * ratio);
  const ox = Math.round((src.width - side) / 2);
  const oy = Math.round((src.height - side) / 2);
  const cropped = new PNG({ width: side, height: side });
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = ((y + oy) * src.width + (x + ox)) * 4;
      const o = (y * side + x) * 4;
      cropped.data[o] = src.data[i];
      cropped.data[o + 1] = src.data[i + 1];
      cropped.data[o + 2] = src.data[i + 2];
      cropped.data[o + 3] = src.data[i + 3];
    }
  }
  return resize(cropped, size, size);
}

/* 圆角遮罩：按 iOS/Windows 常见的超椭圆感觉做圆角，半径约 22% 边长。
 * 小尺寸加圆角，任务栏上看起来像一个"应用图标"而不是一块方形照片。 */
function roundCorners(png, radiusRatio) {
  const s = png.width;
  const R = s * radiusRatio;
  const out = new PNG({ width: s, height: s });
  const SVG_EDGE = 1.6;   // 抗锯齿过渡宽度（像素）
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const o = (y * s + x) * 4;
      // 到最近圆弧圆心的距离
      const cx = Math.min(Math.max(x + 0.5, R), s - R);
      const cy = Math.min(Math.max(y + 0.5, R), s - R);
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      let a = 1;
      if (d > R - SVG_EDGE) a = Math.max(0, Math.min(1, (R - d) / SVG_EDGE));
      // 超出圆角方框外的部分（x 或 y 在四角外侧）才受遮罩影响
      const insideBox = x + 0.5 >= 0 && x + 0.5 <= s && y + 0.5 >= 0 && y + 0.5 <= s;
      if (!insideBox) a = 0;
      out.data[o] = png.data[o];
      out.data[o + 1] = png.data[o + 1];
      out.data[o + 2] = png.data[o + 2];
      out.data[o + 3] = Math.round(png.data[o + 3] * a);
    }
  }
  return out;
}

/* 在画布上居中放置图标，外留 padRatio 边距。
 * 边距区域用「主图同位置的模糊背景」填满而不是透明 —— 一旦留透明，Windows 就会
 * 在图标外侧铺系统强调色底板（就是用户吐槽的"大蓝圈"）。 */
function pad(png, size, padRatio) {
  const inner = Math.round(size * (1 - padRatio * 2));
  const scaled = resize(png, inner, inner);
  const out = new PNG({ width: size, height: size });
  const off = Math.round((size - inner) / 2);
  // 先用主图整幅铺满做底，再把缩放好的图标贴到中间
  const bg = cropResize(1, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      out.data[i] = bg.data[i];
      out.data[i + 1] = bg.data[i + 1];
      out.data[i + 2] = bg.data[i + 2];
      out.data[i + 3] = 255;
    }
  }
  for (let y = 0; y < inner; y++) {
    for (let x = 0; x < inner; x++) {
      const i = (y * inner + x) * 4;
      const al = scaled.data[i + 3] / 255;
      if (!al) continue;
      const o = ((y + off) * size + (x + off)) * 4;
      for (let k = 0; k < 3; k++) {
        out.data[o + k] = Math.round(scaled.data[i + k] * al + out.data[o + k] * (1 - al));
      }
    }
  }
  return out;
}

/* 按尺寸分档生成：
 * · 小尺寸(<=48)：裁中心 78%，突出音符与橙子，避免细节糊掉
 * · 中大尺寸(>=64)：直接用整幅
 * 注意：这里**不做圆角裁切**。图标一旦带透明角，Windows 就会在图标外侧铺一块
 * 系统强调色底板（用户看到的"大蓝边"就是这么来的）。整幅铺满才能真正消掉它。
 */
function build(size, opts) {
  const o = opts || {};
  const cropR = size <= 48 ? 0.78 : (size <= 96 ? 0.9 : 1);
  let img = cropResize(cropR, size);
  if (o.round) img = roundCorners(img, 0.18);   // 仅显式要求时才加圆角
  return img;
}

const SMALL = [16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 128, 256];
let count = 0;
function save(dir, name, img) {
  fs.writeFileSync(path.join(dir, name), PNG.sync.write(img));
  count++;
}

// 1) src/Assets + build/icon_*.png（WPF 窗口图标 / 绿色版 exe）
for (const [dir] of [[ASSETS], [__dirname]]) {
  for (const s of [16, 24, 32, 48, 64, 128, 256]) {
    save(dir, 'icon_' + s + '.png', build(s));
  }
}

// 2) MSIX：44 基名（老模板兼容）
save(MSIX, 'Square44x44Logo.png', build(44));

// 3) targetsize 各档（小尺寸不留边距——任务栏 16/20/24 本身就很小，留边会让图案更小）
for (const s of SMALL) {
  const base = build(s);
  const padR = s <= 24 ? 0 : (s <= 48 ? 0.02 : 0.04);
  const withPad = padR ? pad(base, s, padR) : base;
  for (const pre of ['Square44x44Logo_targetsize-', 'Square44x44Logo_altform-dark_targetsize-']) {
    save(MSIX, pre + s + '.png', withPad);
  }
}

// 4) unplated：任务栏真正取用的变体，窗口本身不加边距
save(MSIX, 'Square44x44Logo_altform-unplated.png', build(44));
save(MSIX, 'Square44x44Logo_altform-unplated_targetsize-44.png', build(44));

// 5) 大磁贴
save(MSIX, 'Square150x150Logo.png', pad(build(150), 150, 0.06));
save(MSIX, 'StoreLogo.png', pad(build(50), 50, 0.04));

// 6) Wide310x150：整幅主图裁成横幅比例，右侧留白放文字区
(function wide() {
  const W = 310, H = 150;
  const out = new PNG({ width: W, height: H });
  // 取主图中部横向条带：宽高比 310/150
  const bandH = Math.round(src.width * H / W);            // 按宽度算需要的高度
  const oy = Math.round((src.height - bandH) / 2);
  const strip = new PNG({ width: src.width, height: bandH });
  for (let y = 0; y < bandH; y++) {
    for (let x = 0; x < src.width; x++) {
      const i = ((y + oy) * src.width + x) * 4, o = (y * src.width + x) * 4;
      strip.data[o] = src.data[i]; strip.data[o + 1] = src.data[i + 1];
      strip.data[o + 2] = src.data[i + 2]; strip.data[o + 3] = src.data[i + 3];
    }
  }
  const scaled = resize(strip, W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    out.data[i] = scaled.data[i]; out.data[i + 1] = scaled.data[i + 1];
    out.data[i + 2] = scaled.data[i + 2]; out.data[i + 3] = 255;
  }
  save(MSIX, 'Wide310x150Logo.png', out);
})();

// 7) AppIcon.ico（多尺寸，给桌面快捷方式 / exe 用）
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

console.log('完成，共写出 ' + count + ' 个文件');
