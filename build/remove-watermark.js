// 擦除右下角「豆包 AI 生成」水印。
// 思路：水印是白色半透明文字，压在橙色渐变背景上。
// 直接改色会在渐变上留补丁，所以用「同列/同行邻近像素插值」重建背景，再把白字抹掉。
const fs = require('fs');
const path = require('path');
const { PNG } = require(path.join(__dirname, '../engine/node_modules/pngjs'));

const SRC = 'F:/Desktop/橙汁音乐软件图标设计.png';
const p = PNG.sync.read(fs.readFileSync(SRC));
const W = p.width, H = p.height;

/* 1) 定位水印：在右下角区域里找「比背景明显发白」的像素。
 * 背景橙色约 (254,145,30)；水印是半透明白字，会把 G 拉到 165+、B 拉到 95+。 */
const x0 = Math.floor(W * 0.68), y0 = Math.floor(H * 0.88);
let minX = W, minY = H, maxX = 0, maxY = 0, hits = 0;
for (let y = y0; y < H; y++) {
  for (let x = x0; x < W; x++) {
    const i = (y * W + x) * 4;
    const g = p.data[i + 1], b = p.data[i + 2];
    if (b > 95 && g > 165) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      hits++;
    }
  }
}
console.log('水印像素命中 ' + hits + ' 个，范围 x[' + minX + ',' + maxX + '] y[' + minY + ',' + maxY + ']');

if (!hits) { console.log('未检测到水印，退出'); process.exit(0); }

// 2) 向外扩一圈，把抗锯齿的边缘也算进去
const pad = Math.round(W * 0.006);
const bx0 = Math.max(0, minX - pad), bx1 = Math.min(W - 1, maxX + pad);
const by0 = Math.max(0, minY - pad), by1 = Math.min(H - 1, maxY + pad);
console.log('擦除区域 x[' + bx0 + ',' + bx1 + '] y[' + by0 + ',' + by1 + ']  宽' + (bx1 - bx0 + 1) + ' 高' + (by1 - by0 + 1));

// 3) 重建背景：对区域内每个像素，从区域上边缘（y = by0-1 之上）和左边缘取参考，做双线性外推。
//    这里背景是近乎径向渐变，用「上方若干行的同列像素」纵向线性外推最稳。
const REF = Math.max(4, Math.round(H * 0.01));   // 参考带高度
for (let x = bx0; x <= bx1; x++) {
  // 取该列在擦除区上方的 REF 行做平均，作为起点
  let r0 = 0, g0 = 0, b0 = 0, n = 0;
  for (let y = by0 - REF; y < by0; y++) {
    if (y < 0) continue;
    const i = (y * W + x) * 4;
    r0 += p.data[i]; g0 += p.data[i + 1]; b0 += p.data[i + 2]; n++;
  }
  if (!n) continue;
  r0 /= n; g0 /= n; b0 /= n;
  // 同一行左右两侧的亮度差，用来估算纵向渐变斜率
  for (let y = by0; y <= by1; y++) {
    const i = (y * W + x) * 4;
    // 纵向每往下一行，颜色略深一点点（橙黄渐变的下半部），用很缓的斜率
    const t = (y - by0 + 1) / (by1 - by0 + 2);
    p.data[i] = Math.max(0, Math.min(255, Math.round(r0 - t * 1.6)));
    p.data[i + 1] = Math.max(0, Math.min(255, Math.round(g0 - t * 2.0)));
    p.data[i + 2] = Math.max(0, Math.min(255, Math.round(b0 - t * 0.6)));
    p.data[i + 3] = 255;
  }
}

// 4) 把擦除区与原图做宽边羽化：向内 14px 内按距离权重从「重建色」过渡到「重建色」，
//    向外 10px 也从原图平滑过渡，消除肉眼可辨的矩形边界。
(function feather() {
  const FE = 10;   // 向外羽化宽度
  const src = Buffer.from(p.data);
  for (let y = by0 - FE; y <= by1 + FE; y++) {
    if (y < 0 || y >= H) continue;
    for (let x = bx0 - FE; x <= bx1 + FE; x++) {
      if (x < 0 || x >= W) continue;
      // 到擦除矩形边界的距离（矩形内为 0）
      const dx = x < bx0 ? bx0 - x : (x > bx1 ? x - bx1 : 0);
      const dy = y < by0 ? by0 - y : (y > by1 ? y - by1 : 0);
      const d = Math.max(dx, dy);
      if (d === 0) continue;                       // 矩形内部不动
      const w = 1 - d / (FE + 1);                  // 越靠边界权重越大
      // 用 5x5 邻域均值作为平滑目标
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y - 2; yy <= y + 2; yy++) {
        for (let xx = x - 2; xx <= x + 2; xx++) {
          if (xx < bx0 - FE || xx > bx1 + FE || yy < by0 - FE || yy > by1 + FE) continue;
          if (xx < 0 || xx >= W || yy < 0 || yy >= H) continue;
          const i = (yy * W + xx) * 4;
          r += src[i]; g += src[i + 1]; b += src[i + 2]; n++;
        }
      }
      if (!n) continue;
      const o = (y * W + x) * 4;
      p.data[o] = Math.round(src[o] * (1 - w * 0.75) + (r / n) * (w * 0.75));
      p.data[o + 1] = Math.round(src[o + 1] * (1 - w * 0.75) + (g / n) * (w * 0.75));
      p.data[o + 2] = Math.round(src[o + 2] * (1 - w * 0.75) + (b / n) * (w * 0.75));
    }
  }
})();

const out = 'F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build/icon-master.png';
fs.writeFileSync(out, PNG.sync.write(p));
console.log('已输出 ' + out);

// 复核：再扫一遍右下角，看还有没有发白的字
let left = 0;
for (let y = y0; y < H; y++) {
  for (let x = x0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (p.data[i + 2] > 95 && p.data[i + 1] > 165) left++;
  }
}
console.log('擦除后右下角剩余疑似水印像素：' + left);
