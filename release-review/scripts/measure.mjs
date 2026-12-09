// 按入口取证的布局采样矩阵主程序：
//   - BASE-REPRO-001：复现“打开报告页 → 一次开窗 → 关闭”基线协议
//   - 3 种操作 × 5 轮（演员：乙，同一构建、同一入口 /compare_report，1280×800）
//       OP1 DELAY-DATA-800   数据延迟 800ms 入屏
//       OP2 OPEN-REGISTRATION 用户主动打开登记窗
//       OP3 REFRESH-AFTER-CLOSE 关窗后才收到列表刷新（每轮真实登记一条比对报告）
//   - JIA-NAV-001：复现甲导航离开漏收事件段
// 输出：evidence/runs/*.json、evidence/samples.jsonl、evidence/nodes/node-registry.json、
//       evidence/legacy-baseline.json、evidence/manifest.json、evidence/matrix-summary.json、截图。
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { REVIEW_ROOT, browserEnv } from './lib/browser.mjs';
import { installProbe } from './lib/page-probe.mjs';
import { buildDistIdentity, canonicalNodeId, finalizeRun, summarizeMatrix } from './lib/metrics.mjs';

process.env.LD_LIBRARY_PATH = `${browserEnv().LD_LIBRARY_PATH ?? ''}`;

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:4173';
const ENTRY_ROUTE = '/compare_report';
const EVID = path.join(REVIEW_ROOT, 'evidence');
const RUNS_DIR = path.join(EVID, 'runs');
const SHOT_DIR = path.join(EVID, 'screenshots');
const NODE_DIR = path.join(EVID, 'nodes');
for (const d of [RUNS_DIR, SHOT_DIR, NODE_DIR]) mkdirSync(d, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const tsSlug = () => nowIso().replace(/[:.]/g, '-');

const SCENARIOS = [
  { key: 'DELAY-DATA-800', label: '数据延迟800毫秒入屏', prefix: 'RPT-OP1' },
  { key: 'OPEN-REGISTRATION', label: '用户主动打开登记窗', prefix: 'RPT-OP2' },
  { key: 'REFRESH-AFTER-CLOSE', label: '关窗后才收到列表刷新', prefix: 'RPT-OP3' },
];

function appendJsonl(file, obj) {
  writeFileSync(file, JSON.stringify(obj) + '\n', { flag: 'a' });
}

async function freshPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    colorScheme: 'light',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console.error: ${m.text().slice(0, 200)}`); });
  await page.addInitScript(installProbe);
  return { context, page, pageErrors };
}

async function getProbe(page) {
  return page.evaluate(() => window.__probe.snapshot());
}
async function mark(page, label, detail) {
  await page.evaluate(({ l, d }) => window.__probe.mark(l, d ?? null), { l: label, d: detail ?? null });
}
async function shot(page, runId, phase) {
  const file = path.join(SHOT_DIR, `${runId}-${phase}.png`);
  try { await page.screenshot({ path: file, fullPage: false }); return file; }
  catch (e) { return `screenshot-failed: ${e.message}`; }
}

function timelineEvent(timeline, event, extra = {}) {
  const rec = { event, at: nowIso(), elapsedMs: Date.now() - runStartGlobal, ...extra };
  timeline.push(rec);
  return rec;
}
let runStartGlobal = Date.now();

// ---------------------------------------------------------------------------
// 基线复现：打开报告页 + 一次开窗 + 关闭
// ---------------------------------------------------------------------------
async function runBaselineRepro(browser, build) {
  const runId = 'BASE-REPRO-001';
  runStartGlobal = Date.now();
  const timeline = [];
  const { context, page, pageErrors } = await freshPage(browser);
  try {
    timelineEvent(timeline, 'goto-start', { url: BASE_URL + ENTRY_ROUTE });
    await page.goto(`${BASE_URL}${ENTRY_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="row-1"]', { timeout: 15000 });
    await sleep(700);
    await mark(page, 'op-reference', { protocol: 'open-close-baseline' });
    await mark(page, 'op-start', { op: 'BASELINE-OPENCLOSE', actor: '复核harness' });
    await shot(page, runId, 'before');
    await page.click('[data-testid="open-create"]');
    await page.waitForSelector('[data-testid="create-modal"]', { state: 'visible', timeout: 10000 });
    await mark(page, 'modal-opened');
    await sleep(600);
    await shot(page, runId, 'modal-open');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForSelector('[data-testid="create-modal"]', { state: 'detached', timeout: 10000 });
    await mark(page, 'modal-closed');
    await sleep(900);
    await mark(page, 'op-end');
    await shot(page, runId, 'after-close');
    const probe = await getProbe(page);
    const run = finalizeRun({
      runId, scenario: 'BASELINE-OPENCLOSE', scenarioLabel: '基线复现：一次开窗与关闭', round: 1,
      actor: '复核执行（基线协议校准）', probe, harnessTimeline: timeline,
      operationAssertions: {
        baselineOpenOnce: probe.markers.filter((m) => m.label === 'modal-opened').length === 1,
        baselineCloseOnce: probe.markers.filter((m) => m.label === 'modal-closed').length === 1,
        noBrowserPageErrors: pageErrors.length === 0,
      },
    });
    run.buildId = build.buildId;
    run.pageErrorsHarness = pageErrors;
    return run;
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// OP1：数据延迟 800ms 入屏
// ---------------------------------------------------------------------------
async function runOp1(browser, scenario, round, build) {
  const runId = `${scenario.prefix}-R${String(round).padStart(2, '0')}`;
  runStartGlobal = Date.now();
  const timeline = [];
  const routeTimeline = [];
  const { context, page, pageErrors } = await freshPage(browser);
  try {
    await page.route('**/api/compare_report**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && req.url().includes('/api/compare_report?')) {
        const t0 = Date.now();
        const resp = await route.fetch();
        routeTimeline.push({ kind: 'list-response-fetched', at: nowIso(), fetchHoldMs: Date.now() - t0 });
        await sleep(800); // 数据延迟 800ms 入屏
        await route.fulfill({ response: resp });
        routeTimeline.push({ kind: 'list-response-delayed-800', at: nowIso(), holdMs: 800 });
      } else {
        await route.continue();
      }
    });
    timelineEvent(timeline, 'goto-start', { url: BASE_URL + ENTRY_ROUTE, delayMs: 800 });
    await page.goto(`${BASE_URL}${ENTRY_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="open-create"]', { timeout: 15000 });
    await sleep(300); // 等待空态帧渲染并留下参考采样
    await mark(page, 'op-reference', { phase: 'pending-empty' });
    await mark(page, 'op-start', { op: scenario.key, delayMs: 800 });
    await shot(page, runId, 'pending-data');
    const tRow = Date.now();
    await page.waitForSelector('[data-testid^="row-"]', { timeout: 15000 });
    timelineEvent(timeline, 'first-row-visible', { elapsedSinceGotoMs: Date.now() - runStartGlobal });
    await mark(page, 'data-arrived');
    await sleep(800);
    await mark(page, 'op-end');
    await shot(page, runId, 'data-arrived');
    const probe = await getProbe(page);
    const delayed = routeTimeline.some((e) => e.holdMs === 800);
    const run = finalizeRun({
      runId, scenario: scenario.key, scenarioLabel: scenario.label, round,
      actor: '乙', probe, harnessTimeline: [...timeline, ...routeTimeline.map((e) => ({ event: e.kind, at: e.at, ...e }))],
      operationAssertions: {
        dataDelayed800ms: delayed,
        dataEnteredScreen: (probe.samples.at(-1)?.rows?.length ?? 0) >= 2,
        noBrowserPageErrors: pageErrors.length === 0,
      },
    });
    run.buildId = build.buildId;
    run.routeTimeline = routeTimeline;
    run.pageErrorsHarness = pageErrors;
    return run;
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// OP2：用户主动打开登记窗（仅开窗，随后取消关闭）
// ---------------------------------------------------------------------------
async function runOp2(browser, scenario, round, build) {
  const runId = `${scenario.prefix}-R${String(round).padStart(2, '0')}`;
  runStartGlobal = Date.now();
  const timeline = [];
  const { context, page, pageErrors } = await freshPage(browser);
  try {
    timelineEvent(timeline, 'goto-start');
    await page.goto(`${BASE_URL}${ENTRY_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="row-1"]', { timeout: 15000 });
    await sleep(600);
    await mark(page, 'op-reference');
    await mark(page, 'op-start', { op: scenario.key, actor: '乙', trigger: 'user-click-open-create' });
    await shot(page, runId, 'before-open');
    const clickAt = Date.now();
    await page.click('[data-testid="open-create"]');
    timelineEvent(timeline, 'click-open-create', { clickAt });
    await page.waitForSelector('[data-testid="create-modal"]', { state: 'visible', timeout: 10000 });
    await mark(page, 'modal-opened');
    await sleep(700);
    await shot(page, runId, 'modal-open');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForSelector('[data-testid="create-modal"]', { state: 'detached', timeout: 10000 });
    await mark(page, 'modal-closed');
    await sleep(900);
    await mark(page, 'op-end');
    await shot(page, runId, 'after-close');
    const probe = await getProbe(page);
    const run = finalizeRun({
      runId, scenario: scenario.key, scenarioLabel: scenario.label, round,
      actor: '乙', probe, harnessTimeline: timeline,
      operationAssertions: {
        modalOpenedByUser: probe.markers.some((m) => m.label === 'modal-opened'),
        modalClosed: probe.markers.some((m) => m.label === 'modal-closed'),
        noBrowserPageErrors: pageErrors.length === 0,
      },
    });
    run.buildId = build.buildId;
    run.pageErrorsHarness = pageErrors;
    return run;
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// OP3：打开登记窗 → 填写登记 → 确认（关窗）→ 被延迟的列表刷新才到达
// ---------------------------------------------------------------------------
async function runOp3(browser, scenario, round, build) {
  const runId = `${scenario.prefix}-R${String(round).padStart(2, '0')}`;
  runStartGlobal = Date.now();
  const timeline = [];
  const routeTimeline = [];
  let armed = false;
  const { context, page, pageErrors } = await freshPage(browser);
  try {
    await page.route('**/api/compare_report**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && req.url().includes('/api/compare_report?') && armed) {
        const resp = await route.fetch();
        routeTimeline.push({ kind: 'refresh-list-request-forwarded', at: nowIso() });
        await sleep(1000); // 刷新响应在关窗之后才送达
        await route.fulfill({ response: resp });
        routeTimeline.push({ kind: 'refresh-list-response-delivered', at: nowIso(), holdMs: 1000 });
      } else {
        await route.continue();
      }
    });

    timelineEvent(timeline, 'goto-start');
    await page.goto(`${BASE_URL}${ENTRY_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="row-1"]', { timeout: 15000 });
    await sleep(500);
    await mark(page, 'op-reference');
    await mark(page, 'op-start', { op: scenario.key, actor: '乙' });
    await shot(page, runId, 'before-open');

    await page.click('[data-testid="open-create"]');
    await page.waitForSelector('[data-testid="create-modal"]', { state: 'visible', timeout: 10000 });
    await mark(page, 'modal-opened');
    await sleep(200);

    const values = {
      原合同号: `CONT-FOR-OP3-R${String(round).padStart(2, '0')}`,
      新合同号: `CONT-FOR-OP3-R${String(round).padStart(2, '0')}-V2`,
      差异摘要: `乙按入口取证OP3第${round}轮：关窗后列表刷新迟到核验（${runId}）`,
      登记编号: `COMP-FOR-OP3-${String(round).padStart(2, '0')}`,
      负责人: '乙',
      生效版本: build.buildId,
      附注: `按入口取证矩阵${runId}；列表刷新响应延迟1000ms且晚于关窗；偏移条目已连真实节点与时间`,
    };
    for (const [field, value] of Object.entries(values)) {
      await page.locator(`[data-testid="create-${field}"]`).fill(value);
    }
    await shot(page, runId, 'modal-filled');

    const postResponse = page.waitForResponse(
      (r) => r.url().includes('/api/compare_report') && r.request().method() === 'POST',
      { timeout: 15000 },
    );
    armed = true;
    timelineEvent(timeline, 'refresh-delay-armed');
    await page.click('[data-testid="submit-create"]');
    const postResp = await postResponse;
    const postJson = await postResp.json().catch(() => null);
    const newId = postJson?.entry?.id ?? null;
    timelineEvent(timeline, 'create-post-response', { ok: postJson?.ok, newEntryId: newId, message: postJson?.message });

    await page.waitForSelector('[data-testid="create-modal"]', { state: 'detached', timeout: 10000 });
    const closedWall = nowIso();
    timelineEvent(timeline, 'modal-closed-after-submit', { closedWall });
    await mark(page, 'modal-closed');

    await sleep(250);
    await shot(page, runId, 'after-close-refresh-pending');

    if (newId) {
      await page.waitForSelector(`[data-testid="row-${newId}"]`, { timeout: 15000 });
    } else {
      await page.waitForSelector('[data-testid^="row-"]', { timeout: 15000 });
    }
    const refreshedWall = nowIso();
    timelineEvent(timeline, 'refreshed-row-rendered', { newEntryId: newId, refreshedWall });
    await mark(page, 'refresh-rendered');
    await sleep(700);
    await mark(page, 'op-end');
    await shot(page, runId, 'refresh-arrived');

    const probe = await getProbe(page);
    const delivered = routeTimeline.find((e) => e.kind === 'refresh-list-response-delivered');
    const closedMs = Date.parse(closedWall);
    const deliveredMs = delivered ? Date.parse(delivered.at) : null;
    const refreshAfterClose = !!(deliveredMs && deliveredMs > closedMs) && Date.parse(refreshedWall) - closedMs > 600;

    const run = finalizeRun({
      runId, scenario: scenario.key, scenarioLabel: scenario.label, round,
      actor: '乙', probe,
      harnessTimeline: [...timeline, ...routeTimeline.map((e) => ({ event: e.kind, at: e.at, ...e }))],
      operationAssertions: {
        registrationSucceeded: postJson?.ok === true && !!newId,
        modalClosedBeforeRefresh: refreshAfterClose,
        refreshDelayApplied: !!delivered,
        newRowFromRefreshVisible: !!newId && (probe.samples.at(-1)?.rows?.some((r) => r.testid === `row-${newId}`) ?? false),
        noBrowserPageErrors: pageErrors.length === 0,
      },
    });
    run.buildId = build.buildId;
    run.createdEntry = { id: newId, registerNo: values['登记编号'], owner: '乙' };
    run.routeTimeline = routeTimeline;
    run.ordering = { closedWall, refreshDeliveredWall: delivered?.at ?? null, refreshedWall, refreshAfterClose };
    run.pageErrorsHarness = pageErrors;
    return run;
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 甲导航离开漏段复现
// ---------------------------------------------------------------------------
async function runJiaNavLoss(browser, build) {
  const runId = 'JIA-NAV-001';
  runStartGlobal = Date.now();
  const timeline = [];
  const { context, page, pageErrors } = await freshPage(browser);
  try {
    await page.goto(`${BASE_URL}${ENTRY_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="row-1"]', { timeout: 15000 });
    await sleep(500);
    await mark(page, 'op-reference');
    await mark(page, 'jia-baseline-start', { actor: '甲', note: '甲的开窗采样进行中' });
    await page.click('[data-testid="open-create"]');
    await page.waitForSelector('[data-testid="create-modal"]', { state: 'visible' });
    await mark(page, 'modal-opened');
    await sleep(500);
    // 导航前取证侧能取到的部分缓冲（= 甲采集器已收到的前段事件）
    const partialProbe = await getProbe(page);
    timelineEvent(timeline, 'partial-buffer-pulled-before-navigation', {
      markers: partialProbe.markers.length, shifts: partialProbe.shifts.length, samples: partialProbe.samples.length,
    });
    // 甲在此时导航离开（未关窗、未刷出缓冲）
    await page.goto(`${BASE_URL}/release_mgmt`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(500);
    const afterNav = await page.evaluate(() => ({
      url: location.pathname,
      probePresent: !!window.__probe,
      jiaMarkersSurvived: !!(window.__probe && Array.isArray(window.__probe.markers) && window.__probe.markers.some((m) => m.label === 'jia-baseline-start')),
      markerCount: window.__probe?.markers?.length ?? -1,
    }));
    await shot(page, runId, 'nav-landing-release-list');
    timelineEvent(timeline, 'navigated-away-to-release-list', afterNav);

    const run = finalizeRun({
      runId, scenario: 'JIA-NAV-LOSS', scenarioLabel: '甲导航离开漏收事件段（机制复现）', round: 1,
      actor: '甲', probe: partialProbe, harnessTimeline: timeline,
      requiredMarkers: ['op-reference', 'jia-baseline-start', 'modal-opened'],
      operationAssertions: {
        navigationObserved: afterNav.url === '/release_mgmt',
        oldProbeBufferDestroyed: afterNav.jiaMarkersSurvived === false,
      },
    });
    run.buildId = build.buildId;
    run.navigationLoss = {
      gapSegmentId: 'SEG-JIA-NAV-01',
      boundary: '甲在登记窗打开期间导航离开 /compare_report → /release_mgmt',
      lostScope: '开窗之后、关闭与后续采样段；旧页面探测缓冲随文档销毁，未刷出的事件无法回收',
      afterNavigationProbeState: afterNav,
      routingRule: '旧页面迟到的条目只能回到旧样本 LEGACY-BASELINE-000 / 甲残缺采集，不得并入乙的当前矩阵',
    };
    run.pageErrorsHarness = pageErrors;
    return run;
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 真实节点台账（矩阵结束后在最新页面上重建全量节点目录）
// ---------------------------------------------------------------------------
async function buildNodeRegistry(browser, build, runs) {
  const { context, page } = await freshPage(browser);
  try {
    await page.goto(`${BASE_URL}${ENTRY_ROUTE}`, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
    await page.waitForSelector('[data-testid="row-1"]', { timeout: 15000 });
    await sleep(600);
    const catalog = await page.evaluate(() => {
      const desc = (el) => {
        if (!el || el.nodeType !== 1) return null;
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute('data-testid'),
          className: typeof el.className === 'string' ? el.className : '',
          id: el.id || null,
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100),
          rect: { top: +r.top.toFixed(2), left: +r.left.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) },
        };
      };
      const pick = (sel) => Array.from(document.querySelectorAll(sel)).map(desc);
      return {
        url: location.pathname,
        viewport: { w: innerWidth, h: innerHeight },
        anchors: {
          entryRoot: desc(document.querySelector('section.page[data-module="compare_report"]')),
          pageHead: desc(document.querySelector('header.page-head')),
          title: desc(document.querySelector('header.page-head h2')),
          openBtn: desc(document.querySelector('[data-testid="open-create"]')),
          statRow: desc(document.querySelector('.stat-row')),
          filterBar: desc(document.querySelector('form.filter-bar')),
          tableScroll: desc(document.querySelector('.table-scroll')),
          table: desc(document.querySelector('table.data-table')),
          thead: desc(document.querySelector('table.data-table thead')),
          footer: desc(document.querySelector('footer.page-foot')),
        },
        ths: pick('table.data-table thead th'),
        rows: pick('table.data-table tbody tr'),
      };
    });
    const registry = {
      registryId: 'NODE-REGISTRY-COMPARE_REPORT',
      entry: ENTRY_ROUTE,
      buildId: build.buildId,
      viewport: { width: 1280, height: 800 },
      generatedAt: nowIso(),
      nodes: {},
    };
    const put = (nodeId, label, descriptor, extra = {}) => {
      registry.nodes[nodeId] = { nodeId, label, realNode: descriptor, ...extra };
    };
    for (const [key, d] of Object.entries(catalog.anchors)) {
      const map = canonicalNodeId(d);
      put(map.nodeId, map.label, d, { anchorKey: key });
    }
    catalog.ths.forEach((th, i) => {
      const map = canonicalNodeId(th);
      put(map.nodeId, map.label, th, { columnIndex: i });
    });
    catalog.rows.forEach((tr) => {
      const map = canonicalNodeId(tr);
      put(map.nodeId, map.label, tr);
    });
    // 汇总各轮偏移条目实际引用过、但目录采集时未出现的节点（如弹窗节点）。
    for (const run of runs) {
      for (const e of [...(run.offsetEntries ?? []), ...(run.initialRenderOffsetEntries ?? [])]) {
        if (e.realNode && !registry.nodes[e.nodeId]) {
          registry.nodes[e.nodeId] = { nodeId: e.nodeId, label: e.nodeLabel, realNode: e.realNode, firstReferencedBy: e.runId };
        }
      }
      for (const t of run.nodeTracks ?? []) {
        if (t.nodeId && !registry.nodes[t.nodeId] && t.present !== false) {
          registry.nodes[t.nodeId] = {
            nodeId: t.nodeId, label: t.label, trackOnly: true,
            selector: t.selector || null, nodeHint: t.nodeHint || null,
            refRect: t.refRect, peakRect: t.peakRect,
            maxDeltaTopPx: t.maxDeltaTopPx, maxDeltaLeftPx: t.maxDeltaLeftPx,
            firstReferencedBy: run.runId,
          };
        }
      }
    }
    writeFileSync(path.join(NODE_DIR, 'node-registry.json'), JSON.stringify(registry, null, 2));
    await shot(page, 'NODE-REGISTRY', 'report-full');
    return registry;
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 旧基线记录（任务情境给定的 0.02328 样本，作为旧样本独立归档）
// ---------------------------------------------------------------------------
function writeLegacyBaseline(build) {
  const legacy = {
    recordId: 'LEGACY-BASELINE-000',
    kind: 'legacy-baseline-sample',
    sampleGeneration: 'legacy-old-page',
    archivedAt: nowIso(),
    provenance: '发布人员在报告页完成一次开窗与关闭后记录的浏览器基线样本（任务情境给定事实，2026-12-08）',
    entry: 'compare_report',
    route: ENTRY_ROUTE,
    protocol: '打开报告页 → 完成一次登记窗开窗 → 关闭',
    recordedOffset: 0.02328,
    offsetMetric: {
      value: 0.02328,
      unit: 'normalized-offset',
      note: '原始基线采集器口径未随附；本复核采用 offset_ratio_v1=锚点节点最大位移/视口高度800 作为统一口径，历史值原样保留，不用新矩阵实测值覆盖或反推。',
    },
    attributedSources: [
      { nodeId: 'NODE-FOOTER-PAGE-FOOT', label: '报告页页脚 footer.page-foot', role: '页脚' },
      { nodeId: 'NODE-THEAD', label: '报告表头 table.data-table thead', role: '表头' },
    ],
    lateEntryRouting: '旧页面迟到的条目只能回到本旧样本 LEGACY-BASELINE-000；严禁并入乙在当前构建的 15 轮矩阵聚合。',
    buildFingerprintNote: '旧基线对应的页面构建指纹未随样本提供；乙的矩阵固定在本次生产构建 ' + build.buildId + '，两者按 sampleGeneration 隔离。',
  };
  writeFileSync(path.join(EVID, 'legacy-baseline.json'), JSON.stringify(legacy, null, 2));
  return legacy;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const startedAt = nowIso();
const build = await buildDistIdentity('/workspace/frontend/dist');
mkdirSync(path.join(REVIEW_ROOT, 'replay', 'streams'), { recursive: true });

// 浏览器与环境信息
const browser = await chromium.launch({
  headless: true,
  env: browserEnv(),
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb', '--disable-background-timer-throttling'],
});
const browserVersion = browser.version();
const probePage = await browser.newPage();
const ua = await probePage.evaluate(() => navigator.userAgent);
await probePage.close();
let zhFonts = [];
try {
  zhFonts = execFileSync('fc-list', [':lang=zh', 'family'], { encoding: 'utf8' }).split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 12);
} catch { /* fontconfig 不可用时忽略 */ }

const runs = [];
const fatal = [];
async function execute(label, fn) {
  try {
    const run = await fn();
    runs.push(run);
    writeFileSync(path.join(RUNS_DIR, `${run.runId}.json`), JSON.stringify(run, null, 2));
    console.log(`[ok] ${run.runId} qualified=${run.qualified} offset=${run.canonicalMetric?.sampleOffset} zero=${run.canonicalMetric?.zeroOffset} entries=${run.offsetEntries?.length ?? 0}`);
  } catch (err) {
    fatal.push({ label, error: String(err && err.stack || err) });
    console.error(`[FAIL] ${label}:`, err && err.message || err);
    writeFileSync(path.join(RUNS_DIR, `ERROR-${label.replace(/[^a-z0-9]+/gi, '-')}.json`), JSON.stringify({ label, at: nowIso(), error: String(err && err.stack || err) }, null, 2));
  }
}

console.log(`build=${build.buildId} browser=${browserVersion}`);
await execute('BASE-REPRO-001', () => runBaselineRepro(browser, build));
for (const sc of SCENARIOS) {
  for (let round = 1; round <= 5; round += 1) {
    const fn = sc.key === 'DELAY-DATA-800' ? runOp1 : sc.key === 'OPEN-REGISTRATION' ? runOp2 : runOp3;
    await execute(`${sc.prefix}-R${String(round).padStart(2, '0')}`, () => fn(browser, sc, round, build));
  }
}
await execute('JIA-NAV-001', () => runJiaNavLoss(browser, build));

const registry = await buildNodeRegistry(browser, build, runs).catch((e) => { fatal.push({ label: 'node-registry', error: String(e.stack || e) }); return null; });
await browser.close();

const legacy = writeLegacyBaseline(build);

// samples.jsonl：旧基线 + 操作窗口偏移条目 + 零偏移轮次留档（一次性写出）
const sampleLines = [{
  kind: 'legacy-baseline', recordId: legacy.recordId, runId: legacy.recordId,
  sampleGeneration: 'legacy-old-page', recordedOffset: 0.02328,
  sources: legacy.attributedSources.map((s) => s.nodeId), archivedAt: legacy.archivedAt,
}];
for (const run of runs) {
  for (const e of run.offsetEntries ?? []) {
    sampleLines.push({ ledgerLine: 'offset-entry', ...e });
  }
  if (run.canonicalMetric?.zeroOffset) {
    sampleLines.push({
      kind: 'zero-offset-run', runId: run.runId, scenario: run.scenario, scenarioLabel: run.scenarioLabel,
      round: run.round, actor: run.actor, sampleOffset: 0, maxDisplacementPx: 0,
      nodeTracksAllZero: (run.nodeTracks ?? []).every((n) => !n.moved),
      archivedAt: run.collectedAt,
    });
  }
}
writeFileSync(path.join(EVID, 'samples.jsonl'), sampleLines.map((o) => JSON.stringify(o)).join('\n') + '\n');

const matrixRuns = runs.filter((r) => r.scenario && SCENARIOS.some((s) => s.key === r.scenario));
const summary = summarizeMatrix(matrixRuns);
const baselineRun = runs.find((r) => r.runId === 'BASE-REPRO-001') ?? null;
const jiaRun = runs.find((r) => r.runId === 'JIA-NAV-001') ?? null;

const manifest = {
  reviewId: 'ENTRY-FORENSIC-COMPARE_REPORT-20261209',
  candidateId: 'RELE-FOR-20261209-01',
  startedAt,
  finishedAt: nowIso(),
  entry: { moduleKey: 'compare_report', route: ENTRY_ROUTE, name: '比对报告（报告页）', entryRootSelector: 'section.page[data-module="compare_report"]' },
  build,
  browser: { engine: 'Playwright bundled Chromium (production Chromium build)', version: browserVersion, userAgent: ua, headless: true, arch: process.arch, platform: process.platform },
  viewport: { width: 1280, height: 800, deviceScaleFactor: 1, fixed: true },
  fonts: { cjk: zhFonts, note: '容器无 root，WenQuanYi Micro Hei/Zen Hei 以用户字体目录本地安装，保证中文节点按真实字形排版' },
  policy: {
    metric: 'offset_ratio_v1',
    metricDefinition: '操作窗口内全部锚点节点相对 op-reference 参考帧的最大位移欧氏距离 / 视口高度 800',
    zeroThresholdPx: 0.5,
    matrix: SCENARIOS.map((s) => ({ scenario: s.key, label: s.label, rounds: 5 })),
    qualification: '每轮探针完整、视口正确、标记齐全、偏移来源全部解析到真实节点、场景时序断言通过；三场景各5轮全部合格',
    oldSampleRouting: 'legacy-old-page 记录只能回到 LEGACY-BASELINE-000',
  },
  runs: runs.map((r) => ({ runId: r.runId, scenario: r.scenario, round: r.round, actor: r.actor, qualified: r.qualified, sampleOffset: r.canonicalMetric?.sampleOffset ?? null, zeroOffset: r.canonicalMetric?.zeroOffset ?? null, offsetEntries: r.offsetEntries?.length ?? 0 })),
  matrixSummary: summary,
  baselineRepro: baselineRun ? { runId: baselineRun.runId, qualified: baselineRun.qualified, sampleOffset: baselineRun.canonicalMetric.sampleOffset, zeroOffset: baselineRun.canonicalMetric.zeroOffset, reason: baselineRun.qualificationReasons } : null,
  jiaNavigationLoss: jiaRun?.navigationLoss ?? null,
  legacyBaseline: { recordId: legacy.recordId, recordedOffset: legacy.recordedOffset ?? legacy.recordedOffset, value: 0.02328, sources: legacy.attributedSources },
  fatal,
};
writeFileSync(path.join(EVID, 'manifest.json'), JSON.stringify(manifest, null, 2));
writeFileSync(path.join(EVID, 'matrix-summary.json'), JSON.stringify({ summary, baselineRepro: manifest.baselineRepro, jia: jiaRun ? { runId: jiaRun.runId, qualified: jiaRun.qualified, loss: jiaRun.navigationLoss } : null }, null, 2));

console.log('\n=== MATRIX SUMMARY ===');
console.log(JSON.stringify(summary, null, 2));
console.log('fatal:', fatal.length);
if (fatal.length || !summary.allQualified) process.exitCode = 2;
