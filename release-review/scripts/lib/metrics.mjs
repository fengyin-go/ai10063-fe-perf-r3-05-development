// 偏移指标与节点归因：把页面探针采集的原始矩形/布局偏移条目换算为
// 可审计的“偏移条目”和每轮样本指标。口径在复核策略中预先固定：
//   offset_ratio_v1 = max(各锚点节点在操作窗口内的最大位移欧氏距离) / 视口高度(800)
// 同时保留浏览器原生 LayoutShift CLS value 与逐节点位移，所有派生量均可回溯原始矩形。
import crypto from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const VIEWPORT_HEIGHT = 800;
export const VIEWPORT_WIDTH = 1280;

// 比对报告表的 9 个表头列（与 frontend/src/data/modules.ts compare_report.fields 对齐）。
export const REPORT_COLUMNS = [
  '原合同号', '新合同号', '差异摘要', '登记编号', '负责人', '生效版本', '附注', '当前状态', '可执行动作',
];

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export async function buildDistIdentity(distDir) {
  const files = [];
  async function walk(dir, prefix = '') {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) files.push({ rel, full });
    }
  }
  await walk(distDir);
  const parts = [];
  for (const f of files.sort((a, b) => a.rel.localeCompare(b.rel))) {
    const buf = await readFile(f.full);
    parts.push(`${f.rel}:${crypto.createHash('sha256').update(buf).digest('hex')}`);
  }
  const distHash = crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
  const assets = files.filter((f) => f.rel.startsWith('assets/')).map((f) => f.rel).sort();
  const indexHtml = await readFile(path.join(distDir, 'index.html'), 'utf8').catch(() => '');
  return {
    buildId: `build-${distHash.slice(0, 12)}`,
    distHashFull: distHash,
    assetFiles: assets,
    indexHtmlHash: sha256Text(indexHtml).slice(0, 16),
    fileCount: files.length,
  };
}

