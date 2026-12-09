// 重放核对 CLI：
//   node scripts/replay.mjs
// 读取 evidence/runs/*.json 与 legacy-baseline.json，生成：
//   replay/streams/candidate-events.jsonl   同一候选的全量事件流
//   replay/streams/complete.jsonl           乙：三操作×5 完整流
//   replay/streams/missing-segment.jsonl    甲：旧基线 + 导航漏段残缺流
//   replay/output/complete-replay.json      完整重放结论
//   replay/output/missing-replay.json       缺段重放结论
//   replay/output/drop-one-segment.json     丢弃任一矩阵段的敏感性核对
//   replay/output/old-page-routing-check.json 旧页面迟到条目路由核对
//   replay/output/replay-comparison.json    同一候选两种重放结论对照
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { REVIEW_ROOT } from './lib/browser.mjs';
import { replay, streamFromRuns, streamFromLegacy, CANDIDATE_ID } from './lib/replay-engine.mjs';

const EVID = path.join(REVIEW_ROOT, 'evidence');
const STREAMS = path.join(REVIEW_ROOT, 'replay', 'streams');
const OUT = path.join(REVIEW_ROOT, 'replay', 'output');
mkdirSync(STREAMS, { recursive: true });
mkdirSync(OUT, { recursive: true });

