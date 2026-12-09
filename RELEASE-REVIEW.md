# 按入口取证的发布复核 —— 交付入口

完整交付包位于 **[`/workspace/release-review/`](./release-review/)**，主报告：
[`release-review/发布复核报告.md`](./release-review/发布复核报告.md)。

## 执行结果（2026-12-09 UTC）

- 用生产 Chromium 145 在固定 **1280×800** 视口、同一生产构建 `build-613ba5420090` 下，
  对报告页 `/compare_report` 完成三种操作各 5 轮（数据延迟 800ms 入屏 / 主动打开登记窗 /
  关窗后才收到列表刷新），外加基线开窗-关闭复现与甲导航漏段复现，共 17 个会话，
  15 轮矩阵全部合格。
- **88 条偏移条目**全部连到真实节点（页脚 `footer.page-foot`、表头 `thead th`、数据行/单元格）
  与操作时间；**7 个零偏移轮次**完整留档；历史基线 `LEGACY-BASELINE-000` 的
  **0.02328**（来源页脚+表头）原样归档，旧页面迟到条目经路由校验只回到旧样本。
- 完整重放结论 `QUALIFIED-APPROVE`；缺段重放（甲 `SEG-JIA-NAV-01` 漏段）结论
  `INCOMPLETE-HOLD`；丢段敏感性与旧样本路由核对均符合预期；列表页内重放与引擎对账一致。
- 候选发布单 **`RELE-FOR-20261209-01`（release_mgmt#3）** 已由**乙**凭一次性替代签发授权
  `AUTH-YI-20261208-01` 在版本发布列表页真实点击「确认发布」，状态 **已发布**；
  甲的原审批单 `APV-JIA-20261208-01` 转为补证。
- 操作日志 `audit_log#4/#5/#6` 分别留痕甲提交、乙签发、补证要求，按「甲」「乙」过滤可查回；
  候选行的历史元素与提交人在列表页/API 均可追溯。
- **唯一未闭环动作**：甲的补证 `SUP-JIA-SEG-JIA-NAV-01`（补采导航漏段），状态 open。

## 在线核对（服务仍在运行）

- 报告页：http://127.0.0.1:4173/compare_report
- 版本发布列表：http://127.0.0.1:4173/release_mgmt （候选 RELE-FOR-20261209-01 = 已发布）
- 操作日志：http://127.0.0.1:4173/audit_log
- 一键复现：`bash /workspace/release-review/scripts/run-review.sh`

关键机器证据：`release-review/evidence/manifest.json`、`release-review/evidence/samples.jsonl`、
`release-review/replay/output/replay-comparison.json`、`release-review/ledger/decision.json`、
`release-review/SHA256SUMS`。
