// 手机视口下的端到端功能验证：搜索 → 播放 → 看接口是否真的通
// 用法：node tools/e2e-mobile.js <url> <输出前缀>
const { chromium } = require('playwright');

const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const url = process.argv[2];
  const out = process.argv[3] || '/tmp/e2e';
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({
    viewport: { width: 384, height: 752 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });

  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(4000);

  // ---- 1. 搜索 ----
  await page.click('#searchInput');
  await page.fill('#searchInput', '晴天');
  await page.press('#searchInput', 'Enter');
  await page.waitForTimeout(5000);
  await page.screenshot({ path: out + '-search.png' });

  const searchState = await page.evaluate(() => {
    const rows = document.querySelectorAll('#searchList .song-row');
    const viewSearch = document.getElementById('view-search');
    return {
      view: viewSearch ? getComputedStyle(viewSearch).display : null,
      rowCount: rows.length,
      firstText: rows[0] ? rows[0].textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : null,
    };
  });
  console.log('SEARCH ' + JSON.stringify(searchState));

  // ---- 2. 播放第一首 ----
  if (searchState.rowCount > 0) {
    await page.click('#searchList .song-row');
    await page.waitForTimeout(6000);

    const playState = await page.evaluate(() => {
      const a = document.getElementById('audio');
      return {
        src: (a && a.currentSrc || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 60),
        paused: a ? a.paused : null,
        readyState: a ? a.readyState : null,
        duration: a ? Math.round(a.duration || 0) : null,
        currentTime: a ? +(a.currentTime || 0).toFixed(1) : null,
        title: (document.getElementById('pTitle') || {}).textContent,
        artist: (document.getElementById('pArtist') || {}).textContent,
      };
    });
    console.log('PLAY ' + JSON.stringify(playState));
    await page.screenshot({ path: out + '-play.png' });

    // ---- 3. 进歌词/详情页 ----
    await page.click('#pCover');
    await page.waitForTimeout(3500);
    await page.screenshot({ path: out + '-lyric.png' });
    const lyricState = await page.evaluate(() => ({
      open: document.querySelector('#lyricPage').classList.contains('show'),
      lines: document.querySelectorAll('#lyricLines .lyric-line').length,
      firstLine: (document.querySelector('#lyricLines .lyric-line') || {}).textContent,
    }));
    console.log('LYRIC ' + JSON.stringify(lyricState));
  }

  console.log('ERRORS ' + JSON.stringify(errors.slice(0, 5)));
  await browser.close();
})();
