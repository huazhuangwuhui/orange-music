// 矢量重绘原版图标（橙底圆角方块 + 白色音符 + 左上高光 + 小气泡）到任意尺寸。
// 原版是用户截图里的 46px 小图，这里按采样得到的配色/渐变/比例精确复刻，
// 输出 2048 主图 + 全部图标资产。全部不透明（四角也是实色圆角外扩），
// 这样 Windows 不会在透明角里铺系统强调色底板（用户吐槽的"蓝边"）。
const fs = require('fs');
const path = require('path');

const OUT_SIZES = [16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 128, 256];

/* ---------- 几何定义（以 0..1 归一化坐标，最后乘尺寸） ---------- */
// 圆角半径：原版 46px 图里圆角约 10px → 0.22
const RADIUS = 0.22;

// 渐变：上 rgb(252,193,84) → 下 rgb(255,150,30)，略带回中心亮一点的径向感
const C_TOP = [253, 196, 88];
const C_BOT = [255, 148, 28];

// 音符：双八分音符。结构参照标准乐谱：
//   两个椭圆符头 → 各自右缘向上伸出符干 → 符干顶端用横梁连起来。
// 关键：俩符头必须留缝（中心距 > 2*headRx），否则会粘成一块。
// 音符几何：全部按原版 46px 截图的实测比例反推（实测见下方注释）。
//   实测：音符包围盒宽 30%、高 61%；左边距 37%、右 33%、上 15%、下 24%
//   → 细长、居中略偏上，不是胖胖的宽音符。
const NOTE = (function () {
  const TOP = 0.15;                 // 音符顶端 y
  const BOT = 0.15 + 0.61;          // 音符底端 y = 0.76
  const LEFT = 0.365, RIGHT = 0.635; // 左右边界（居中）
  const W = RIGHT - LEFT;           // 音符总宽 0.27

  const headRy = 0.072;             // 符头椭圆半高 → 符头高度 0.144
  const headRx = 0.066;             // 符头椭圆半宽
  const headCY = BOT - headRy;      // 符头底部贴住音符底端
  const gap = 0.014;                // 两符头之间的缝隙
  const dist = headRx * 2 + gap;
  const midX = (LEFT + RIGHT) / 2 + 0.005;
  const leftHeadX = midX - dist / 2;
  const rightHeadX = midX + dist / 2;
  const stemW = 0.052;              // 符干宽度（细）
  return {
    tilt: 0,
    headRx, headRy, stemW, gap,
    leftHeadX, rightHeadX,
    leftStemX: leftHeadX + headRx * 0.68,
    rightStemX: rightHeadX + headRx * 0.68,
    stemTop: TOP,
    beamH: 0.055,
    headCY,
  };
})();

const NOTE_TILT = -0.022;   // 音符轻微逆时针倾斜

function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }
function lerp(a, b, t) { return a + (b - a) * t; }

