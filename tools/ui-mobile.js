// 手机视口截图：验证移动端布局，不必每次都装 APK
// 用法：node tools/ui-mobile.js <url> <输出前缀>
const { chromium } = require('playwright');

(async () => {
  const url = process.argv[2];
  const out = process.argv[3] || '/tmp/m';
  // 视口可传参：真机是 384x752（华为 Mate 40 Pro 的 CSS 像素）
  const vw = parseInt(process.argv[4] || '412', 10);
  const vh = parseInt(process.argv[5] || '915', 10);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({
    viewport: { width: vw, height: vh },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 7) AppleWebKit/537.36 '
      + '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  });

  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => {
    if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 160));
  });

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(4500);

  await page.screenshot({ path: out + '-home.png' });

  // 关键尺寸探针：判断移动布局是否真的生效
  const probe = await page.evaluate(() => {
    const app = document.querySelector('.app');
    const side = document.querySelector('.sidebar');
    const player = document.querySelector('.player');
    const burger = document.getElementById('czBurger');
    const cs = el => el ? getComputedStyle(el) : null;
    return {
      viewport: [window.innerWidth, window.innerHeight],
      appDisplay: cs(app)?.display,
      sidebarPos: cs(side)?.position,
      sidebarWidth: cs(side)?.width,
      sidebarTransform: cs(side)?.transform,
      playerHeight: cs(player)?.height,
      playerBottom: player?.getBoundingClientRect().bottom,
      burgerVisible: burger ? cs(burger).display !== 'none' : false,
      bodyOverflowX: document.documentElement.scrollWidth > window.innerWidth,
      navItemCount: document.querySelectorAll('.nav-item').length,
    };
  });
  console.log('PROBE ' + JSON.stringify(probe));

  // 打开侧栏抽屉
  if (await page.locator('#czBurger').isVisible()) {
    await page.click('#czBurger');
    await page.waitForTimeout(500);
    await page.screenshot({ path: out + '-nav.png' });
    const openState = await page.evaluate(() => {
      const app = document.querySelector('.app');
      const side = document.querySelector('.sidebar');
      return {
        navOpen: app.classList.contains('nav-open'),
        transform: getComputedStyle(side).transform,
        left: side.getBoundingClientRect().left,
      };
    });
    console.log('NAV ' + JSON.stringify(openState));
    await page.click('.nav-scrim', { position: { x: 380, y: 400 } }).catch(() => {});
    await page.waitForTimeout(400);
  }

  // 滚动内容区，看卡片网格
  await page.evaluate(() => {
    const c = document.querySelector('.content');
    if (c) c.scrollTop = 420;
  });
  await page.waitForTimeout(700);
  await page.screenshot({ path: out + '-feed.png' });

  console.log('ERRORS ' + JSON.stringify(errors.slice(0, 6)));
  await browser.close();
})();
