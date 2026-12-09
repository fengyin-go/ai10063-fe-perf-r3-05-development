// 诊断：带多行（含乙登记的长文本行）的报告页初始渲染时，layout-shift 原始条目与页脚矩形序列。
import { chromium } from 'playwright';
import { browserEnv } from './lib/browser.mjs';
import { installProbe } from './lib/page-probe.mjs';
process.env.LD_LIBRARY_PATH = browserEnv().LD_LIBRARY_PATH;
const browser = await chromium.launch({ headless: true, env: browserEnv(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: 'zh-CN' });
const page = await ctx.newPage();
await page.addInitScript(installProbe);
const t0 = Date.now();
await page.goto('http://127.0.0.1:4173/compare_report', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="row-1"]');
await new Promise(r => setTimeout(r, 1500));
const p = await page.evaluate(() => window.__probe.snapshot());
console.log('boot wall ms since node goto:', Date.now() - t0);
console.log('probe.t0(perf):', p.t0, 'timeOrigin:', p.timeOrigin);
console.log('markers:', JSON.stringify(p.markers));
console.log('scrollY samples:', [...new Set(p.samples.map(f => f.scrollY))]);
console.log('footer top series:', p.samples.map(f => f.nodes.footer ? f.nodes.footer.top : null).slice(0, 40).join(','));
console.log('sample t series:', p.samples.slice(0, 12).map(f => f.t).join(','), '...', p.samples.slice(-5).map(f => f.t).join(','));
for (const [i, s] of p.shifts.entries()) {
  console.log(`\nSHIFT#${i} startTime=${s.startTime} relT0=${(s.startTime - p.t0).toFixed(1)} value=${s.value} hadRecentInput=${s.hadRecentInput} obsPhase=${s.phaseAtObservation}`);
  for (const src of s.sources) {
    const n = src.node;
    console.log('  SRC', n.tag, n.testid, (n.className||'').slice(0,40), 'text=', (n.text||'').slice(0,30));
    console.log('    prev=', JSON.stringify(src.previousRect));
    console.log('    curr=', JSON.stringify(src.currentRect));
  }
}
await browser.close();
