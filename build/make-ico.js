// 用透明版音符 PNG 合成 AppIcon.ico（多尺寸，供桌面快捷方式用）。
// ICO 容器允许直接塞 PNG 数据（Vista+ 支持），所以不需要转 BMP。
const fs = require('fs');
const path = require('path');

const DIR = 'F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build/msix-assets';
const OUT = 'F:/WorkBuddy/2026-12-10-13-37-10/chengzhi-music/build/AppIcon.ico';
const SIZES = [16, 24, 32, 48, 64, 128, 256];

const pngs = SIZES.map(s => {
  const f = path.join(DIR, 'Square44x44Logo_targetsize-' + s + '.png');
  return { size: s, data: fs.readFileSync(f) };
});

const count = pngs.length;
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);        // reserved
header.writeUInt16LE(1, 2);        // type = icon
header.writeUInt16LE(count, 4);

const entries = [];
let offset = 6 + count * 16;
for (const p of pngs) {
  const e = Buffer.alloc(16);
  e[0] = p.size >= 256 ? 0 : p.size;   // 256 写 0
  e[1] = p.size >= 256 ? 0 : p.size;
  e[2] = 0;                            // color count
  e[3] = 0;                            // reserved
  e.writeUInt16LE(1, 4);               // planes
  e.writeUInt16LE(32, 6);              // bit count
  e.writeUInt32LE(p.data.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += p.data.length;
  entries.push(e);
}

const ico = Buffer.concat([header, ...entries, ...pngs.map(p => p.data)]);
fs.writeFileSync(OUT, ico);
console.log('AppIcon.ico written: ' + ico.length + 'B, ' + count + ' entries (' + SIZES.join('/') + ')');
