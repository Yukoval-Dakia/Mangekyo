# Mangekyō

一位学习者的私人教研团。本仓库为 pnpm Monorepo（Node >= 22.12.0，pnpm 10）：
- `packages/contracts/`：`@mangekyo/contracts` 零外部依赖跨包类型与协议契约
- `kernel/`：`@mangekyo/kernel` 内核（事实、推导、生效协议、统一总线、用途/擦除生命周期、耐久作业、PG18 迁移）
- `modules/{capture,content,activity,learner,plan,companion}/`：6 个按事实所有权划分的纯领域模块（五构件）
- `executors/{llm-transport,agent-platform,connectors,teaching,temporal,python-deriver,code-sandbox,document-extraction,memory-engine}/`：执行器与平台基础设施（`python-deriver/` 永久纯 Python stdlib、零 GPU/网络/重依赖；本仓库不含离线 `research/gpu-lab/`）
- `runtime/host/`：`@mangekyo/runtime-host` 统一薄宿主装配包（按 `core / knowledge / research / classroom-workbook / companion` 五子目录分层装配，HTTP/SSE 与跨命令副作用编排，入口 `runtime/host/server.ts`）
- `surfaces/{shared,web}/`：Material 3 Expressive 响应式 Web（5 个独立顶级地方：**今天 / 课堂 / 同伴 / 材料 / 我** + 随处**交入**）

## 权威文档（冲突时自上而下裁决）
1. **产品宪法**：`docs/PRD.md`（愿景、场景、承诺、5 地方 + 交入、D01–D10 范围、§11 推翻条件）
2. **不可逆架构裁决**：`docs/adr/`（37 份，含 [ADR-0051 Kagami（镜心）](docs/adr/0051-unified-compute-storage-platform.md)）
3. **唯一架构与边界规范**：`docs/ARCHITECTURE.md`（内核语义、统一总线与 6 逻辑记忆权威、`cognition@6.1` 与三态信念、`AgentPlatform`、三色自治、9 大平台原语复用地图、Anti-Goodhart Gate v2）
4. **术语与部署**：`GLOSSARY.md`（唯一术语表，语义变更就地修改）、`docs/deploy/self-hosted.md`（单机部署与备份恢复）；任务与缺陷追踪以 Linear Team `Mangekyo`（`MAN-*`）为唯一权威

## 硬约束
- **Kagami（镜心）唯一数据存储计算管理平台**（ADR-0051）承接全部存量与新增能力。主账本和可重建投影均由内核统一管理。
  禁止另建表、私写文件、私设业务缓存或新增全档案扫描。存量旁路按 P4–P6 清零。
- **模块五构件与零泄漏**：`modules/*` 仅写事实类型（`facts/`）、命令（`commands/`）、推导器与槽位（`derivers/` + `slots/`）、只读视图（`views/`）、块（`blocks/`）；严禁建表、直连 DB/SQL、网络、模型 SDK、`process.env` 或新增 `*-host*`/`studio-*`；跨模块仅经 `@mangekyo/kernel`、`@mangekyo/contracts` 与真实 `./facts/*`、`./slots/*`、`./views/*` 导出。五构件无法表达时停下按 `docs/PRD.md §11` 报告。
- **私有实现（ADR-0039）**：事实、命令、推导器与槽位保持一级装载声明。按主题拆出的私有实现只供同域实际生产消费，不跨包导出。视图不接收写入回调、写入或推导上下文，不处理 HTTP 请求。公开子路径逐项列出。
- **单一写入、耐久执行与三色自治**：命令是事实唯一写入口；Temporal 是唯一耐久恢复权威；默认用途 `{storage}`；统一三色自治——绿灯（0 级静默 / 1 级授权内直落带 `undo_token`）、黄灯（2 级 `sticky`/园艺非打扰待审提议）、红灯（3 级目标/锁定/覆写原创/外发授权/超预算/永久删除须显式确认）。
- **先查地图再动手**：新建任何能力前先查 `docs/ARCHITECTURE.md §5` 平台原语地图，已有原语必须直接复用或扩展，严禁重复造轮子；平台原语变更须同提交更新地图。
- **反作弊与代码纪律**：严禁靠压行、改名、伪 `./facts/*` 导出、新增 `*Ports`/`*Deps` DI 袋或全局服务定位器绕过门禁；不复制旧项目 `the-learning-project` 代码；提交与验收关联 Linear `MAN-*`；与 owner 中文交流；重大不可逆裁决记入新 ADR。
- **严禁 Prompt 变更检测测试（Change-Detector Tests，ADR-0045）**：严禁编写断言系统提示词、`SKILL.md`、工具 `description` 或内置包文案中自然语言关键词/措辞不变的测试（如 `toContain('...')` / `assert.match(..., /中文措辞/)`）。测试只验证真实行为与状态决策、协议/解析器校验、隐私/安全/防泄密边界、动态数据注入（用户/学科包自定义字段是否带入）与示例可执行性（如 `SKILL.md` 内 MKX 或工具 JSON 示例能通过真实 validator/schema）。
- **严禁生产代码中使用启发式 NLP / 中文关键词正则提取信息（ADR-0048）**：生产代码（`modules/`、`executors/`、`runtime/`、`surfaces/web/src/`）严禁用自然语言/中文关键词/学科词/情绪词正则或字面截取来推断学习者理解程度、学科归属、元认知意图、情绪状态或错误语义；凡需要语义提取一律交给 LLM（或由结构化交互动作、显式授权状态、协议字段与事实引用表达）。协议/格式解析（如 MKX 围栏、LaTeX 定界、ID/URL 校验、工具搜索别名）不属启发式 NLP 正则；清理存量启发式正则时，严禁在未以显式授权/结构化意图/保守拒绝等价替换前直接拆除隐私、照护或拒答兜底。

