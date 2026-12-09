# 按入口取证的发布复核（release-review）

针对「比对报告」入口（`/compare_report`）布局采样不完整问题建立的发布复核包：
1280×800 生产浏览器、三操作各 5 轮的节点级偏移取证、甲/乙角色与一次性替代签发台账、
候选发布页真实签发、完整/缺段重放对账。主报告见 **[`发布复核报告.md`](./发布复核报告.md)**。

## 一句话结论

乙在同一构建 `build-613ba5420090`、同一入口完成 3×5=15 轮合格样本（88 条偏移全部连到
真实节点与时间，7 个零偏移轮次留档），完整重放 `QUALIFIED-APPROVE`；候选
`RELE-FOR-20261209-01` 已由乙持授权 `AUTH-YI-20261208-01` 在版本发布列表页签发为
**已发布**，甲的原审批单 `APV-JIA-20261208-01` 转为补证，甲仍需完成
`SUP-JIA-SEG-JIA-NAV-01`（补采导航漏段 `SEG-JIA-NAV-01`）。缺段重放结论为
`INCOMPLETE-HOLD`，旧页面 0.02328 迟到条目只回到旧样本 `LEGACY-BASELINE-000`。

## 快速查看

| 想看什么 | 打开 |
| --- | --- |
| 完整复核叙述与数据表 | [`发布复核报告.md`](./发布复核报告.md) |
| 复核元数据/策略/17 会话清单 | [`evidence/manifest.json`](./evidence/manifest.json) |
| 96 行偏移/零偏移/旧基线台账 | [`evidence/samples.jsonl`](./evidence/samples.jsonl) |
| 逐轮原始记录（矩形序列、原生偏移、检查） | [`evidence/runs/`](./evidence/runs/) |
| 真实节点台账（30 节点选择器/矩形） | [`evidence/nodes/node-registry.json`](./evidence/nodes/node-registry.json) |
| 历史基线 0.02328 建档 | [`evidence/legacy-baseline.json`](./evidence/legacy-baseline.json) |
| 完整/缺段/丢段/路由/对照重放 | [`replay/output/`](./replay/output/) |
| 授权、甲审批单、时点校验、动作时间线、决定 | [`ledger/`](./ledger/) |
| 签发与重放叠加截图 | [`evidence/screenshots/release/`](./evidence/screenshots/release/) |
| 证据校验和 | [`SHA256SUMS`](./SHA256SUMS) |

## 复现

依赖：Node 22、Python 3.11（后端 venv 已在 `/workspace/backend/.venv`）、
Playwright Chromium（本包 `npm install playwright@1.58.2` 后 `npx playwright install chromium`）。
无 root 环境下，Chromium 的系统库已用 Debian arm64 `.deb` 解包到 `sysdeps/root`，
CJK 字体（文泉驿）已装入 `~/.local/share/fonts`；`scripts/run-review.sh` 会自动设置
`LD_LIBRARY_PATH` 并拉起后端（:8000）与生产静态服务（:4173，代理 `/api`）。

```bash
cd /workspace/release-review
bash scripts/run-review.sh        # 采样矩阵 -> 重放 -> 候选页核对/签发（幂等）
```

分步执行：

```bash
# 0) 被测应用（两个终端）
cd /workspace/backend && ./run.sh                      # FastAPI :8000
cd /workspace/frontend && npm ci && npm run build      # 生产构建
node /workspace/release-review/scripts/serve-prod.mjs  # dist + /api 代理 :4173

# 1) 取证矩阵（需要 LD_LIBRARY_PATH 指向 sysdeps/root 的 aarch64 库目录）
node scripts/measure.mjs
# 2) 重放
node scripts/replay.mjs
# 3) 候选发布页核对与乙签发（幂等：候选已发布/日志已存在时不重复动作）
node scripts/verify-release.mjs
```

手工浏览：`http://127.0.0.1:4173/compare_report`（报告页）、
`http://127.0.0.1:4173/release_mgmt`（版本发布列表，候选 `RELE-FOR-20261209-01`）、
`http://127.0.0.1:4173/audit_log`（按「甲」「乙」过滤查回提交人）。

## 目录约定

- `scripts/lib/page-probe.mjs`：注入页面的探针（LayoutShift 来源节点、50ms 矩形轨、变异、标记）。
- `scripts/lib/metrics.mjs`：`offset_ratio_v1` 口径、稳定节点 ID、逐轮合格判定。
- `scripts/lib/replay-engine.mjs`：无依赖同构重放引擎（Node/浏览器共用）。
- 所有机器记录均带 UTC 时间戳、runId/segmentId/nodeId 与真实选择器；证据只增不改，
  重跑会覆盖同名 run 产物但应用侧动作（签发/日志）按业务编号幂等去重。