// 把探针里的真实 DOM 描述符映射到复核节点台账的稳定 nodeId。
export function canonicalNodeId(desc) {
  if (!desc) return { nodeId: 'NODE-NULL', canonical: false, label: '空节点' };
  const t = desc.testid || '';
  if (t === 'create-modal') return { nodeId: 'NODE-MODAL-BACKDROP', canonical: true, label: '登记窗遮罩 [data-testid=create-modal]' };
  if (desc.tag === 'div' && /modal\b/.test(desc.className || '') && /modal-backdrop/.test(desc.className || ''))
    return { nodeId: 'NODE-MODAL-BACKDROP', canonical: true, label: '登记窗遮罩 .modal-backdrop' };
  if (desc.tag === 'form' && /modal\b/.test(desc.className || ''))
    return { nodeId: 'NODE-MODAL-DIALOG', canonical: true, label: '登记窗表单 .modal' };
  if (t === 'open-create') return { nodeId: 'NODE-BTN-OPEN-CREATE', canonical: true, label: '打开登记窗按钮 [data-testid=open-create]' };
  if (t === 'submit-create') return { nodeId: 'NODE-BTN-SUBMIT-CREATE', canonical: true, label: '确认登记按钮 [data-testid=submit-create]' };
  const rowMatch = /^row-(\d+)$/.exec(t);
  if (rowMatch) return { nodeId: `NODE-ROW-${rowMatch[1]}`, canonical: true, label: `报告数据行 #${rowMatch[1]} [data-testid=row-${rowMatch[1]}]` };
  if (desc.tag === 'footer' || /page-foot/.test(desc.className || ''))
    return { nodeId: 'NODE-FOOTER-PAGE-FOOT', canonical: true, label: '报告页页脚 footer.page-foot（共 N 条记录）' };
  if (desc.tag === 'thead') return { nodeId: 'NODE-THEAD', canonical: true, label: '报告表头 thead' };
  if (desc.tag === 'th') {
    const idx = REPORT_COLUMNS.findIndex((c) => (desc.text || '').includes(c));
    const col = idx >= 0 ? REPORT_COLUMNS[idx] : (desc.text || '表头列').slice(0, 12);
    const i = idx >= 0 ? idx : -1;
    return { nodeId: `NODE-TH-${String(i).padStart(2, '0')}-${col}`, canonical: true, label: `表头列 th「${col}」` };
  }
  if (desc.tag === 'h2') return { nodeId: 'NODE-H2-TITLE', canonical: true, label: '报告标题 h2「比对报告」' };
  if (/page-head/.test(desc.className || '')) return { nodeId: 'NODE-PAGE-HEAD', canonical: true, label: '页头 header.page-head' };
  if (/stat-row/.test(desc.className || '')) return { nodeId: 'NODE-STAT-ROW', canonical: true, label: '统计卡行 .stat-row' };
  if (desc.tag === 'form' && /filter-bar/.test(desc.className || '')) return { nodeId: 'NODE-FILTER-BAR', canonical: true, label: '筛选栏 form.filter-bar' };
  if (/table-scroll/.test(desc.className || '')) return { nodeId: 'NODE-TABLE-SCROLL', canonical: true, label: '表格滚动容器 .table-scroll' };
  if (desc.tag === 'table' && /data-table/.test(desc.className || '')) return { nodeId: 'NODE-DATA-TABLE', canonical: true, label: '报告数据表 table.data-table' };
  if (desc.tag === 'section' && desc.testid === null && /page\b/.test(desc.className || ''))
    return { nodeId: 'NODE-ENTRY-ROOT', canonical: true, label: '报告入口根 section.page[data-module=compare_report]' };
  const slug = `${desc.tag || 'node'}-${t || (desc.className || '').split(/\s+/)[0] || 'x'}`.replace(/[^a-zA-Z0-9一-鿿-]/g, '_').slice(0, 48);
  return { nodeId: `NODE-OTHER-${slug}`, canonical: false, label: `未入台账节点 ${desc.tag || ''} ${desc.selectorPath || ''}`.slice(0, 120) };
}

const norm = (v) => Number((v / VIEWPORT_HEIGHT).toFixed(6));
const dist = (dx, dy) => Math.hypot(dx, dy);

