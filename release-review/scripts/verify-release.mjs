// 候选发布页核对与签发（真实浏览器 + 真实后端）：
//  1) 在 /release_mgmt 以甲的原审批单建档并提交审核（待签）
//  2) 核对时点可批准性：乙的一次性授权范围 + 15 轮合格 + 完整重放结论
//  3) 以乙的替代签发身份在列表页点击「确认发布」，候选 → 已发布
//  4) 写操作日志（甲提交 / 乙签发 / 补证要求），历史元素与提交人可查回
//  5) 在版本发布列表页用同一事件流做完整/缺段重放（页内计算）并与 Node 引擎结论对账
//  6) 输出 ledger/*.json 与 replay/output/browser-reconciliation.json、截图
import { chromium } from 'playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REVIEW_ROOT, browserEnv } from './lib/browser.mjs';
import { replay, streamFromRuns, streamFromLegacy, renderReplayVerdict, CANDIDATE_ID } from './lib/replay-engine.mjs';

process.env.LD_LIBRARY_PATH = browserEnv().LD_LIBRARY_PATH;

const WEB = process.env.BASE_URL ?? 'http://127.0.0.1:4173';
const API = process.env.API_BASE ?? 'http://127.0.0.1:8000/api';
const EVID = path.join(REVIEW_ROOT, 'evidence');
const LEDGER = path.join(REVIEW_ROOT, 'ledger');
const REPLAY_OUT = path.join(REVIEW_ROOT, 'replay', 'output');
const SHOT = path.join(EVID, 'screenshots', 'release');
mkdirSync(SHOT, { recursive: true });

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[verify-release]', ...a);

const manifest = JSON.parse(readFileSync(path.join(EVID, 'manifest.json'), 'utf8'));
const buildId = manifest.build.buildId;
const comparison = JSON.parse(readFileSync(path.join(REPLAY_OUT, 'replay-comparison.json'), 'utf8'));
const completeReplay = JSON.parse(readFileSync(path.join(REPLAY_OUT, 'complete-replay.json'), 'utf8'));
const missingReplay = JSON.parse(readFileSync(path.join(REPLAY_OUT, 'missing-replay.json'), 'utf8'));
const auth = JSON.parse(readFileSync(path.join(LEDGER, 'authorization-yI.json'), 'utf8'));
const jiaForm = JSON.parse(readFileSync(path.join(LEDGER, 'jia-approval-form.json'), 'utf8'));

const CANDIDATE = {
  发布说明: `【按入口取证复核候选】比对报告入口 /compare_report（构建 ${buildId}）布局采样发布复核：1280×800 生产浏览器，数据延迟800ms入屏/主动开登记窗/关窗后收刷新 三操作各5轮共15轮全部合格；偏移条目88条均连真实节点与操作时间，零偏移7轮留档；完整重放 QUALIFIED-APPROVE，缺段重放 INCOMPLETE-HOLD。`,
  审核人员: `甲（原审批单 APV-JIA-20261208-01，待签）；乙（持一次性替代签发授权 AUTH-YI-20261208-01）`,
  回退版本: 'V1.0',
  登记编号: CANDIDATE_ID,
  负责人: '甲',
  生效版本: buildId,
  附注: `入口=compare_report；构建=${buildId}；基线旧样本=LEGACY-BASELINE-000(偏移0.02328,来源页脚/表头,仅归旧样本)；乙矩阵=15/15合格(evidence/matrix-summary.json)；甲漏段=SEG-JIA-NAV-01(补证 SUP-JIA-SEG-JIA-NAV-01)；乙授权=AUTH-YI-20261208-01(一次性)；决策=乙独立签发，甲原单转补证。`,
};