/* 圆角矩形有向距离（<0 在内部） */
function sdRoundRect(px, py, w, h, r) {
  const qx = Math.abs(px - w / 2) - (w / 2 - r);
  const qy = Math.abs(py - h / 2) - (h / 2 - r);
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/* 椭圆有向距离近似（<0 内部） */
function sdEllipse(px, py, rx, ry) {
  const k = Math.hypot(px / rx, py / ry);
  return (k - 1) * Math.min(rx, ry);
}

/* 绕点旋转 */
function rot(x, y, cx, cy, ang) {
  const c = Math.cos(ang), s = Math.sin(ang);
  const dx = x - cx, dy = y - cy;
  return [cx + dx * c - dy * s, cy + dx * s + dy * c];
}

/* 音符覆盖判定：在「音符局部坐标系」里用解析几何判断点是否落在音符内。
 * 局部坐标系直接就是图标的归一化坐标（0..1），几何量全部按图标尺寸给，
 * 不做坐标变换 —— 之前那版先映射再换算，比例容易走样。
 *
 * 音符参数（相对整个图标，依据原版 46px 截图实测反推）：
 *   左右 0.370 .. 0.670，上下 0.150 .. 0.760
 */
function noteCoverage(u, v, size) {
  // 轻微倾斜：绕音符中心转一下，看起来更自然
  const cxN = 0.520, cyN = 0.455;
  const [x, y] = rot(u, v, cxN, cyN, NOTE_TILT);

  const TOP = 0.150, BOT = 0.760;
  const L = 0.370, R = 0.670;
  const headRy = 0.078;                 // 符头半高（音符总高 0.61 的 ~25%）
  const headRx = 0.080;                 // 符头半宽
  const headCY = BOT - headRy;          // 符头底边贴住 BOT
  const stemW = 0.040;                  // 符干宽度
  const beamH = 0.062;                  // 横梁厚度
  const gap = 0.014;                    // 两符头缝隙

  const dist = headRx * 2 + gap;
  const midX = (L + R) / 2;
  const lhx = midX - dist / 2, rhx = midX + dist / 2;
  const lsx = lhx + headRx * 0.72;      // 符干贴在符头右侧
  const rsx = rhx + headRx * 0.72;

  let inside = false;

  // ① 两个符头：椭圆内部
  for (const hx of [lhx, rhx]) {
    const ddx = (x - hx) / headRx, ddy = (y - headCY) / headRy;
    if (ddx * ddx + ddy * ddy <= 1) { inside = true; break; }
  }

  // ② 两根符干：竖直细矩形
  if (!inside) {
    for (const sx of [lsx, rsx]) {
      if (x >= sx - stemW / 2 && x <= sx + stemW / 2 && y >= TOP && y <= headCY) { inside = true; break; }
    }
  }

  // ③ 顶部横梁：连接两根符干上端
  if (!inside) {
    if (x >= lsx - stemW / 2 && x <= rsx + stemW / 2 && y >= TOP && y <= TOP + beamH) inside = true;
  }

  return inside ? 1 : 0;
}

/* 生成一张 size x size 的 RGBA 图标 */
function render(size) {
  const N = size;
  const data = Buffer.alloc(N * N * 4);
  const S = N;

  // 高光：左上角一团柔和白光
  const hlX = 0.285, hlY = 0.235, hlR = 0.30, hlA = 0.55;

  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = (x + 0.5) / N, v = (y + 0.5) / N;

      // ---- 圆角矩形覆盖（抗锯齿）----
      const dRect = sdRoundRect(x + 0.5, y + 0.5, S, S, RADIUS * S);
      const cov = clamp01(-dRect / 1.2 + 0.5);
      if (cov <= 0) {                       // 圆角外：用边缘色延伸填满，保证整张不透明
        // 取最近角的底色（下方深、上方浅），避免出现透明角
        const t = clamp01(v);
        const c0 = [
          Math.round(lerp(C_TOP[0], C_BOT[0], t)),
          Math.round(lerp(C_TOP[1], C_BOT[1], t)),
          Math.round(lerp(C_TOP[2], C_BOT[2], t)),
        ];
        const o = (y * N + x) * 4;
        data[o] = c0[0]; data[o + 1] = c0[1]; data[o + 2] = c0[2]; data[o + 3] = 255;
        continue;
      }

      // ---- 底色：上浅下深 ----
      const t = clamp01(v);
      let r = lerp(C_TOP[0], C_BOT[0], Math.pow(t, 0.92));
      let g = lerp(C_TOP[1], C_BOT[1], Math.pow(t, 0.92));
      let b = lerp(C_TOP[2], C_BOT[2], Math.pow(t, 0.92));

      // 中心略微提亮，制造"饱满果肉"的感觉
      const dc = Math.hypot(u - 0.5, v - 0.55);
      const glow = Math.max(0, 1 - dc / 0.62) * 0.16;
      r += (255 - r) * glow * 0.5;
      g += (255 - g) * glow * 0.35;

      // 左下角稍微加一点深橙，增强立体
      const dbl = Math.hypot(u - 0.15, v - 0.92);
      const shade = Math.max(0, 1 - dbl / 0.55) * 0.18;
      r -= r * shade * 0.10;
      g -= g * shade * 0.22;
      b -= b * shade * 0.15;

      // ---- 左上高光 ----
      const dh = Math.hypot((u - hlX) * 1.06, (v - hlY) * 1.12);
      if (dh < hlR) {
        const k = Math.pow(1 - dh / hlR, 2.1) * hlA;
        r += (255 - r) * k;
        g += (255 - g) * k;
        b += (255 - b) * k;
      }

      // ---- 小气泡（左上区域的几个亮点）----
      const bubbles = [
        { x: 0.235, y: 0.175, r: 0.030, a: 0.85 },
        { x: 0.150, y: 0.290, r: 0.020, a: 0.70 },
        { x: 0.300, y: 0.105, r: 0.016, a: 0.60 },
      ];
      for (const bb of bubbles) {
        const db = Math.hypot(u - bb.x, v - bb.y);
        if (db < bb.r) {
          const k = Math.pow(1 - db / bb.r, 0.7) * bb.a;
          r += (255 - r) * k;
          g += (255 - g) * k;
          b += (255 - b) * k;
        }
      }

      // ---- 白色音符 ----
      const nc = noteCoverage(u, v, S);
      if (nc > 0) {
        // 音符自身也有轻微明暗：底部略暗，像有厚度
        const nv = clamp01((v - 0.18) / 0.62);
        const wr = 255 - nv * 10;
        const wg = 255 - nv * 12;
        const wb = 255 - nv * 14;
        r = r * (1 - nc) + wr * nc;
        g = g * (1 - nc) + wg * nc;
        b = b * (1 - nc) + wb * nc;
      }

      // ---- 左上边缘内高光（让圆角更有质感）----
      if (dRect > -S * 0.02 && dRect < 0) {
        const k = (1 - Math.abs(dRect) / (S * 0.02)) * 0.12;
        r += (255 - r) * k; g += (255 - g) * k;
      }

      const o = (y * N + x) * 4;
      data[o] = Math.max(0, Math.min(255, Math.round(r)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
      data[o + 3] = 255;                    // 全不透明
    }
  }

  return { width: N, height: N, data };
}

/* ---------- PNG 编码（手写，避免依赖） ---------- */
const zlib = require('zlib');
function crc32(buf) {
  let c, crc = 0xFFFFFFFF;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xFF;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crc = c ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(img) {
  const { width: W, height: H, data } = img;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    data.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* 超采样渲染：先按 SS 倍尺寸画，再按面积平均降采样。
 * 直接 1:1 画时，音符倾斜的斜边抗锯齿会不均匀（出现毛刺），超采样能抹平。 */
function renderSS(size, ss) {
  const big = render(size * (ss || 4));
  return downsample(big, size);
}

function downsample(src, size) {
  const N = size, f = src.width / N;
  const data = Buffer.alloc(N * N * 4);
  for (let y = 0; y < N; y++) {
    const y0 = Math.floor(y * f), y1 = Math.max(y0 + 1, Math.floor((y + 1) * f));
    for (let x = 0; x < N; x++) {
      const x0 = Math.floor(x * f), x1 = Math.max(x0 + 1, Math.floor((x + 1) * f));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * src.width + xx) * 4;
          const al = src.data[i + 3];
          r += src.data[i] * al; g += src.data[i + 1] * al; b += src.data[i + 2] * al;
          a += al; n++;
        }
      }
      const o = (y * N + x) * 4;
      if (a > 0) {
        data[o] = Math.round(r / a);
        data[o + 1] = Math.round(g / a);
        data[o + 2] = Math.round(b / a);
      }
      data[o + 3] = n ? Math.round(a / n) : 0;
    }
  }
  return { width: N, height: N, data };
}

module.exports = { render, renderSS, downsample, encodePNG };

/* ---------- 直接运行时：生成主图 ---------- */
if (require.main === module) {
  // 最终主图 1024，用 4 倍超采样，边缘干净
  const img = renderSS(1024, 4);
  const png = encodePNG(img);
  const out = path.join(__dirname, 'icon-master-classic.png');
  fs.writeFileSync(out, png);
  console.log('主图已生成 ' + out + ' (' + png.length + 'B)');
}
