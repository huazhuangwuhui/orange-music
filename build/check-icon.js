// 校验安装后的任务栏图标确实是「橙底白音符」而不是空白/纯白
const fs = require('fs');
const path = require('path');
const { PNG } = require(path.join(__dirname, '../engine/node_modules/pngjs'));

const files = process.argv.slice(2);
for (const f of files) {
  const p = PNG.sync.read(fs.readFileSync(f));
  let orange = 0, white = 0, transparent = 0, other = 0, total = p.width * p.height;
  for (let i = 0; i < p.data.length; i += 4) {
    const r = p.data[i], g = p.data[i + 1], b = p.data[i + 2], a = p.data[i + 3];
    if (a < 32) { transparent++; continue; }
    if (r > 200 && g > 200 && b > 200) white++;
    else if (r > 180 && g > 60 && g < 190 && b < 90) orange++;
    else other++;
  }
  const pc = n => (n / total * 100).toFixed(1) + '%';
  console.log(path.basename(f).padEnd(44) + p.width + 'x' + p.height
    + '  橙 ' + pc(orange).padStart(6)
    + '  白 ' + pc(white).padStart(6)
    + '  透明 ' + pc(transparent).padStart(6)
    + '  其它 ' + pc(other).padStart(6)
    + (orange > 25 && white > 5 ? '  ✓ 橙底白音符' : '  ✗ 不是预期图标'));
}
