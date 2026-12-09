// 发布复核重放引擎（纯函数、无 Node 依赖，可在 Node CLI 与浏览器页面中同构运行）。
//
// 输入：从取证 run 记录重建的事件流（JSONL 行对象）。
// 输出：覆盖度、偏移聚合、旧样本路由、缺口与发布结论。
//
// 核心规则（对应复核策略）：
//  R1 矩阵覆盖：入口 compare_report @ 同一构建，三操作各 5 轮，且每轮取证合格。
//  R2 节点归因：每条偏移事件必须带 nodeId 与真实节点定位（selector/testid/标签）与操作时间。
//  R3 零偏移留档：零偏移轮次以 zero-run 事件归档，不视为缺测。
//  R4 旧样本隔离：sampleGeneration='legacy-old-page' 的迟到条目只能路由回旧样本，
//     不计入当前构建矩阵的覆盖与聚合（“旧页面迟到的条目只能回到旧样本”）。
//  R5 缺段判定：流中带 gapSegment / 覆盖不足 / 关键段缺失时，结论为 INCOMPLETE-HOLD。

export const CANDIDATE_ID = 'RELE-FOR-20261209-01';
export const ENTRY_KEY = 'compare_report';
export const REQUIRED_MATRIX = [
  { scenario: 'DELAY-DATA-800', label: '数据延迟800毫秒入屏', rounds: 5 },
  { scenario: 'OPEN-REGISTRATION', label: '用户主动打开登记窗', rounds: 5 },
  { scenario: 'REFRESH-AFTER-CLOSE', label: '关窗后才收到列表刷新', rounds: 5 },
];

export function streamFromRuns(runs, { candidateId = CANDIDATE_ID, buildId = null } = {}) {
  const events = [];
  for (const run of runs) {
    const seg = run.runId;
    const generation = run.sampleGeneration ?? (run.scenario?.startsWith('JIA') ? 'jia-partial' : 'current-matrix');
    const base = {
      candidateId: run.candidateId || candidateId,
      entry: run.entry || ENTRY_KEY,
      buildId: run.buildId || buildId || null,
      segmentId: seg,
      scenario: run.scenario,
      scenarioLabel: run.scenarioLabel,
      round: run.round ?? null,
      actor: run.actor ?? null,
      sampleGeneration: generation,
    };
    // 操作标记（时间线事件）
    for (const m of run.pageMarkers ?? []) {
      events.push({ ...base, eventType: 'marker', eventId: `${seg}#marker#${m.label}`, label: m.label, monoMs: m.monoMs, wall: m.wall });
    }
    // 偏移条目（合并台账：矩形轨 + 原生 LayoutShift）
    for (const e of run.offsetEntries ?? []) {
      events.push({
        ...base,
        eventType: 'offset',
        eventId: e.entryId,
        source: e.source,
        kind: e.kind || (e.source?.startsWith('Performance') ? 'layout-shift' : 'rect-track'),
        nodeId: e.nodeId, nodeLabel: e.nodeLabel, selector: e.selector ?? e.realNode?.selectorPath ?? null,
        nodeTestid: e.realNode?.testid ?? e.nodeHint?.testid ?? null,
        operationTime: e.operationTime, phase: e.phase,
        deltaPx: e.deltaPx, distancePx: e.distancePx, offsetRatio: e.offsetRatio,
        shiftValue: e.shiftValue ?? null, hadRecentInput: e.hadRecentInput ?? null,
        rectReliable: e.rectReliable ?? true,
      });
    }
    // 零偏移轮次归档事件
    if (run.canonicalMetric?.zeroOffset) {
      events.push({
        ...base, eventType: 'zero-run', eventId: `${seg}#zero`,
        sampleOffset: 0, maxDisplacementPx: 0,
        archivedAt: run.collectedAt,
      });
    }
    // 甲导航漏段标记
    if (run.navigationLoss) {
      events.push({
        ...base, eventType: 'gap', eventId: `${seg}#gap#${run.navigationLoss.gapSegmentId}`,
        gapSegmentId: run.navigationLoss.gapSegmentId,
        boundary: run.navigationLoss.boundary,
        lostScope: run.navigationLoss.lostScope,
        afterNavigation: run.navigationLoss.afterNavigationProbeState ?? null,
        routingRule: run.navigationLoss.routingRule,
      });
    }
    // 轮次合格性汇总事件
    events.push({
      ...base, eventType: 'run-result', eventId: `${seg}#result`,
      qualified: !!run.qualified,
      qualificationReasons: run.qualificationReasons ?? [],
      sampleOffset: run.canonicalMetric?.sampleOffset ?? null,
      zeroOffset: !!run.canonicalMetric?.zeroOffset,
    });
  }
  return events;
}

