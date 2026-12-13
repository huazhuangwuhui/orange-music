// 把图标合成到深色/浅色底上，模拟真实任务栏，输出一张对照图。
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
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = colorType === 6 ? 4 : 3;
  const bpp = channels;
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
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

function writePNG(file, w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const chunks = [];
  const crcTable = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  const crc = b => { let c = 0xFFFFFFFF; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, cr]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  chunks.push(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)));
  fs.writeFileSync(file, Buffer.concat(chunks));
}

const DIR = 'F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build/msix-assets';
const W = 720, H = 300;
const canvas = Buffer.alloc(W * H * 4);
// 上半：深色任务栏底 (#18120f)，下半：浅色 (#f3f3f3)
for (let y = 0; y < H; y++) {
  const dark = y < 150;
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    canvas[i] = dark ? 24 : 243; canvas[i + 1] = dark ? 20 : 243; canvas[i + 2] = dark ? 18 : 243; canvas[i + 3] = 255;
  }
}
function blit(file, dx, dy, size) {
  const img = readPNG(file);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = Math.min(img.w - 1, Math.floor(x * img.w / size));
      const sy = Math.min(img.h - 1, Math.floor(y * img.h / size));
      const si = sy * img.stride + sx * img.bpp;
      const a = img.channels === 4 ? img.px[si + 3] / 255 : 1;
      if (a <= 0) continue;
      const di = ((dy + y) * W + (dx + x)) * 4;
      for (let c = 0; c < 3; c++) canvas[di + c] = Math.round(img.px[si + c] * a + canvas[di + c] * (1 - a));
    }
  }
}
// 深色行：44 / 40 / 32 / 24 / 16（真实任务栏常见尺寸）
blit(`${DIR}/Square44x44Logo_targetsize-44.png`, 60, 53, 44);
blit(`${DIR}/Square44x44Logo_targetsize-32.png`, 150, 59, 32);
blit(`${DIR}/Square44x44Logo_targetsize-24.png`, 230, 63, 24);
blit(`${DIR}/Square44x44Logo_targetsize-16.png`, 300, 67, 16);
// 大图看细节
blit(`${DIR}/Square44x44Logo_targetsize-128.png`, 400, 10, 128);
blit(`${DIR}/Square44x44Logo_targetsize-96.png`, 560, 26, 96);
// 浅色行：同样尺寸（浅色任务栏下 Windows 不会自动反色，所以这里也照实贴）
blit(`${DIR}/Square44x44Logo_targetsize-44.png`, 60, 203, 44);
blit(`${DIR}/Square44x44Logo_targetsize-32.png`, 150, 209, 32);
blit(`${DIR}/Square44x44Logo_targetsize-24.png`, 230, 213, 24);
blit(`${DIR}/Square44x44Logo_targetsize-16.png`, 300, 217, 16);
blit(`${DIR}/Square44x44Logo_targetsize-96.png`, 400, 176, 96);

writePNG('F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build/icon-preview.png', W, H, canvas);
console.log('preview written');
