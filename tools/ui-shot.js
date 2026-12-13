// 用 Playwright 打开本地引擎页面，截三张图：常态 / 悬停（验证左右翻页按钮）/ 翻页后
// 用法：node tools/ui-shot.js <url> <输出前缀> [light]
// 需要能加载 playwright 包（本机在 @playwright/cli 的依赖里），见文件末尾注释
const { chromium } = require('playwright');

(async () => {
  const url = process.argv[2];
  const out = process.argv[3] || '/tmp/dr';
  const wantLight = (process.argv[4] || '') === 'light';
  const browser = await chromium.launch({ channel: 'msedge', headless: true }).catch(() => chromium.launch({ headless: true }));
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5, colorScheme: 'dark' });
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
  // 等今日推荐卡片真正渲染出来（骨架态会带 dr-skeleton）
  await page.waitForSelector('#dailyRecCards .dr-card-main', { timeout: 30000 });
  await page.waitForTimeout(2500);
  if (wantLight) {
    const t = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    if (t !== 'light') { await page.click('#btnTheme'); await page.waitForTimeout(800); }
  }

  const info = await page.evaluate(() => {
    const row = document.querySelector('#dailyRecCards');
    const nav = document.querySelectorAll('.dr-nav');
    const scrollbar = row ? getComputedStyle(row).scrollbarWidth : '';
    const card = document.querySelector('.dr-card-main');
    return {
      cards: row ? row.children.length : 0,
      scrollable: row ? row.scrollWidth - row.clientWidth : -1,
      navButtons: nav.length,
      navVisibleOpacity: nav.length ? getComputedStyle(nav[1]).opacity : 'n/a',
      scrollbarWidth: scrollbar,
      cardBg: card ? getComputedStyle(card).backgroundImage.slice(0, 120) : '',
      cardH: card ? Math.round(card.getBoundingClientRect().height) : 0
    };
  });
  console.log('页面信息', JSON.stringify(info, null, 2));

  await page.screenshot({ path: out + '-normal.png' });

  // 悬停到这一行：按钮应该浮出
  await page.hover('#dailyRecWrap', { position: { x: 500, y: 90 } });
  await page.waitForTimeout(600);
  const hover = await page.evaluate(() => {
    const nav = document.querySelectorAll('.dr-nav');
    return {
      prevOpacity: nav[0] ? getComputedStyle(nav[0]).opacity : 'n/a',
      nextOpacity: nav[1] ? getComputedStyle(nav[1]).opacity : 'n/a',
      prevOff: nav[0] ? nav[0].className : '',
      nextOff: nav[1] ? nav[1].className : ''
    };
  });
  console.log('悬停态', JSON.stringify(hover));
  await page.screenshot({ path: out + '-hover.png' });

  // 点一次右键，验证滚动生效并且按钮状态跟着变
  const before = await page.evaluate(() => document.querySelector('#dailyRecCards').scrollLeft);
  await page.click('#drNavNext');
  await page.waitForTimeout(900);
  const after = await page.evaluate(() => document.querySelector('#dailyRecCards').scrollLeft);
  console.log('翻页 scrollLeft', before, '→', Math.round(after));
  await page.screenshot({ path: out + '-paged.png' });

  await browser.close();
})();

/* 本机运行方式（playwright 只在 @playwright/cli 的依赖里）：
 * NODE_PATH="C:/Users/Administrator/.workbuddy/binaries/node/versions/22.23.4-6/node_modules/@playwright/cli/node_modules" \
 * PLAYWRIGHT_BROWSERS_PATH="C:/Users/Administrator/AppData/Local/ms-playwright" \
 * node tools/ui-shot.js http://127.0.0.1:<端口>/ /tmp/dr light
 */
