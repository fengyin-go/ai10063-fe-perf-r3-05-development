// 页面内取证探针：在文档起始注入，采集
//  1) PerformanceObserver layout-shift 偏移条目（含真实来源节点、前后矩形、时间）
//  2) 约定锚点节点的矩形序列（50ms 采样）
//  3) 操作标记（页面时钟 + 墙钟）
//  4) 表格/登记窗相关 DOM 变异
// 所有数据挂在 window.__probe，由 Node 侧在每轮结束时取回。
// 注意：本函数会被 Playwright 序列化进浏览器，函数体内不得引用外部变量。
export function installProbe() {
  if (window.__probe && window.__probe.installed) return;

  const probe = {
    installed: true,
    probeVersion: '1.0.0',
    documentStartWall: new Date().toISOString(),
    timeOrigin: performance.timeOrigin,
    t0: performance.now(),
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
    markers: [],
    shifts: [],
    samples: [],
    mutations: [],
    errors: [],
    observerError: null,
  };
  window.__probe = probe;

  // 先挂错误监听，保证注入阶段的异常也能被留档。
  window.addEventListener('error', (e) => {
    probe.errors.push({ kind: 'error', message: String(e.message || (e.error && e.error.message) || e), at: new Date().toISOString() });
  });
  window.addEventListener('unhandledrejection', (e) => {
    probe.errors.push({ kind: 'unhandledrejection', message: String((e.reason && e.reason.message) || e.reason || e), at: new Date().toISOString() });
  });

  probe.phase = 'init';
  probe.setPhase = function setPhase(phase) { probe.phase = phase; };

  // 返回 JSON 安全的完整快照（剔除函数/观察器/定时器句柄）。
  probe.snapshot = function snapshot() {
    return JSON.parse(JSON.stringify({
      installed: probe.installed,
      probeVersion: probe.probeVersion,
      documentStartWall: probe.documentStartWall,
      timeOrigin: probe.timeOrigin,
      t0: probe.t0,
      phase: probe.phase,
      viewport: probe.viewport,
      markers: probe.markers,
      shifts: probe.shifts,
      samples: probe.samples,
      mutations: probe.mutations,
      errors: probe.errors,
      observerError: probe.observerError,
    }));
  };

  const rectOf = (r) => ({
    x: r.x, y: r.y, top: r.top, left: r.left,
    width: r.width, height: r.height, bottom: r.bottom, right: r.right,
  });

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return null;
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 8) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { part += `#${cur.id}`; parts.unshift(part); break; }
      const testid = cur.getAttribute && cur.getAttribute('data-testid');
      if (testid) { part += `[data-testid="${testid}"]`; }
      else {
        const cls = typeof cur.className === 'string' ? cur.className.trim().split(/\s+/).filter(Boolean) : [];
        if (cls.length) part += `.${cls[0]}`;
        const parent = cur.parentElement;
        if (parent) {
          const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) part += `:nth-of-type(${Array.from(parent.children).indexOf(cur) + 1})`;
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function nodeDescriptor(node) {
    if (!node || node.nodeType !== 1) return null;
    const r = node.getBoundingClientRect();
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return {
      tag: node.tagName ? node.tagName.toLowerCase() : null,
      testid: node.getAttribute ? node.getAttribute('data-testid') : null,
      className: typeof node.className === 'string' ? node.className : '',
      id: node.id || null,
      text,
      selectorPath: cssPath(node),
      rect: rectOf(r),
    };
  }
  probe.describeNode = nodeDescriptor;

  probe.mark = function mark(label, detail) {
    probe.phase = label;
    probe.markers.push({
      label,
      monoMs: Number((performance.now() - probe.t0).toFixed(3)),
      wall: new Date().toISOString(),
      detail: detail || null,
    });
  };

  // ---- 1) 原生布局偏移条目 ----
  try {
    const po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType !== 'layout-shift') continue;
        probe.shifts.push({
          name: entry.name,
          startTime: Number(entry.startTime.toFixed(3)),
          duration: Number(entry.duration.toFixed(3)),
          value: Number(entry.value.toFixed(6)),
          hadRecentInput: !!entry.hadRecentInput,
          phaseAtObservation: probe.phase,
          sources: (entry.sources || []).map((s) => ({
            previousRect: rectOf(s.previousRect),
            currentRect: rectOf(s.currentRect),
            node: nodeDescriptor(s.node),
          })),
        });
      }
    });
    po.observe({ type: 'layout-shift', buffered: true });
    probe.shiftObserver = po;
  } catch (err) {
    probe.observerError = String(err && err.message || err);
  }

  // ---- 2) 锚点节点矩形序列 ----
  const SELECTORS = [
    ['entry-root', 'section.page[data-module="compare_report"]'],
    ['page-head', 'header.page-head'],
    ['page-title', 'header.page-head h2'],
    ['open-create-btn', '[data-testid="open-create"]'],
    ['stat-row', '.stat-row'],
    ['legend', '.status-legend'],
    ['filter-bar', 'form.filter-bar'],
    ['table-scroll', '.table-scroll'],
    ['table', 'table.data-table'],
    ['thead', 'table.data-table thead'],
    ['footer', 'footer.page-foot'],
    ['modal', '[data-testid="create-modal"]'],
    ['modal-dialog', '[data-testid="create-modal"] .modal'],
    ['submit-create-btn', '[data-testid="submit-create"]'],
  ];
  function sampleFrame() {
    const frame = {
      t: Number((performance.now() - probe.t0).toFixed(1)),
      scrollY: Number(window.scrollY.toFixed(2)),
      innerWidth: window.innerWidth,
      clientWidth: document.documentElement ? document.documentElement.clientWidth : window.innerWidth,
      scrollbarWidth: window.innerWidth - (document.documentElement ? document.documentElement.clientWidth : window.innerWidth),
      nodes: {},
    };
    for (const [key, sel] of SELECTORS) {
      const el = document.querySelector(sel);
      if (!el) { frame.nodes[key] = null; continue; }
      const r = el.getBoundingClientRect();
      frame.nodes[key] = { top: Number(r.top.toFixed(2)), left: Number(r.left.toFixed(2)), width: Number(r.width.toFixed(2)), height: Number(r.height.toFixed(2)), bottom: Number(r.bottom.toFixed(2)) };
    }
    // 表头每个 th 与每个数据行、空态行单独采样（节点级归因）。
    frame.ths = Array.from(document.querySelectorAll('table.data-table thead th')).map((th, i) => {
      const r = th.getBoundingClientRect();
      return { i, text: (th.textContent || '').replace(/\s+/g, ' ').trim(), top: Number(r.top.toFixed(2)), left: Number(r.left.toFixed(2)), width: Number(r.width.toFixed(2)), height: Number(r.height.toFixed(2)) };
    });
    frame.rows = Array.from(document.querySelectorAll('table.data-table tbody tr')).map((tr) => {
      const r = tr.getBoundingClientRect();
      return {
        testid: tr.getAttribute('data-testid'),
        status: tr.getAttribute('data-status'),
        text: (tr.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        top: Number(r.top.toFixed(2)), left: Number(r.left.toFixed(2)), height: Number(r.height.toFixed(2)),
      };
    });
    probe.samples.push(frame);
    if (probe.samples.length > 4000) probe.samples.splice(0, probe.samples.length - 4000);
  }
  try {
    sampleFrame();
  } catch (err) {
    probe.errors.push({ kind: 'initial-sample', message: String(err && err.message || err), at: new Date().toISOString() });
  }
  probe.sampleTimer = setInterval(() => {
    try { sampleFrame(); } catch (err) {
      probe.errors.push({ kind: 'sample', message: String(err && err.message || err), at: new Date().toISOString() });
    }
  }, 50);

  // ---- 3) DOM 变异（只记录与表格/弹窗相关的结构性变化） ----
  try {
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        const targetDesc = nodeDescriptor(m.target);
        const added = Array.from(m.addedNodes).map(nodeDescriptor).filter(Boolean).slice(0, 6);
        const removed = Array.from(m.removedNodes).map(nodeDescriptor).filter(Boolean).slice(0, 6);
        if (!added.length && !removed.length && m.type === 'attributes') continue;
        probe.mutations.push({
          t: Number((performance.now() - probe.t0).toFixed(1)),
          type: m.type,
          target: targetDesc ? { tag: targetDesc.tag, testid: targetDesc.testid, className: targetDesc.className.slice(0, 80), selectorPath: targetDesc.selectorPath } : null,
          added, removed,
        });
        if (probe.mutations.length > 300) probe.mutations.splice(0, probe.mutations.length - 300);
      }
    });
    mo.observe(document.documentElement || document, { childList: true, subtree: true, attributes: false });
    probe.mutationObserver = mo;
  } catch (err) {
    probe.mutationError = String(err && err.message || err);
  }
}