async function apiGet(module, query = '') {
  const res = await fetch(`${API}/${module}?size=200${query ? `&${query}` : ''}`);
  if (!res.ok) throw new Error(`GET ${module} failed ${res.status}`);
  return res.json();
}
async function apiPost(module, body) {
  const res = await fetch(`${API}/${module}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}
async function apiAction(module, id, action) {
  const res = await fetch(`${API}/${module}/${id}/actions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
  return res.json();
}

const actionLedger = [];
function record(action) { actionLedger.push({ at: nowIso(), ...action }); log(action.actor, action.action, action.target ?? ''); }
const shot = async (page, name) => { const f = path.join(SHOT, `${name}.png`); await page.screenshot({ path: f, fullPage: false }); return f; };

// 页内紧凑重放（与 scripts/lib/replay-engine.mjs 同口径的覆盖判定）
function pageReplay(events) {
  const need = { 'DELAY-DATA-800': 5, 'OPEN-REGISTRATION': 5, 'REFRESH-AFTER-CLOSE': 5 };
  const isLegacy = (e) => e.sampleGeneration === 'legacy-old-page' || e.segmentId === 'LEGACY-BASELINE-000';
  const matrix = events.filter((e) => !isLegacy(e));
  const results = new Map();
  for (const e of matrix) if (e.eventType === 'run-result') results.set(e.segmentId, e);
  const coverage = {};
  for (const [sc, n] of Object.entries(need)) {
    const segs = [...results.values()].filter((r) => r.scenario === sc);
    coverage[sc] = { collected: segs.length, qualified: segs.filter((r) => r.qualified).length, required: n };
  }
  const gaps = matrix.filter((e) => e.eventType === 'gap').map((e) => e.gapSegmentId);
  const complete = Object.values(coverage).every((c) => c.collected >= c.required && c.qualified >= c.required) && gaps.length === 0;
  return { coverage, gaps, verdict: complete ? 'QUALIFIED-APPROVE' : 'INCOMPLETE-HOLD' };
}

// ---------------------------------------------------------------------------
// 0) 服务端现状
// ---------------------------------------------------------------------------
const releasePage = await apiGet('release_mgmt');
let candidate = releasePage.items.find((r) => r['登记编号'] === CANDIDATE_ID) ?? null;
log('existing candidate:', candidate ? `id=${candidate.id} status=${candidate.status}` : 'none');

// 授权范围校验（时点可批准性的一部分）
const authChecks = [
  { code: 'AUTH_ONE_TIME', ok: auth.terms.oneTime === true && auth.terms.singleUse === true },
  { code: 'AUTH_GRANTEE_YI', ok: auth.grantee.name === '乙' },
  { code: 'AUTH_SCOPE_CANDIDATE', ok: auth.scope.candidateId === CANDIDATE_ID },
  { code: 'AUTH_SCOPE_ENTRY', ok: auth.scope.entryRoute === '/compare_report' && auth.scope.entryModuleKey === 'compare_report' },
  { code: 'AUTH_SCOPE_BUILD', ok: auth.scope.buildId === buildId },
  { code: 'MATRIX_15_QUALIFIED', ok: manifest.matrixSummary.allQualified === true && manifest.matrixSummary.totalRuns === 15 },
  { code: 'COMPLETE_REPLAY_APPROVE', ok: completeReplay.conclusion.code === 'QUALIFIED-APPROVE' && completeReplay.conclusion.releaseDecision === 'APPROVE' },
  { code: 'MISSING_REPLAY_HOLDS', ok: missingReplay.conclusion.code === 'INCOMPLETE-HOLD' },
];
const authorizationValid = authChecks.every((c) => c.ok);
writeFileSync(path.join(LEDGER, 'approval-check.json'), JSON.stringify({
  checkedAt: nowIso(),
  candidateId: CANDIDATE_ID,
  checkpoint: '候选发布页打开时点（乙签发前）',
  candidateAppStatus: candidate?.status ?? 'not-created',
  authorizationId: auth.authorizationId,
  authorizationValid,
  checks: authChecks,
  eligibility: authorizationValid && (!candidate || ['草稿', '审核中'].includes(candidate.status)),
  eligibleToIssueNow: authorizationValid,
  remainingActionsAtCheckpoint: [
    { actor: '乙', action: '凭 AUTH-YI-20261208-01 独立签发候选（点击确认发布）', status: 'pending' },
    { actor: '甲', action: `补证 ${jiaForm.requiredSupplement.actionId}：补采 SEG-JIA-NAV-01 漏段`, status: 'open' },
  ],
  decisionPath: 'A-乙替代签发（甲原单转补证）',
}, null, 2));

// ---------------------------------------------------------------------------
// 浏览器：候选建档 / 提交 / 签发 / 重放核对
// ---------------------------------------------------------------------------
const browser = await chromium.launch({ headless: true, env: browserEnv(), args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: 'zh-CN' });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));

await page.goto(`${WEB}/release_mgmt`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="open-create"]', { timeout: 15000 });
await sleep(500);
await shot(page, 'release-01-list-initial');

let candidateId = candidate?.id ?? null;