- 同一前提下补丁或评审连续失败 2 次，必须执行 **Attack the Premise**，用证据重新检验前提后再动手。
- 高风险 PR（`> 500 LOC` 或涉及权限、锁、认知算法）合入前必须跑本地跨模型实证 `/interrogate`，每条 finding 附可复现命令和真实失败输出。

## Anti-Goodhart Gate v2 必跑门禁（提交前全绿）
- `pnpm check:contracts`：校验 `.swarm-contracts/FROZEN.sha256` 冻结跨包契约
- `pnpm build:kernel && pnpm typecheck`：内核构建 + 全仓与 Web 类型检查
- `pnpm check:structure` 对运行时全局禁令、全层反压行（含 `surfaces/web`）、18 项语义棘轮、
  视图只读边界、单文件行数上限与 AST `no-orphan-wiring` 可达性审计保持硬阻断。
  棘轮包括 Kagami 三项守卫、`overlongCodeLines` 反水平压缩、`runtimeHostLayerViolations` 宿主内部分层、
  `moduleRootSubpathExports` 模块门面收口、`moduleRootFiles` 模块根文件归位、`webRawFetchCalls` 前端统一传输、
  `hostDeepInternalImports` 宿主深引边界与 `dangerousHtml` 原始 HTML 注入归零。
  独立零容忍 `testLayerInversions` 禁止测试 `kernel -> modules/runtime`、`modules -> runtime`、
  `shared -> modules`，fixture 辅助文件白名单见 ADR-0029。
  包级 `lineBudgets` 的唯一基线在 `scripts/ratchet-baselines.json`，按 ADR-0040 处于 `advisory` 软观测模式，
  仅输出提醒，`--release` 不再收紧。
- `pnpm check:architecture-map`：机检 `docs/ARCHITECTURE.md §5` 九原语地图「唯一权威入口」列的全部仓库路径（展开 `{a,b}` 与通配符后逐个断言存在），缺失即非零退出；紧随 `check:structure` 之后运行。
- `pnpm check:baseline-direction`：基线变更须由本次新增或修改的 `docs/adr/*.md` 正文覆盖对应桶或子键。发版流程可为该检查设置 `MANGEKYO_RATCHET_RELEASE=1`，仅豁免全部变更叶子均为数值下调的 diff；release 合并后的 main push 以 `MANGEKYO_RATCHET_POST_MERGE=1` 复核，同样只豁免纯数值下调。只收紧语义项可显式运行 `node scripts/check-structure.mjs --update-ratchet --semantic-only`。本地无 base 时跳过方向检查并提示。
- `pnpm check:test-budget` 按 ADR-0045 执行双水位。13 轮精简后贴近 10% 硬线，Goodhart 反噬导致 12/12 CI 阻塞。
  全仓占比达到 10% 预警并显示余量，达到 12% 或 `webInteractiveTestFiles === 0` 硬阻断。保留有效安全与并发测试。
  `check:structure` 硬阻断新增或修改的测试代码行超过 120 字符、`test/fixtures/` 下 H 类文件的静态测试调用方不足 2 个（存量例外见 ADR-0045）。
- `pnpm test:boundary && pnpm test`（涉及锁/并发/迁移改动加跑真实 PostgreSQL `pnpm test:pg`）。`pnpm test:boundary` 通过 `kernel/test/package-boundary/check.mjs` 校验内核包公开导入边界。`pnpm verify:acceptance` 为可选/nightly v0.15 acceptance 车道，不阻塞普通 PR
