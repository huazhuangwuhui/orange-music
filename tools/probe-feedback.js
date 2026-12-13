// 布局诊断：推荐卡片三行文字是否被裁 / 列表行高
const { chromium } = require('playwright');

(async () => {
  const url = process.argv[2];
  const browser = await chromium.launch({ channel: 'msedge', headless: true })
    .catch(() => chromium.launch({ headless: true }));
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
  await page.waitForSelector('#dailyRecCards .dr-card-main', { timeout: 30000 });
  await page.waitForTimeout(3000);

  const out = await page.evaluate(() => {
    const r = el => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
    const cards = [...document.querySelectorAll('#dailyRecCards .dr-card-song')].slice(0, 3).map(c => {
      const cover = c.querySelector('.dr-card-cover');
      const name = c.querySelector('.dr-card-name');
      const artist = c.querySelector('.dr-card-artist');
      const reason = c.querySelector('.dr-card-reason');
      const cb = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      const rr = reason.getBoundingClientRect();
      const nr = name.getBoundingClientRect();
      return {
        card: r(c),
        cover: cover ? r(cover) : null,
        name: r(name),
        artist: r(artist),
        reason: r(reason),
        gapCoverToName: name ? Math.round(nr.top - cover.getBoundingClientRect().bottom) : 0,
        reasonBottomVsCardBottom: Math.round(rr.bottom - cb.bottom),
        cardOverflow: cs.overflow,
        cardHeightStyle: cs.height,
        nameLH: getComputedStyle(name).lineHeight,
        reasonLH: getComputedStyle(reason).lineHeight,
        reasonText: reason.textContent
      };
    });

    // 今日推荐列表行高
    const rows = [...document.querySelectorAll('#dailyRecList .song-row, .song-row')].slice(0, 4);
    const rowInfo = rows.map(x => {
      const b = x.getBoundingClientRect();
      const cs = getComputedStyle(x);
      const title = x.querySelector('.song-title, .s-title, b');
      return {
        h: Math.round(b.height),
        pad: cs.paddingTop + '/' + cs.paddingBottom,
        gridRows: cs.gridTemplateRows,
        titleH: title ? Math.round(title.getBoundingClientRect().height) : 0,
        text: x.textContent.trim().slice(0, 24)
      };
    });
    return { cards, rowInfo, rowClass: rows.length ? rows[0].className : '' };
  });
  console.log(JSON.stringify(out, null, 2));

  const el = await page.$('#dailyRecCards');
  if (el) await el.screenshot({ path: '/tmp/probe-cards.png' }).catch(() => {});
  const list = await page.$('.song-list') || await page.$('#dailyRecList');
  if (list) await list.screenshot({ path: '/tmp/probe-list.png' }).catch(() => {});
  await page.screenshot({ path: '/tmp/probe-full.png' });
  await browser.close();
})();
