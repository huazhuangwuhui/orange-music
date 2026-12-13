/* 与 C# 版对照：用固定 secret 复算 weapi，输出应逐字节一致 */
'use strict';
const crypto = require('crypto');

const PUB_KEY = '010001';
const MODULUS = '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';

function aes(text, key, iv) {
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}
function rsa(text) {
  const reversed = text.split('').reverse().join('');
  let m = BigInt('0x' + Buffer.from(reversed).toString('hex'));
  let e = BigInt('0x' + PUB_KEY); const n = BigInt('0x' + MODULUS);
  let r = 1n, b = m % n;
  while (e > 0n) { if (e & 1n) r = (r * b) % n; b = (b * b) % n; e >>= 1n; }
  return r.toString(16).padStart(256, '0');
}
function weapi(data, secret) {
  const p1 = aes(JSON.stringify(data), '0CoJUm6Qyw8W8jud', '0102030405060708');
  const params = aes(p1, secret, '0102030405060708');
  return { p1, body: 'params=' + encodeURIComponent(params) + '&encSecKey=' + rsa(secret) };
}

const secret = '0123456789abcdef';
const dataText = '{"csrf_token":"","s":"\\u6674\\u5929","type":1,"limit":30,"offset":0}';
const r = weapi(JSON.parse(dataText), secret);

console.log('INPUT_JSON  ' + JSON.stringify(JSON.parse(dataText)));
console.log('SECRET      ' + secret);
console.log('P1          ' + r.p1);
console.log('BODY        ' + r.body);