// 依据探针序列计算一轮的偏移结果。
// referenceMarker：作为“操作前稳定基准”的标记名；窗口取该标记之后的全部采样。
export function finalizeRun({ runId, scenario, scenarioLabel, round, actor, probe, harnessTimeline, operationAssertions, requiredMarkers = ['op-reference', 'op-start', 'op-end'] }) {
  const markers = probe?.markers ?? [];
  const markerMono = (label) => {
    const m = markers.filter((x) => x.label === label).at(-1);
    return m ? m.monoMs : null;
  };
  const refMono = markerMono('op-reference') ?? (probe.samples[0]?.t ?? 0);

  // 参考帧：t <= refMono 的最后一帧。
  let refFrame = probe.samples[0] ?? null;
  for (const f of probe.samples) {
    if (f.t <= refMono + 1) refFrame = f;
    else break;
  }
  const laterFrames = probe.samples.filter((f) => f.t >= (refFrame?.t ?? 0) - 1);

  const nodeTracks = [];
  const pushTrack = (nodeId, label, refRect, getRect, hint = {}) => {
    if (!refRect) {
      nodeTracks.push({ nodeId, label, present: false, selector: hint.selector || null, nodeHint: hint.nodeHint || null,
        maxDeltaTopPx: 0, maxDeltaLeftPx: 0, maxDisplacementPx: 0, offsetRatio: 0, moved: false });
      return;
    }
    let maxDt = 0, maxDl = 0, peakT = refFrame?.t ?? 0;
    let peakTop = refRect.top ?? 0, peakLeft = refRect.left ?? 0;
    const refTop = refRect.top ?? 0, refLeft = refRect.left ?? 0;
    for (const f of laterFrames) {
      const r = getRect(f);
      if (!r) continue;
      const rTop = r.top ?? 0, rLeft = r.left ?? 0;
      const dt = Math.abs(rTop - refTop);
      const dl = Math.abs(rLeft - refLeft);
      if (dist(dt, dl) > dist(maxDt, maxDl)) {
        maxDt = dt; maxDl = dl; peakT = f.t; peakTop = rTop; peakLeft = rLeft;
      }
    }
    const maxDisp = dist(maxDt, maxDl);
    nodeTracks.push({
      nodeId, label, present: true, selector: hint.selector || null, nodeHint: hint.nodeHint || null,
      refRect: { top: refRect.top, left: refRect.left, width: refRect.width, height: refRect.height },
      peakRect: { top: Number(peakTop.toFixed(2)), left: Number(peakLeft.toFixed(2)) },
      peakSampleMonoMs: peakT,
      maxDeltaTopPx: Number(maxDt.toFixed(2)),
      maxDeltaLeftPx: Number(maxDl.toFixed(2)),
      maxDisplacementPx: Number(maxDisp.toFixed(2)),
      offsetRatio: norm(maxDisp),
      moved: maxDisp > 0.5, // 亚像素/取整噪声阈值 0.5px
    });
  };

  // 选择器锚点（selector 为真实 DOM 定位路径，用于把偏移条目连回节点）
  const keyMeta = {
    'entry-root': ['NODE-ENTRY-ROOT', '报告入口根 section.page', 'section.page[data-module="compare_report"]'],
    'page-head': ['NODE-PAGE-HEAD', '页头 header.page-head', 'header.page-head'],
    'page-title': ['NODE-H2-TITLE', '报告标题 h2', 'header.page-head h2'],
    'open-create-btn': ['NODE-BTN-OPEN-CREATE', '打开登记窗按钮', '[data-testid="open-create"]'],
    'stat-row': ['NODE-STAT-ROW', '统计卡行 .stat-row', '.stat-row'],
    'legend': ['NODE-LEGEND', '状态图例 .status-legend', '.status-legend'],
    'filter-bar': ['NODE-FILTER-BAR', '筛选栏 form.filter-bar', 'form.filter-bar'],
    'table-scroll': ['NODE-TABLE-SCROLL', '表格滚动容器 .table-scroll', '.table-scroll'],
    'table': ['NODE-DATA-TABLE', '报告数据表 table', 'table.data-table'],
    'thead': ['NODE-THEAD', '报告表头 thead', 'table.data-table thead'],
    'footer': ['NODE-FOOTER-PAGE-FOOT', '报告页页脚 footer.page-foot', 'footer.page-foot'],
    'modal': ['NODE-MODAL-BACKDROP', '登记窗遮罩 [data-testid=create-modal]', '[data-testid="create-modal"]'],
    'modal-dialog': ['NODE-MODAL-DIALOG', '登记窗表单 .modal', '[data-testid="create-modal"] .modal'],
    'submit-create-btn': ['NODE-BTN-SUBMIT-CREATE', '确认登记按钮', '[data-testid="submit-create"]'],
  };
  for (const [key, [nodeId, label, selector]] of Object.entries(keyMeta)) {
    pushTrack(nodeId, label, refFrame?.nodes?.[key] ?? null, (f) => f.nodes?.[key] ?? null, { selector });
  }
  // 表头逐列
  const refThs = refFrame?.ths ?? [];
  for (const th of refThs) {
    const col = REPORT_COLUMNS[th.i] ?? th.text;
    pushTrack(`NODE-TH-${String(th.i).padStart(2, '0')}-${col}`, `表头列 th「${th.text}」`, th,
      (f) => f.ths?.find((x) => x.i === th.i) ?? null,
      { selector: `table.data-table thead th:nth-child(${th.i + 1})`, nodeHint: { tag: 'th', columnIndex: th.i, text: th.text } });
  }
  // 数据行（按 testid 跨帧追踪）
  const refRows = refFrame?.rows ?? [];
  for (const row of refRows) {
    const id = (row.testid || '').replace('row-', '');
    pushTrack(`NODE-ROW-${id || 'empty'}`, `报告表格行 ${row.testid || '(空态)'}「${row.text.slice(0, 24)}」`, row,
      (f) => f.rows?.find((x) => x.testid === row.testid) ?? null,
      { selector: row.testid ? `[data-testid="${row.testid}"]` : 'table.data-table tbody tr', nodeHint: { tag: 'tr', testid: row.testid, status: row.status, text: row.text } });
  }

  // 原生 LayoutShift 偏移条目，逐条连到真实节点，并按操作标记划分阶段。
  // shift.startTime 与 performance.now() 同一时间原点；probe.t0 是探针注入时的 performance.now()。
  const opStartMono = markerMono('op-start') ?? refMono;
  const opEndMono = markerMono('op-end') ?? (probe.samples.at(-1)?.t ?? Infinity);
  const monoToWall = (relT0) => {
    let best = null;
    for (const m of markers) {
      if (!best || Math.abs(m.monoMs - relT0) < Math.abs(best.monoMs - relT0)) best = m;
    }
    if (!best) return probe?.documentStartWall ?? null;
    return new Date(Date.parse(best.wall) + (relT0 - best.monoMs)).toISOString();
  };
  const phaseAt = (relT0) => {
    let label = 'pre-operation';
    for (const m of markers) if (m.monoMs <= relT0 + 80) label = m.label;
    return label;
  };

  const allOffsetEntries = [];
  for (const shift of probe.shifts ?? []) {
    const shiftRelT0 = shift.startTime - (probe.t0 ?? 0);
    const phase = phaseAt(shiftRelT0);
    for (const src of shift.sources ?? []) {
      const map = canonicalNodeId(src.node);
      const pr = src.previousRect || {};
      const cr = src.currentRect || {};
      const currentRectZero = (cr.width ?? 0) === 0 && (cr.height ?? 0) === 0 && (cr.top ?? 0) === 0 && (cr.left ?? 0) === 0;
      const dx = (cr.left ?? 0) - (pr.left ?? 0);
      const dy = (cr.top ?? 0) - (pr.top ?? 0);
      const inWindow = shiftRelT0 >= opStartMono - 150 && shiftRelT0 <= opEndMono + 2000;
      allOffsetEntries.push({
        entryId: `${runId}-LS-${allOffsetEntries.length + 1}`,
        kind: 'layout-shift',
        source: 'PerformanceObserver:layout-shift',
        runId, scenario, round,
        phase,
        phaseAtObservation: shift.phaseAtObservation ?? null,
        inOperationWindow: inWindow,
        rectReliable: !currentRectZero,
        rectQuality: currentRectZero ? 'currentRect-zero（Chromium 归属矩形异常，位移以矩形采样轨为准）' : 'ok',
        shiftStartTimeMs: shift.startTime,
        shiftRelToProbeT0Ms: Number(shiftRelT0.toFixed(1)),
        shiftValue: shift.value,
        hadRecentInput: shift.hadRecentInput,
        operationTime: monoToWall(shiftRelT0),
        nodeId: map.nodeId,
        nodeCanonical: map.canonical,
        nodeLabel: map.label,
        realNode: src.node ? {
          tag: src.node.tag, testid: src.node.testid, className: src.node.className,
          id: src.node.id, text: src.node.text, selectorPath: src.node.selectorPath,
        } : null,
        previousRect: src.previousRect,
        currentRect: src.currentRect,
        deltaPx: { dx: Number(dx.toFixed(2)), dy: Number(dy.toFixed(2)) },
        distancePx: currentRectZero ? null : Number(dist(dx, dy).toFixed(2)),
        offsetRatio: currentRectZero ? null : norm(dist(dx, dy)),
      });
    }
  }
  // 矩阵口径只统计操作窗口内的偏移条目；初始渲染偏移单独归档，不混入操作样本。
  const layoutShiftEntries = allOffsetEntries.filter((e) => e.inOperationWindow);
  const initialRenderEntries = allOffsetEntries.filter((e) => !e.inOperationWindow);

  // 由 50ms 真实矩形采样轨生成“节点偏移条目”：每个发生超过噪声阈值位移的节点一条，
  // 带峰值时刻（操作时间）与真实节点定位提示；这是每轮样本的主台账（零位移节点在 nodeTracks 中全量留档）。
  const rectOffsetEntries = nodeTracks
    .filter((t) => t.moved)
    .map((t, i) => ({
      entryId: `${runId}-RECT-${String(i + 1).padStart(2, '0')}`,
      kind: 'rect-track',
      source: 'rect-sampler@50ms:getBoundingClientRect',
      runId, scenario, round,
      phase: phaseAt(t.peakSampleMonoMs ?? refMono),
      operationTime: monoToWall(t.peakSampleMonoMs ?? refMono),
      peakSampleMonoMs: t.peakSampleMonoMs,
      nodeId: t.nodeId,
      nodeLabel: t.label,
      selector: t.selector,
      nodeHint: t.nodeHint,
      refRect: t.refRect,
      peakRect: t.peakRect,
      deltaPx: { dx: t.maxDeltaLeftPx, dy: t.maxDeltaTopPx },
      distancePx: t.maxDisplacementPx,
      offsetRatio: t.offsetRatio,
    }));
  // 合并后的操作窗口偏移台账（矩形轨为主，原生 CLS 条目交叉印证）。
  const offsetEntries = [...rectOffsetEntries, ...layoutShiftEntries]
    .sort((a, b) => String(a.operationTime).localeCompare(String(b.operationTime)));

  const maxNodeRatio = nodeTracks.reduce((m, n) => Math.max(m, n.offsetRatio || 0), 0);
  const clsAll = Number((probe.shifts ?? []).reduce((s, e) => s + e.value, 0).toFixed(6));
  const clsNonInput = Number((probe.shifts ?? []).filter((e) => !e.hadRecentInput).reduce((s, e) => s + e.value, 0).toFixed(6));
  const anyMovement = nodeTracks.some((n) => n.moved) || offsetEntries.length > 0;
  const zeroOffset = !anyMovement;

  // 把页面标记转成时间线（Node 侧墙钟为主，页面标记为辅）
  const pageMarkers = markers.map((m) => ({ label: m.label, monoMs: m.monoMs, wall: m.wall, detail: m.detail }));

  const checks = [];
  const addCheck = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail ?? '' });
  addCheck('probe_installed', probe?.installed === true, `probeVersion=${probe?.probeVersion}`);
  addCheck('no_page_errors', (probe?.errors ?? []).length === 0, JSON.stringify(probe?.errors ?? []));
  addCheck('viewport_1280x800', probe?.viewport?.width === 1280 && probe?.viewport?.height === 800, JSON.stringify(probe?.viewport));
  addCheck('markers_complete', requiredMarkers.every((l) => markers.some((m) => m.label === l)),
    `need[${requiredMarkers.join(',')}] got[${markers.map((m) => m.label).join(',')}]`);
  addCheck('all_offset_entries_linked', allOffsetEntries.every((e) => e.realNode && e.nodeId),
    `全部 ${allOffsetEntries.length} 条原生偏移来源均解析到真实节点（矩形轨条目 ${rectOffsetEntries.length} 条、窗口原生 ${layoutShiftEntries.length} 条）`);
  addCheck('operation_entries_timed', offsetEntries.every((e) => e.operationTime && e.phase), '操作窗口偏移均带操作时间与阶段');
  addCheck('samples_recorded', (probe?.samples?.length ?? 0) >= 10, `${probe?.samples?.length} 帧`);
  for (const [name, ok, detail] of Object.entries(operationAssertions ?? {})) addCheck(name, ok, detail);

  const qualified = checks.every((c) => c.ok);

  return {
    runId, scenario, scenarioLabel, round, actor,
    entry: 'compare_report',
    sampleGeneration: 'current-matrix',
    collectedAt: new Date().toISOString(),
    probeMeta: {
      documentStartWall: probe?.documentStartWall,
      timeOrigin: probe?.timeOrigin,
      viewport: probe?.viewport,
      sampleFrames: probe?.samples?.length ?? 0,
      mutationCount: probe?.mutations?.length ?? 0,
      shiftCount: probe?.shifts?.length ?? 0,
      observerError: probe?.observerError ?? null,
    },
    canonicalMetric: {
      name: 'offset_ratio_v1',
      definition: '操作窗口内锚点节点最大位移欧氏距离 / 视口高度 800',
      viewportHeight: VIEWPORT_HEIGHT,
      sampleOffset: Number(maxNodeRatio.toFixed(6)),
      maxDisplacementPx: Math.round(maxNodeRatio * VIEWPORT_HEIGHT * 100) / 100,
      clsAll, clsNonInput,
      zeroOffset,
      zeroOffsetArchived: true, // 无论是否为零都完整留档
    },
    nodeTracks,
    offsetEntries,
    rectOffsetEntries,
    layoutShiftEntries,
    initialRenderOffsetEntries: initialRenderEntries,
    sampleSeries: probe?.samples ?? [],
    rawLayoutShifts: probe?.shifts ?? [],
    pageMarkers,
    nodeMutations: probe?.mutations ?? [],
    pageErrors: probe?.errors ?? [],
    harnessTimeline: harnessTimeline ?? [],
    checks,
    qualified,
    qualificationReasons: checks.filter((c) => !c.ok).map((c) => `${c.name}:${c.detail}`),
  };
}