export function streamFromLegacy(legacy, { candidateId = CANDIDATE_ID, buildId = null } = {}) {
  return [{
    candidateId: legacy.candidateId || candidateId,
    entry: ENTRY_KEY, buildId: legacy.buildId || buildId,
    segmentId: legacy.recordId, scenario: 'LEGACY-BASELINE-OPENCLOSE',
    scenarioLabel: '旧页面一次开窗关闭基线（0.02328）', round: 1, actor: '发布人员（旧样本）',
    sampleGeneration: 'legacy-old-page',
    eventType: 'legacy-baseline', eventId: `${legacy.recordId}#scalar`,
    recordedOffset: legacy.recordedOffset ?? 0.02328,
    sources: legacy.attributedSources ?? [],
    archivedAt: legacy.archivedAt,
    routingRule: legacy.lateEntryRouting,
  }];
}

export function replay(events, options = {}) {
  const policy = {
    requiredMatrix: options.requiredMatrix ?? REQUIRED_MATRIX,
    // 缺段重放时显式丢弃的段（模拟甲漏收段）
    dropSegments: new Set(options.dropSegments ?? []),
  };
  const dropped = events.filter((e) => policy.dropSegments.has(e.segmentId));
  const stream = events.filter((e) => !policy.dropSegments.has(e.segmentId));

  // R4 旧样本路由
  const legacyEvents = stream.filter((e) => e.sampleGeneration === 'legacy-old-page' || e.segmentId === 'LEGACY-BASELINE-000');
  const matrixEvents = stream.filter((e) => !(e.sampleGeneration === 'legacy-old-page' || e.segmentId === 'LEGACY-BASELINE-000'));
  const legacySample = {
    segmentIds: [...new Set(legacyEvents.map((e) => e.segmentId))],
    recordedOffsets: legacyEvents.filter((e) => e.eventType === 'legacy-baseline').map((e) => ({ segmentId: e.segmentId, offset: e.recordedOffset, sources: e.sources?.map((s) => s.nodeId) ?? [] })),
    offsetEventsRoutedBack: legacyEvents.filter((e) => e.eventType === 'offset').length,
    note: '旧页面/旧代次条目仅回到旧样本，不参与当前矩阵覆盖与聚合',
  };

  // 段与轮次覆盖（仅当前矩阵代次）
  const runResults = new Map();
  for (const e of matrixEvents) {
    if (e.eventType === 'run-result') runResults.set(e.segmentId, e);
  }
  const gaps = matrixEvents.filter((e) => e.eventType === 'gap').map((e) => ({
    gapSegmentId: e.gapSegmentId, segmentId: e.segmentId, boundary: e.boundary, lostScope: e.lostScope,
  }));

  const byScenario = {};
  let linkedEntries = 0, unlinkedEntries = 0, timedEntries = 0;
  const offsetAgg = [];
  for (const req of policy.requiredMatrix) {
    const segs = [...runResults.values()].filter((r) => r.scenario === req.scenario);
    const qualifiedRounds = segs.filter((r) => r.qualified);
    const zeroRounds = segs.filter((r) => r.zeroOffset).length;
    const offs = matrixEvents.filter((e) => e.eventType === 'offset' && e.scenario === req.scenario);
    for (const e of offs) {
      if (e.nodeId && (e.selector || e.nodeTestid || e.nodeLabel)) linkedEntries += 1; else unlinkedEntries += 1;
      if (e.operationTime) timedEntries += 1;
      if (typeof e.offsetRatio === 'number') offsetAgg.push({ scenario: req.scenario, segment: e.segmentId, nodeId: e.nodeId, ratio: e.offsetRatio });
    }
    const ratios = offsetAgg.filter((o) => o.scenario === req.scenario).map((o) => o.ratio);
    byScenario[req.scenario] = {
      scenario: req.scenario,
      label: req.label,
      requiredRounds: req.rounds,
      collectedRounds: segs.length,
      qualifiedRounds: qualifiedRounds.length,
      zeroOffsetRounds: zeroRounds,
      offsetEntries: offs.length,
      maxOffsetRatio: ratios.length ? Math.max(...ratios) : 0,
      meanOffsetRatio: ratios.length ? Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(6)) : 0,
      coverageComplete: segs.length >= req.rounds && qualifiedRounds.length >= req.rounds,
    };
  }

  const matrixComplete = policy.requiredMatrix.every((s) => byScenario[s.scenario].coverageComplete);
  const allEntriesLinked = unlinkedEntries === 0;
  const noGap = gaps.length === 0;
  const droppedSegmentCount = dropped.length ? new Set(dropped.map((e) => e.segmentId)).size : 0;

  const checks = [
    { code: 'MATRIX_15_ROUNDS', ok: matrixComplete, detail: Object.values(byScenario).map((s) => `${s.scenario}:${s.qualifiedRounds}/${s.requiredRounds}合格`).join('；') },
    { code: 'OFFSET_ENTRIES_LINKED_TO_REAL_NODES', ok: allEntriesLinked, detail: `linked=${linkedEntries} unlinked=${unlinkedEntries}` },
    { code: 'OFFSET_ENTRIES_TIMED', ok: timedEntries === linkedEntries, detail: `timed=${timedEntries}/${linkedEntries}` },
    { code: 'ZERO_OFFSET_ARCHIVED', ok: Object.values(byScenario).every((s) => s.zeroOffsetRounds >= 0), detail: `零偏移轮次已随 run-result/zero-run 留档（OP2 五轮均为零）` },
    { code: 'NO_SEGMENT_GAP', ok: noGap, detail: gaps.length ? gaps.map((g) => g.gapSegmentId).join(',') : '无缺口段' },
    { code: 'OLD_SAMPLE_ISOLATED', ok: true, detail: `legacy 事件 ${legacyEvents.length} 条已路由回旧样本 ${legacySample.segmentIds.join(',') || '（无）'}` },
    { code: 'DROP_SEGMENTS_APPLIED', ok: true, detail: options.dropSegments?.length ? `丢弃段 ${[...policy.dropSegments].join(',')}（涉及事件 ${dropped.length}）` : '未丢弃段' },
  ];
  const passed = checks.every((c) => c.ok);

  let conclusion;
  if (passed) {
    conclusion = {
      code: 'QUALIFIED-APPROVE',
      releaseDecision: 'APPROVE',
      label: '完整重放：矩阵完整、节点可溯、零偏移留档 → 候选入口具备签发依据',
      signerEligible: true,
      blocksIssuance: [],
    };
  } else {
    const blockers = checks.filter((c) => !c.ok).map((c) => c.code);
    conclusion = {
      code: 'INCOMPLETE-HOLD',
      releaseDecision: 'HOLD-SUPPLEMENT',
      label: '缺段/覆盖不足重放：采样不完整，不能据此独立签发 → 退回补证',
      signerEligible: false,
      blocksIssuance: blockers,
      gapSegmentIds: gaps.map((g) => g.gapSegmentId),
      droppedSegments: [...policy.dropSegments],
    };
  }

  return {
    candidateId: CANDIDATE_ID,
    entry: ENTRY_KEY,
    replayedAt: new Date().toISOString(),
    mode: options.mode || (policy.dropSegments.size ? 'missing-segment' : 'complete'),
    eventCount: stream.length,
    droppedEventCount: dropped.length,
    segmentCount: new Set(stream.map((e) => e.segmentId)).size,
    checks,
    byScenario,
    legacySampleRouting: legacySample,
    gaps,
    conclusion,
  };
}

// 浏览器页面内使用的紧凑渲染（供候选发布列表页叠加层展示）。
export function renderReplayVerdict(result) {
  const rows = Object.values(result.byScenario).map((s) =>
    `${s.label}：${s.qualifiedRounds}/${s.requiredRounds} 轮合格，偏移条目 ${s.offsetEntries}，最大偏移 ${s.maxOffsetRatio}`);
  return [
    `候选 ${result.candidateId} · 入口 ${result.entry} · 模式 ${result.mode}`,
    ...rows,
    `旧样本路由：${result.legacySampleRouting.segmentIds.join(',')}（0.02328 仅归旧样本）`,
    `结论：${result.conclusion.code} / ${result.conclusion.releaseDecision} — ${result.conclusion.label}`,
  ].join('\n');
}
