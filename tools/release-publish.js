/*
 * 发布 GitHub Release 并上传安装包。
 * 用法：GH_TOKEN=xxx node tools/release-publish.js
 * 说明：本机 curl 无法直连 api.github.com（连接被断），必须走 Node fetch。
 * 注意：README/Release 文案一律不出现具体音源平台名称，避免商标侵权。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const dns = require('dns');

// 本机 IPv6 出口不稳定，默认解析顺序会先走 IPv6 导致 UND_ERR_CONNECT_TIMEOUT
dns.setDefaultResultOrder('ipv4first');

const OWNER = 'huazhuangwuhui';
const REPO = 'orange-music';
const TOKEN = process.env.GH_TOKEN;
const VERSION = '1.9.25.0';
const TAG = 'v' + VERSION;

if (!TOKEN) { console.error('缺少 GH_TOKEN'); process.exit(1); }

const ROOT = path.join(__dirname, '..');
// GitHub 会把 asset 名里的非 ASCII 字符直接剔除，所以远端统一用英文名
const ASSETS = [
  { file: path.join(ROOT, 'dist', `橙汁音乐_${VERSION}_x64.msix`), name: `OrangeJuiceMusic_${VERSION}_x64.msix` },
  { file: path.join(ROOT, 'dist', `橙汁音乐-${VERSION}-绿色版.zip`), name: `OrangeJuiceMusic_${VERSION}_portable.zip` },
  { file: path.join(ROOT, '发布', 'OrangeJuiceMusic.cer'), name: 'OrangeJuiceMusic.cer' }
];

const BODY = [
  '## 橙汁音乐 ' + VERSION,
  '',
  '桌面音乐播放器，聚合多个公开音源。',
  '',
  '### 本次版本功能',
  '',
  '- 多源聚合搜索：竖排多列并列展示，下滑加载更多',
  '- 歌单搜索：双列并排，无限加载',
  '- 每日推荐：按个人收藏与播放历史构建画像，推荐未听过、风格相近的热门歌曲',
  '- 桌面歌词：逐字高亮，悬停才显示底板，其余时间完全透明',
  '- 托盘常驻：关闭时可选最小化到托盘或直接退出，可记忆选择',
  '- 音量归一化：统一各音源响度',
  '',
  '### 安装说明',
  '',
  '- **绿色版**：下载 zip 解压即用，无需安装',
  '- **MSIX**：需先导入 `OrangeJuiceMusic.cer` 证书到「受信任的根证书颁发机构」，再安装 msix',
  '',
  '### 声明',
  '',
  '本项目仅供个人学习与技术研究使用，不提供任何音源内容，所有内容版权归其各自权利人所有。'
].join('\n');

const HEADERS = {
  'Authorization': 'Bearer ' + TOKEN,
  'Accept': 'application/vnd.github+json',
  'User-Agent': 'OrangeJuiceMusic-Release'
};

async function api(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: { ...HEADERS, ...(opts.headers || {}) }
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}\n${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

async function uploadWithRetry(relId, file, assetName, attempt = 1) {
  const name = assetName || path.basename(file);
  const buf = fs.readFileSync(file);          // 整块读入：流式上传在本机网络下会中途断开
  const url = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${relId}/assets?name=${encodeURIComponent(name)}`;

  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        ...HEADERS,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length)
      },
      body: buf
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status} ${text.slice(0, 300)}`);
    const j = JSON.parse(text);
    console.log(`  ✓ ${j.name}  ${(j.size / 1048576).toFixed(1)} MB`);
    return j;
  } catch (e) {
    if (attempt >= 4) throw e;
    const wait = attempt * 3000;
    console.log(`  第 ${attempt} 次失败（${e.message}），${wait / 1000}s 后重试…`);
    await new Promise(r => setTimeout(r, wait));
    return uploadWithRetry(relId, file, assetName, attempt + 1);
  }
}

async function main() {
  let rel = null;
  try {
    rel = await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`);
    console.log('已存在 Release id=' + rel.id + '，复用');
    // 文案同步更新（去掉音源平台名）
    rel = await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases/${rel.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '橙汁音乐 ' + VERSION, body: BODY })
    });
    console.log('Release 文案已更新');
  } catch (e) {
    if (!/HTTP 404/.test(e.message)) throw e;
  }

  if (!rel) {
    rel = await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag_name: TAG, name: '橙汁音乐 ' + VERSION, body: BODY, draft: false, prerelease: false })
    });
    console.log('已创建 Release id=' + rel.id + ' tag=' + rel.tag_name);
  }

  // 清掉已有 asset，保证不出现同名重复
  const existing = await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases/${rel.id}/assets`);
  for (const a of existing) {
    await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/${a.id}`, { method: 'DELETE' });
    console.log('删除旧 asset ' + a.name);
  }

  for (const asset of ASSETS) {
    if (!fs.existsSync(asset.file)) { console.log('跳过（不存在）' + asset.file); continue; }
    console.log(`上传 ${asset.name}  ${(fs.statSync(asset.file).size / 1048576).toFixed(1)} MB`);
    await uploadWithRetry(rel.id, asset.file, asset.name);
  }

  const final = await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`);
  console.log('\n完成：' + final.html_url);
  console.log('assets: ' + (final.assets || []).map(a => a.name).join(', '));
}

main().catch(e => { console.error('失败：' + e.message); process.exit(1); });