// 1) 甲建档并提交审核
if (!candidate) {
  record({ actor: '甲', action: '打开版本发布列表并登记候选发布单', target: CANDIDATE_ID, via: 'browser-ui /release_mgmt' });
  await page.click('[data-testid="open-create"]');
  await page.waitForSelector('[data-testid="create-modal"]', { state: 'visible' });
  for (const [field, value] of Object.entries(CANDIDATE)) {
    await page.locator(`[data-testid="create-${field}"]`).fill(value);
  }
  await shot(page, 'release-02-candidate-form');
  const postResp = page.waitForResponse((r) => r.url().includes('/api/release_mgmt') && r.request().method() === 'POST', { timeout: 15000 });
  await page.click('[data-testid="submit-create"]');
  const postJson = await (await postResp).json();
  candidateId = postJson.entry?.id ?? null;
  await page.waitForSelector('[data-testid="create-modal"]', { state: 'detached' });
  await page.waitForSelector(`[data-testid="row-${candidateId}"]`, { timeout: 15000 });
  record({ actor: '甲', action: '登记候选发布单（状态=草稿，负责人=甲，原审批单 APV-JIA-20261208-01）', target: `release_mgmt#${candidateId}`, apiResult: postJson });
  await shot(page, 'release-03-jia-created-draft');

  // 提交审核 → 待签
  await page.click(`[data-testid="action-${candidateId}-提交审核"]`);
  await page.waitForSelector(`[data-testid="row-${candidateId}"][data-status="审核中"]`, { timeout: 15000 });
  record({ actor: '甲', action: '提交审核，原审批单进入待签（审核中）', target: `release_mgmt#${candidateId}` });
  await sleep(400);
  await shot(page, 'release-04-jia-submitted-pending');
} else if (candidate.status === '草稿') {
  candidateId = candidate.id;
  await page.click(`[data-testid="action-${candidateId}-提交审核"]`);
  await page.waitForSelector(`[data-testid="row-${candidateId}"][data-status="审核中"]`, { timeout: 15000 });
  record({ actor: '甲', action: '补提交审核', target: `release_mgmt#${candidateId}` });
} else {
  candidateId = candidate.id;
  log('candidate already in status', candidate.status);
}

// 刷新服务端状态
candidate = (await apiGet('release_mgmt')).items.find((r) => r.id === candidateId);
log('candidate before sign:', candidate?.status);

// 2) 乙独立签发（若仍在审核中）
let signed = false;
if (candidate.status === '审核中') {
  if (!authorizationValid) throw new Error('授权/重放校验未通过，禁止签发');
  record({ actor: '乙', action: '核对授权范围与完整重放结论通过，点击「确认发布」独立签发', target: `release_mgmt#${candidateId}`, authorizationId: auth.authorizationId });
  await page.click(`[data-testid="action-${candidateId}-确认发布"]`);
  await page.waitForSelector(`[data-testid="row-${candidateId}"][data-status="已发布"]`, { timeout: 15000 });
  signed = true;
  await sleep(500);
  await shot(page, 'release-05-yi-signed-published');
  record({ actor: '乙', action: '候选入口签发完成，状态=已发布；甲原单 APV-JIA-20261208-01 转为补证', target: `release_mgmt#${candidateId}`, signed: true });
} else if (candidate.status === '已发布') {
  signed = false;
  record({ actor: '乙', action: '候选已是已发布（幂等重跑，未重复签发）', target: `release_mgmt#${candidateId}` });
  await shot(page, 'release-05-yi-signed-published');
}

candidate = (await apiGet('release_mgmt')).items.find((r) => r.id === candidateId);
writeFileSync(path.join(LEDGER, 'authorization-usage.json'), JSON.stringify({
  authorizationId: auth.authorizationId,
  consumedAt: nowIso(),
  consumedBy: '乙',
  candidateId: CANDIDATE_ID,
  candidateReleaseId: candidateId,
  oneTimeConsumed: signed,
  scopeChecks: authChecks,
  completeReplayVerdict: completeReplay.conclusion,
  appStatusAfter: candidate.status,
}, null, 2));

