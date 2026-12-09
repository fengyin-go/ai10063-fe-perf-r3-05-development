import { chromium } from 'playwright';
import { browserEnv } from './lib/browser.mjs';
const browser = await chromium.launch({ headless: true, env: browserEnv(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:4173/compare_report', { waitUntil: 'networkidle' });
await new Promise(r=>setTimeout(r,500));
const font = await page.evaluate(() => {
  const el = document.querySelector('h2');
  const cs = getComputedStyle(el);
  const canvas = document.createElement('canvas'); const ctx2 = canvas.getContext('2d');
  ctx2.font = '16px "PingFang SC", "Microsoft YaHei", sans-serif';
  const wCjk = ctx2.measureText('比对报告页脚表头').width;
  return { fontFamily: cs.fontFamily, cjkMeasureWidth: wCjk, h2Text: el.textContent };
});
console.log(JSON.stringify(font));
await page.screenshot({ path: '/workspace/release-review/evidence/screenshots/font-check.png' });
await browser.close();
