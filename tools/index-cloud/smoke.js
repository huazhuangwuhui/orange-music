// 云端索引服务冒烟测试（纯 Node，无第三方依赖）
// 用法：
//   CZ_INDEX_URL=http://127.0.0.1:8787 CZ_INDEX_KEY=你的密钥 node tools/index-cloud/smoke.js
// 不设 CZ_INDEX_KEY 则按「无鉴权模式」测试（不会验证 401 分支）

const http = require('http');
const zlib = require('zlib');
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

const BASE = (process.env.CZ_INDEX_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const KEY = process.env.CZ_INDEX_KEY || '';

let fail = 0;
function check(cond, msg) {
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + msg);
  if (!cond) fail++;
}

function get(path, headers, method) {
  const u = new URL(BASE + path);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: (method || 'GET').toUpperCase(),
      headers: Object.assign({ 'Accept-Encoding': 'gzip' }, headers || {}),
      timeout: 20000,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout ' + path)));
    req.on('error', reject);
    req.end();
  });
}

function jsonOf(r) { return JSON.parse(r.buf.toString('utf8')); }

(async () => {
  const auth = KEY ? { 'X-CZ-Key': KEY } : {};

  // 1. 健康检查（永远免鉴权）
  const h = await get('/health');
  const hj = jsonOf(h);
  check(h.status === 200 && hj.ok === true, '/health ok，version=' + hj.version);

  // 2. 鉴权分支
  if (KEY) {
    const r1 = await get('/api/index/status');
    check(r1.status === 401, '无密钥访问 status 返回 401');
    const r2 = await get('/api/index/status', { Authorization: 'Bearer ' + KEY });
    check(r2.status === 200, 'Bearer 方式通过鉴权');
  }

  // 3. 索引状态
  const st = jsonOf(await get('/api/index/status', auth));
  check(st.ok === true && st.total > 10000, '/api/index/status total=' + st.total + ' builtin=' + st.builtin);

  // 4. 搜索与排序（经典原唱不能输给翻唱）
  const s1 = jsonOf(await get('/api/index/search?keyword=' + encodeURIComponent('吻得太逼真') + '&n=5&heat=1', auth));
  check(s1.list && s1.list[0] && String(s1.list[0].author).includes('张敬轩'), '《吻得太逼真》首位是张敬轩');
  const s2 = jsonOf(await get('/api/index/search?keyword=' + encodeURIComponent('烦恼歌') + '&n=5&heat=1', auth));
  check(s2.list && s2.list[0] && String(s2.list[0].author).includes('张学友'), '《烦恼歌》首位是张学友');
  const s3 = jsonOf(await get('/api/index/search?keyword=' + encodeURIComponent('晴天') + '&n=3&heat=0&live=0', auth));
  check(s3.list && s3.list[0] && String(s3.list[0].author).includes('周杰伦'), '《晴天》首位是周杰伦');

  // 5. 歌手反查
  const ar = jsonOf(await get('/api/index/artists?keyword=' + encodeURIComponent('周杰伦') + '&n=3', auth));
  check(ar.ok === true && ar.list && ar.list.length > 0, '/api/index/artists 有结果，songCount=' + (ar.list[0] && ar.list[0].songCount));
  const as = jsonOf(await get('/api/index/artist-songs?name=' + encodeURIComponent('周杰伦') + '&n=3', auth));
  check(as.ok === true && as.total > 0 && as.list.length > 0, '/api/index/artist-songs 周杰伦 total=' + as.total);

  // 6. 封面
  const firstId = s3.list[0].id;
  const cv = jsonOf(await get('/api/index/covers?ids=' + encodeURIComponent(firstId), auth));
  check(cv.ok === true && cv.covers && !!cv.covers[firstId], '/api/index/covers 返回封面 URL');

  // 7. meta
  const meta = jsonOf(await get('/api/index/meta', auth));
  check(meta.ok === true && !!meta.version && meta.schema === 'slim5-empty-album', '/api/index/meta version=' + meta.version);

  // 8. 精简热包（C 方案客户端内置用）
  const pr = await get('/api/index/pack?n=20000', auth);
  check(pr.status === 200 && pr.headers['content-encoding'] === 'gzip', '/api/index/pack 返回 gzip');
  check(pr.headers['x-cz-count'] === '20000', 'pack X-CZ-Count=20000');
  check(pr.headers['etag'] && pr.headers['x-cz-version'], 'pack 带 ETag 与 X-CZ-Version');
  check(pr.buf[0] === 0x1f && pr.buf[1] === 0x8b, 'pack 是有效 gzip，压缩后 ' + pr.buf.length + ' 字节');
  const lines = zlib.gunzipSync(pr.buf).toString('utf8').trim().split('\n');
  check(lines.length === 20000, 'pack 解压后 20000 行');
  check(lines.every(l => l.split('|').length === 5), 'pack 每行 5 列（专辑列为空）');
  let prev = Infinity, sorted = true;
  for (const l of lines) { const hh = Number(l.split('|')[4]); if (hh > prev) { sorted = false; break; } prev = hh; }
  check(sorted, 'pack 按热度降序');
  const badN = await get('/api/index/pack?n=10', auth);
  check(badN.headers['x-cz-count'] === '500', 'pack n 下限钳到 500');

  // 9. CORS 预检（服务开启 --cors 时返回 ACAO；未开启则不要求）
  const opt = await get('/api/index/search?keyword=a', { Origin: 'https://app.example', 'Access-Control-Request-Method': 'GET' }, 'OPTIONS');
  check(opt.status === 204 || opt.status === 200, 'OPTIONS 预检返回 ' + opt.status);
  if (opt.headers['access-control-allow-origin']) {
    check(opt.headers['access-control-allow-headers'].toUpperCase().includes('X-CZ-KEY'), 'CORS 预检放行 X-CZ-Key');
  }

  // 10. 未知路由
  const nf = await get('/api/index/nope', auth);
  check(nf.status === 404, '未知接口返回 404');

  console.log(fail ? ('\n' + fail + ' 项失败') : '\n全部通过');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('SMOKE ERROR', e); process.exit(2); });