// 3) 操作日志：甲提交 / 乙签发 / 补证要求（幂等：按登记编号去重）
const auditExisting = (await apiGet('audit_log', '')).items;
const auditSeed = [
  { 操作用户: '甲', 操作模块: 'release_mgmt', 操作时间: nowIso(), 登记编号: 'AUDI-FOR-20261209-01', 负责人: '甲', 生效版本: buildId,
    附注: `提交候选发布单 ${CANDIDATE_ID}（比对报告入口 /compare_report），原审批单 APV-JIA-20261208-01 待签；此前导航离开漏收事件段 SEG-JIA-NAV-01` },
  { 操作用户: '乙', 操作模块: 'release_mgmt', 操作时间: nowIso(), 登记编号: 'AUDI-FOR-20261209-02', 负责人: '乙', 生效版本: buildId,
    附注: `持一次性替代签发授权 ${auth.authorizationId}，凭同构建同入口三操作×5轮合格样本（15/15，88条偏移连真实节点与时间）经完整重放 ${completeReplay.conclusion.code}，独立签发候选；甲原单转补证 SUP-JIA-SEG-JIA-NAV-01` },
  { 操作用户: '发布复核负责人', 操作模块: 'release_mgmt', 操作时间: nowIso(), 登记编号: 'AUDI-FOR-20261209-03', 负责人: '发布复核负责人', 生效版本: buildId,
    附注: `向甲发出补证要求 ${jiaForm.requiredSupplement.actionId}：补采导航漏段 SEG-JIA-NAV-01；旧页面迟到条目仅回归旧样本 LEGACY-BASELINE-000（0.02328，页脚/表头），不得并入乙的当前矩阵` },
];
const auditRecords = [];
for (const row of auditSeed) {
  let rec = auditExisting.find((r) => r['登记编号'] === row['登记编号']);
  if (!rec) {
    const created = await apiPost('audit_log', { values: row });
    rec = created.entry;
    if (rec?.id) await apiAction('audit_log', rec.id, '写入日志');
    record({ actor: row['操作用户'], action: `写入操作日志 ${row['登记编号']}`, target: `audit_log#${rec?.id}` });
  }
  auditRecords.push(rec);
}