const readRun = (id) => JSON.parse(readFileSync(path.join(EVID, 'runs', `${id}.json`), 'utf8'));
const legacy = JSON.parse(readFileSync(path.join(EVID, 'legacy-baseline.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(path.join(EVID, 'manifest.json'), 'utf8'));
const buildId = manifest.build.buildId;

const matrixRunIds = [
  ...Array.from({ length: 5 }, (_, i) => `RPT-OP1-R${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 5 }, (_, i) => `RPT-OP2-R${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 5 }, (_, i) => `RPT-OP3-R${String(i + 1).padStart(2, '0')}`),
];
const matrixRuns = matrixRunIds.map(readRun);
const jiaRun = readRun('JIA-NAV-001');
const baseRun = readRun('BASE-REPRO-001');

const writeJsonl = (file, events) => writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

// 1) 全量候选事件流（含基线复现、矩阵、甲漏段、旧基线）
const allEvents = [
  ...streamFromRuns([baseRun, jiaRun, ...matrixRuns], { buildId }),
  ...streamFromLegacy(legacy, { buildId }),
];
writeJsonl(path.join(STREAMS, 'candidate-events.jsonl'), allEvents);

// 2) 完整重放流：乙的 15 轮（同一构建、同一入口、三操作各五轮）
const completeEvents = streamFromRuns(matrixRuns, { buildId });
writeJsonl(path.join(STREAMS, 'complete.jsonl'), completeEvents);
const completeReplay = replay(completeEvents, { mode: 'complete' });
writeFileSync(path.join(OUT, 'complete-replay.json'), JSON.stringify(completeReplay, null, 2));

// 3) 缺段重放流：甲的原审批依据 = 旧页面 0.02328 基线 + 导航漏段的部分采集
const missingEvents = [
  ...streamFromLegacy(legacy, { buildId }),
  ...streamFromRuns([jiaRun], { buildId }),
];
writeJsonl(path.join(STREAMS, 'missing-segment.jsonl'), missingEvents);
const missingReplay = replay(missingEvents, { mode: 'missing-segment' });
writeFileSync(path.join(OUT, 'missing-replay.json'), JSON.stringify(missingReplay, null, 2));

// 4) 敏感性：从完整流丢弃一个矩阵段（模拟某轮段缺失）
const dropReplay = replay(completeEvents, { mode: 'drop-one-segment', dropSegments: ['RPT-OP3-R05'] });
writeFileSync(path.join(OUT, 'drop-one-segment.json'), JSON.stringify(dropReplay, null, 2));

// 5) 旧页面迟到条目路由核对：向完整流注入一条伪装成当前 OP1 偏移的“旧页面迟到条目”
const op1Before = completeReplay.byScenario['DELAY-DATA-800'].offsetEntries;
const lateOldEntry = {
  candidateId: CANDIDATE_ID, entry: 'compare_report', buildId: 'build-OLD-PAGE',
  segmentId: 'LEGACY-BASELINE-000-LATE', scenario: 'DELAY-DATA-800', scenarioLabel: '旧页面迟到条目',
  round: 1, actor: '发布人员（旧页面）', sampleGeneration: 'legacy-old-page',
  eventType: 'offset', eventId: 'LATE-OLD-ENTRY-001', source: 'old-page-buffered-flush', kind: 'layout-shift',
  nodeId: 'NODE-FOOTER-PAGE-FOOT', nodeLabel: '报告页页脚 footer.page-foot', selector: 'footer.page-foot',
  operationTime: '2026-12-08T16:20:00.000Z', phase: 'old-page-flush',
  deltaPx: { dx: 0, dy: 18.62 }, distancePx: 18.62, offsetRatio: 0.02328,
};
const routedReplay = replay([...completeEvents, lateOldEntry], { mode: 'routing-check' });
const op1After = routedReplay.byScenario['DELAY-DATA-800'].offsetEntries;
const routingCheck = {
  checkedAt: new Date().toISOString(),
  injectedLateOldEntry: { eventId: lateOldEntry.eventId, sampleGeneration: lateOldEntry.sampleGeneration, offsetRatio: lateOldEntry.offsetRatio },
  matrixOp1OffsetEntriesBefore: op1Before,
  matrixOp1OffsetEntriesAfter: op1After,
  matrixAggregateUnchanged: op1Before === op1After,
  lateEntryRoutedToLegacySample: routedReplay.legacySampleRouting.offsetEventsRoutedBack >= 1
    && routedReplay.legacySampleRouting.segmentIds.includes('LEGACY-BASELINE-000-LATE'),
  legacyRouting: routedReplay.legacySampleRouting,
  conclusion: routedReplay.conclusion.code,
  rule: '旧页面迟到的条目只能回到旧样本；不得改变当前构建矩阵的覆盖与聚合',
};
writeFileSync(path.join(OUT, 'old-page-routing-check.json'), JSON.stringify(routingCheck, null, 2));

// 6) 对照汇总
const comparison = {
  candidateId: CANDIDATE_ID,
  entry: 'compare_report',
  buildId,
  generatedAt: new Date().toISOString(),
  sameCandidate: true,
  complete: {
    stream: 'replay/streams/complete.jsonl',
    eventCount: completeReplay.eventCount,
    segmentCount: completeReplay.segmentCount,
    verdict: completeReplay.conclusion,
    scenarioCoverage: Object.fromEntries(Object.entries(completeReplay.byScenario).map(([k, v]) => [k, { collected: v.collectedRounds, qualified: v.qualifiedRounds, required: v.requiredRounds, zero: v.zeroOffsetRounds, offsetEntries: v.offsetEntries, maxOffset: v.maxOffsetRatio }])),
  },
  missingSegment: {
    stream: 'replay/streams/missing-segment.jsonl',
    eventCount: missingReplay.eventCount,
    segmentCount: missingReplay.segmentCount,
    verdict: missingReplay.conclusion,
    gaps: missingReplay.gaps,
    legacyRouting: missingReplay.legacySampleRouting,
  },
  dropOneSegment: { dropped: 'RPT-OP3-R05', verdict: dropReplay.conclusion, failedChecks: dropReplay.checks.filter((c) => !c.ok).map((c) => c.code) },
  oldPageRouting: { matrixAggregateUnchanged: routingCheck.matrixAggregateUnchanged, lateEntryRoutedToLegacySample: routingCheck.lateEntryRoutedToLegacySample },
  reconciliation: {
    appCandidateExpectedStatusAfterYiSign: '已发布',
    completeReplaySupportsIssuance: completeReplay.conclusion.releaseDecision === 'APPROVE',
    missingReplayBlocksSoloSign: missingReplay.conclusion.releaseDecision === 'HOLD-SUPPLEMENT',
    businessDecision: '乙凭完整合格矩阵与一次性替代签发授权独立签发候选；甲原审批单转为补证，甲仍负 SEG-JIA-NAV-01 补采动作',
  },
};
writeFileSync(path.join(OUT, 'replay-comparison.json'), JSON.stringify(comparison, null, 2));

console.log('complete:', completeReplay.conclusion.code, completeReplay.conclusion.releaseDecision,
  '| events', completeReplay.eventCount, '| checks', completeReplay.checks.every((c) => c.ok));
console.log('missing :', missingReplay.conclusion.code, missingReplay.conclusion.releaseDecision,
  '| blockers', missingReplay.conclusion.blocksIssuance.join(','));
console.log('drop-one:', dropReplay.conclusion.code, '| failed', dropReplay.checks.filter((c) => !c.ok).map((c) => c.code).join(','));
console.log('routing :', routingCheck.matrixAggregateUnchanged && routingCheck.lateEntryRoutedToLegacySample ? 'PASS 旧条目回到旧样本' : 'FAIL');
console.log('outputs -> replay/output/');
if (!completeReplay.checks.every((c) => c.ok)) process.exitCode = 2;