export function summarizeMatrix(runs) {
  const byScenario = {};
  for (const run of runs) {
    if (!byScenario[run.scenario]) byScenario[run.scenario] = { scenario: run.scenario, scenarioLabel: run.scenarioLabel, rounds: [], qualifiedRounds: 0, zeroRounds: 0, offsets: [] };
    const g = byScenario[run.scenario];
    g.rounds.push({
      runId: run.runId, round: run.round,
      sampleOffset: run.canonicalMetric.sampleOffset,
      maxDisplacementPx: run.canonicalMetric.maxDisplacementPx,
      clsAll: run.canonicalMetric.clsAll,
      zeroOffset: run.canonicalMetric.zeroOffset,
      qualified: run.qualified,
      offsetEntryCount: run.offsetEntries.length,
      nodeSources: [...new Set(run.offsetEntries.map((e) => e.nodeId))],
    });
    if (run.qualified) g.qualifiedRounds += 1;
    if (run.canonicalMetric.zeroOffset) g.zeroRounds += 1;
    g.offsets.push(run.canonicalMetric.sampleOffset);
  }
  for (const g of Object.values(byScenario)) {
    g.roundCount = g.rounds.length;
    g.meanOffset = Number((g.offsets.reduce((a, b) => a + b, 0) / (g.offsets.length || 1)).toFixed(6));
    g.maxOffset = Number(Math.max(0, ...g.offsets).toFixed(6));
    g.qualified = g.roundCount === 5 && g.qualifiedRounds === 5;
  }
  const allQualified = runs.length === 15 && runs.every((r) => r.qualified);
  return {
    totalRuns: runs.length,
    allQualified,
    byScenario: Object.values(byScenario).sort((a, b) => a.scenario.localeCompare(b.scenario)),
    zeroOffsetRuns: runs.filter((r) => r.canonicalMetric.zeroOffset).map((r) => r.runId),
    totalOffsetEntries: runs.reduce((s, r) => s + r.offsetEntries.length, 0),
  };
}
