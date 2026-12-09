import { chromium } from 'playwright';
import { browserEnv } from './lib/browser.mjs';
import { installProbe } from './lib/page-probe.mjs';
const browser = await chromium.launch({ headless: true, env: browserEnv(), args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
page.on('console', m => console.log('PAGE-CONSOLE', m.type(), m.text().slice(0,200)));
page.on('pageerror', e => console.log('PAGE-ERROR', String(e).slice(0,300)));
await page.addInitScript(installProbe);
await page.goto('http://127.0.0.1:4173/compare_report', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="row-1"]');
await new Promise(r=>setTimeout(r,800));
const info = await page.evaluate(() => ({
  keys: Object.keys(window.__probe),
  samplesLen: window.__probe.samples.length,
  firstFrame: window.__probe.samples[0] ? { t: window.__probe.samples[0].t, nodesKeys: Object.keys(window.__probe.samples[0].nodes), footer: window.__probe.samples[0].nodes.footer, ths: window.__probe.samples[0].ths.length, rows: window.__probe.samples[0].rows.length } : null,
  errors: window.__probe.errors,
  hasTimer: typeof window.__probe.sampleTimer,
}));
console.log(JSON.stringify(info, null, 2));
await browser.close();