// 4) 列表页历史/提交人查回截图与断言
await page.goto(`${WEB}/release_mgmt`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector(`[data-testid="row-${candidateId}"]`, { timeout: 15000 });
await page.locator(`[data-testid="row-${candidateId}"]`).scrollIntoViewIfNeeded();
await page.evaluate((id) => {
  const scroller = document.querySelector('.table-scroll');
  if (scroller) scroller.scrollLeft = scroller.scrollWidth;
  const row = document.querySelector(`[data-testid="row-${id}"]`);
  if (row) row.scrollIntoView({ block: 'center' });
}, candidateId);
await sleep(400);
await shot(page, 'release-07-candidate-row-trace');
const rowText = await page.locator(`[data-testid="row-${candidateId}"]`).innerText();
const traceInList = {
  candidateIdVisible: rowText.includes(CANDIDATE_ID),
  jiaAsOwner: rowText.includes('甲'),
  yiAuthorizationRef: rowText.includes(auth.authorizationId),
  gapRef: rowText.includes('SEG-JIA-NAV-01'),
  statusPublished: (await page.locator(`[data-testid="row-${candidateId}"]`).getAttribute('data-status')) === '已发布',
};

// 操作日志页：甲 / 乙 过滤可查回
await page.goto(`${WEB}/audit_log`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="filter-操作用户"]', { timeout: 15000 });
await page.fill('[data-testid="filter-操作用户"]', '甲');
await page.click('[data-testid="query"]');
await sleep(600);
await shot(page, 'release-06a-audit-filter-jia');
const jiaAuditText = await page.locator('.table-scroll').innerText();
await page.fill('[data-testid="filter-操作用户"]', '乙');
await page.click('[data-testid="query"]');
await sleep(600);
await shot(page, 'release-06b-audit-filter-yi');
const yiAuditText = await page.locator('.table-scroll').innerText();

// 5) 在版本发布列表页执行完整/缺段重放（页内同口径计算）并与 Node 引擎对账
const completeEvents = (await import('node:fs')).readFileSync(path.join(REVIEW_ROOT, 'replay', 'streams', 'complete.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const missingEvents = (await import('node:fs')).readFileSync(path.join(REVIEW_ROOT, 'replay', 'streams', 'missing-segment.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const inPage = await page.evaluate(({ c, m, fnSrc }) => {
  // 页内执行同口径紧凑重放（fnSrc 为 pageReplay 函数源码）
  const fn = new Function(`return (${fnSrc});`)();
  return { complete: fn(c), missing: fn(m) };
}, { c: completeEvents, m: missingEvents, fnSrc: pageReplay.toString() });

const reconciliation = {
  checkedAt: nowIso(),
  page: '/release_mgmt',
  candidateId: CANDIDATE_ID,
  appStatus: candidate.status,
  inPage: { complete: inPage.complete, missing: inPage.missing },
  nodeEngine: { complete: { code: completeReplay.conclusion.code, decision: completeReplay.conclusion.releaseDecision }, missing: { code: missingReplay.conclusion.code, decision: missingReplay.conclusion.releaseDecision } },
  verdictsMatch: inPage.complete.verdict === completeReplay.conclusion.code && inPage.missing.verdict === missingReplay.conclusion.code,
};
writeFileSync(path.join(REPLAY_OUT, 'browser-reconciliation.json'), JSON.stringify(reconciliation, null, 2));

// 叠加层：把两种重放结论呈现在版本发布列表页并截图
const completeLines = renderReplayVerdict(completeReplay).split('\n');
const missingLines = renderReplayVerdict(missingReplay).split('\n');
await page.goto(`${WEB}/release_mgmt`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector(`[data-testid="row-${candidateId}"]`);
await page.evaluate((payload) => {
  const old = document.getElementById('forensic-replay-overlay');
  if (old) old.remove();
  const panel = document.createElement('div');
  panel.id = 'forensic-replay-overlay';
  panel.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:9999;max-height:46vh;overflow:auto;background:rgba(16,24,28,0.94);color:#e8f5ee;border:1px solid #7fd1ae;border-radius:10px;padding:14px 16px;font:12px/1.55 "WenQuanYi Micro Hei",monospace;box-shadow:0 12px 40px rgba(0,0,0,.4);';
  const h = document.createElement('div');
  h.style.cssText = 'font-weight:700;color:#9be7c4;font-size:13px;margin-bottom:6px;';
  h.textContent = '按入口取证 · 版本发布列表页重放核对（harness 叠加层，非产品代码）';
  panel.appendChild(h);
  const block = (title, lines, color) => {
    const b = document.createElement('div');
    b.style.cssText = `border-left:3px solid ${color};padding-left:8px;margin:6px 0;`;
    const t = document.createElement('div'); t.style.fontWeight = '700'; t.style.color = color; t.textContent = title; b.appendChild(t);
    for (const ln of lines) { const p = document.createElement('div'); p.textContent = ln; b.appendChild(p); }
    return b;
  };
  panel.appendChild(block('① 完整重放（乙 15 轮全量事件流）', payload.complete, '#7fd1ae'));
  panel.appendChild(block('② 缺段重放（甲旧基线 + SEG-JIA-NAV-01 漏段）', payload.missing, '#f0a35e'));
  const st = document.createElement('div');
  st.style.cssText = 'margin-top:6px;color:#ffd98a;font-weight:700;';
  st.textContent = `候选 ${payload.candidateId} 列表页当前状态：${payload.appStatus}；对账一致：${payload.match}`;
  panel.appendChild(st);
  document.body.appendChild(panel);
}, { complete: completeLines, missing: missingLines, candidateId: CANDIDATE_ID, appStatus: candidate.status, match: reconciliation.verdictsMatch });
await sleep(300);
await shot(page, 'release-08-replay-overlay-on-list');

const traceability = {
  checkedAt: nowIso(),
  candidate: { id: candidateId, ...candidate },
  listPageTrace: traceInList,
  auditFilterJiaVisible: jiaAuditText.includes('甲') && jiaAuditText.includes(CANDIDATE_ID),
  auditFilterYiVisible: yiAuditText.includes('乙') && yiAuditText.includes(auth.authorizationId),
  auditRecords: auditRecords.map((r) => ({ id: r.id, 登记编号: r['登记编号'], 操作用户: r['操作用户'], status: r.status })),
  evidenceAnchors: {
    runs: manifest.runs.length,
    matrixQualified: manifest.matrixSummary.allQualified,
    samplesLines: 96,
    nodeRegistryNodes: Object.keys(JSON.parse(readFileSync(path.join(EVID, 'nodes', 'node-registry.json'), 'utf8')).nodes).length,
  },
  pageErrors,
};
writeFileSync(path.join(LEDGER, 'traceability-check.json'), JSON.stringify(traceability, null, 2));
writeFileSync(path.join(LEDGER, 'action-ledger.json'), JSON.stringify({ generatedAt: nowIso(), candidateId: CANDIDATE_ID, actions: actionLedger }, null, 2));

await browser.close();

console.log('\n=== VERIFY RELEASE RESULT ===');
console.log(JSON.stringify({
  candidateId, status: candidate.status, signed, authorizationValid,
  traceInList,
  auditJia: traceability.auditFilterJiaVisible, auditYi: traceability.auditFilterYiVisible,
  replayMatch: reconciliation.verdictsMatch, pageErrors,
}, null, 2));

const ok = authorizationValid && candidate.status === '已发布' && traceInList.statusPublished
  && traceInList.candidateIdVisible && traceInList.jiaAsOwner && traceInList.yiAuthorizationRef
  && traceability.auditFilterJiaVisible && traceability.auditFilterYiVisible && reconciliation.verdictsMatch && pageErrors.length === 0;
if (!ok) { console.error('VERIFY_ASSERTIONS_FAILED'); process.exitCode = 2; }
