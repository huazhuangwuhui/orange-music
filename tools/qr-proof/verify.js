/* 二维码校验：用 npm 的 qrcode 包生成参考矩阵，与 C# 实现逐位比对 */
'use strict';
const path = require('path');
const QRCode = require(path.join(__dirname, '..', '..', 'engine', 'node_modules', 'qrcode'));

const text = process.argv[2] || 'https://music.163.com/login?codekey=6a1f0c2d9e8b7a5f4c3d2e1b0a9f8e7d';

for (let mask = 0; mask < 8; mask++) {
  const q = QRCode.create(text, { errorCorrectionLevel: 'M', maskPattern: mask });
  const size = q.modules.size;
  const data = q.modules.data;
  console.log('MASK ' + mask + ' SIZE ' + size);
  for (let y = 0; y < size; y++) {
    let row = '';
    for (let x = 0; x < size; x++) row += data[y * size + x] ? '1' : '0';
    console.log(row);
  }
}
