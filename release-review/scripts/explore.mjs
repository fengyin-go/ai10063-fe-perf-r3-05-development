// 探索性单轮：验证探针/路由延迟/中文 testid/指标口径，输出紧凑结果。
import { chromium } from 'playwright';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { REVIEW_ROOT, browserEnv } from './lib/browser.mjs';
import { installProbe } from './lib/page-probe.mjs';
import { finalizeRun } from './lib/metrics.mjs';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:4173';
const SHOT_DIR = path.join(REVIEW_ROOT, 'evidence', 'screenshots', 'explore');
mkdirSync(SHOT_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.addInitScript(installProbe);
  return { context, page };
}

async function pull(page) {
  return await page.evaluate(() => window.__probe.snapshot());
}

async function exploreOp1(browser) {
  const { context, page } = await newPage(browser);
  await page.route('**/api/compare_report**', async (route) => {
    const req = route.request();
    if (req.method() === 'GET' && req.url().includes('/api/compare_report?')) {
      const resp = await route.fetch();
      await sleep(800);
      await route.fulfill({ response: resp });
    } else await route.continue();
  });
  const t0 = Date.now();
  await page.goto(`${BASE}/compare_report`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="open-create"]', { timeout: 10000 });
  await sleep(250);
  await page.evaluate(() => window.__probe.mark('op-reference'));
  await page.evaluate(() => window.__probe.mark('op-start', { op: 'delay-data-800' }));
  await page.screenshot({ path: path.join(SHOT_DIR, 'op1-pending.png') });
  await page.waitForSelector('[data-testid^="row-"]', { timeout: 10000 });
  const arrivedMs = Date.now() - t0;
  await page.evaluate(() => window.__probe.mark('data-arrived'));
  await sleep(700);
  await page.evaluate(() => window.__probe.mark('op-end'));
  await page.screenshot({ path: path.join(SHOT_DIR, 'op1-arrived.png') });
  const probe = await pull(page);
  const run = finalizeRun({ runId: 'EXPLORE-OP1', scenario: 'DELAY-DATA-800', scenarioLabel: '数据延迟800毫秒入屏', round: 1, actor: '乙', probe, harnessTimeline: [{ event: 'row-visible-at-ms', ms: arrivedMs }], operationAssertions: { delayObserved: arrivedMs >= 700 } });
  console.log('OP1', JSON.stringify({ offset: run.canonicalMetric.sampleOffset, maxPx: run.canonicalMetric.maxDisplacementPx, cls: run.canonicalMetric.clsAll, zero: run.canonicalMetric.zeroOffset, shifts: probe.shifts.length, entries: run.offsetEntries.map((e) => ({ node: e.nodeId, dy: e.deltaPx.dy, ratio: e.offsetRatio, cls: e.shiftValue, input: e.hadRecentInput })), topTracks: run.nodeTracks.filter((n) => n.moved).map((n) => ({ id: n.nodeId, dy: n.maxDeltaTopPx, ratio: n.offsetRatio })), frames: probe.samples.length, checks: run.checks.filter((c) => !c.ok) }, null, 1));
  await context.close();
}

async function exploreOp2(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(`${BASE}/compare_report`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="row-1"]', { timeout: 10000 });
  await sleep(500);
  await page.evaluate(() => window.__probe.mark('op-reference'));
  await page.evaluate(() => window.__probe.mark('op-start', { op: 'open-registration' }));
  await page.screenshot({ path: path.join(SHOT_DIR, 'op2-before.png') });
  await page.click('[data-testid="open-create"]');
  await page.waitForSelector('[data-testid="create-modal"]', { state: 'visible' });
  await page.evaluate(() => window.__probe.mark('modal-opened'));
  await sleep(700);
  await page.screenshot({ path: path.join(SHOT_DIR, 'op2-modal.png') });
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForSelector('[data-testid="create-modal"]', { state: 'detached' });
  await page.evaluate(() => window.__probe.mark('modal-closed'));
  await sleep(800);
  await page.evaluate(() => window.__probe.mark('op-end'));
  await page.screenshot({ path: path.join(SHOT_DIR, 'op2-after.png') });
  const probe = await pull(page);
  const run = finalizeRun({ runId: 'EXPLORE-OP2', scenario: 'OPEN-REGISTRATION', scenarioLabel: '用户主动打开登记窗', round: 1, actor: '乙', probe, harnessTimeline: [], operationAssertions: { modalOpened: true, modalClosed: true } });
  console.log('OP2', JSON.stringify({ offset: run.canonicalMetric.sampleOffset, maxPx: run.canonicalMetric.maxDisplacementPx, cls: run.canonicalMetric.clsAll, zero: run.canonicalMetric.zeroOffset, shifts: probe.shifts.length, entries: run.offsetEntries.map((e) => ({ node: e.nodeId, dy: e.deltaPx.dy, ratio: e.offsetRatio })), movedTracks: run.nodeTracks.filter((n) => n.moved).map((n) => ({ id: n.nodeId, dy: n.maxDeltaTopPx })), mutations: probe.mutations.length, checks: run.checks.filter((c) => !c.ok) }, null, 1));
  await context.close();
}

const browser = await chromium.launch({ headless: true, env: browserEnv(), args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'] });
const version = browser.version();
console.log('browser', version);
await exploreOp1(browser);
await exploreOp2(browser);
await browser.close();
