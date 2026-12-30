const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  let page = ctx.pages().find(p => p.url().includes('harmony.lvh.me:8080'));
  if (!page) { page = await ctx.newPage(); await page.goto('http://harmony.lvh.me:8080/', { waitUntil: 'domcontentloaded', timeout: 30000 }); }
  await page.bringToFront();
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  console.log('url', page.url(), 'title', await page.title());
  console.log((await page.locator('body').first().innerText()).slice(0,1000));
  await page.screenshot({ path: '/Users/jiang/harmony/test-results/hub_browser_with_container.png' });
  process.exit(0);
})().catch(e => { console.error('ERR', e && e.stack || e); process.exit(1); });
