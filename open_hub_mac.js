const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await page.bringToFront();
  try { await page.goto('http://harmony.lvh.me:8080/', { waitUntil: 'domcontentloaded', timeout: 30000 }); } catch (e) { console.log('goto', e.message.slice(0,200)); }

  console.log('url', page.url());
  console.log('title', await page.title());
  console.log((await page.locator('body').first().innerText()).slice(0,1200));
  await page.screenshot({ path: '/Users/jiang/harmony/test-results/hub_browser.png' });
  console.log('screenshot saved');
  process.exit(0);
})().catch(e => { console.error('ERR', e && e.stack || e); process.exit(1); });
