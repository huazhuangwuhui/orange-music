// 分析 PNG 的实际内容：统计非透明像素的包围盒，确认图案居中、比例正常。
const fs = require('fs');
const zlib = require('zlib');

function readPNG(file) {
  const buf = fs.readFileSync(file);
  let pos = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
  const bpp = channels * (bitDepth / 8);
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  // 反 filtered 扫描线
  let p = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[p++];
    const line = raw.slice(p, p + stride); p += stride;
    const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = out.slice(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (ft === 1) v = (v + a) & 255;
      else if (ft === 2) v = (v + b) & 255;
      else if (ft === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (ft === 4) {
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        v = (v + pr) & 255;
      }
      cur[x] = v;
    }
    cur.copy(out, y * stride);
  }
  return { w, h, channels, bpp, stride, px: out };
}

for (const size of [256, 48, 32, 24, 16]) {
  const f = `F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build/msix-assets/Square44x44Logo_targetsize-${size}.png`;
  const img = readPNG(f);
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, opaque = 0, total = 0;
  // 采样：按行扫描 alpha
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const i = y * img.stride + x * img.bpp;
      const a = img.channels === 4 ? img.px[i + 3] : 255;
      total++;
      if (a > 24) {
        opaque++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  const bw = maxX - minX + 1, bh = maxY - minY + 1;
  console.log(`${size}x${size}  ch=${img.channels}  bbox=${minX},${minY}..${maxX},${maxY} (${bw}x${bh})  覆盖率=${(opaque / total * 100).toFixed(1)}%  ` +
    `左右留白=${minX}/${img.w - 1 - maxX}  上下留白=${minY}/${img.h - 1 - maxY}`);
}
