# Mangekyō

一位学习者的私人教研团。本仓库为 pnpm Monorepo（Node >= 22.12.0，pnpm 10）：
- `kernel/`：内核（事实、推导、生效协议、统一总线、用途/擦除生命周期、版本化 DDL 迁移）
- `modules/{capture,content,activity,learner,plan,companion}/`：6 个按事实所有权划分的领域模块
- `executors/{llm-transport,agent-platform,connectors,teaching,temporal,python-deriver,code-sandbox,document-extraction,memory-engine,release-updater}/`：执行器与平台基础设施（`python-deriver/` 永久保持纯 Python stdlib、零 GPU/网络/重依赖）
- `runtime/{host-core,knowledge,research,classroom-workbook,companion}/`：5 域无环运行时与 HTTP/Worker 薄装配宿主（每域 ≤6,000 行）
- `surfaces/{web,shared}/`：Material 3 Expressive 响应式 Web 表面
- `research/gpu-lab/`：离线 GPU 标杆与群体先验校准研究（严禁进入线上请求路径）

## 权威层级（发生冲突时自上而下裁决）
1. **产品宪法**：`docs/PRD.md`（愿景、承诺、排除范围、§11 推翻条件）+ `docs/product-spec.md`（D01–D10）+ `docs/feature-disposition.md`（F01–F73）。
2. **不可逆架构裁决**：`docs/adr/0001–0013`（后号覆盖前号：`0007` Temporal 唯一耐久执行取代 `0004`；`0008` 永久删除存储例外；`0009` 仓库内可编辑 Agent 循环为现行实现，`0010` Pi SDK 暂缓至满足触发条件；`0011` 认知 v4 三态信念 `observed | prior_belief | unknown` 与纯 stdlib 在线引擎；`0012` Studio 宿主边界冻结与迁出路线；`0013` 模块正式演进为五构件含只读视图 `views/` 与 `runtime/*` 按域分治装配）。
3. **统一实现规格**：内核语义以 `docs/kernel-design.md` 为准；底层统一总线、6 逻辑记忆权威、前哨单轮无工具协议（8 项雷达指标）、10 常驻窄工具与 7 码 `ToolError`（≤60 字）以 `docs/spec/08-UNIFIED-PIPELINE-REFACTOR.md` 为准（认知输出服从 `ADR-0011` 三态）；各域行为细则与 E2E-1..8 验收见 `docs/spec/01–07`。
4. **边界与执行**：工程红线见 `docs/implementation-contract.md`；**任务与缺陷追踪以 Linear（Workspace `Yukoval Studios`，Team `Mangekyo` / 前缀 `MAN`）为唯一权威**（`docs/BACKLOG.md` 仅作历史交付索引）；唯一术语表见 `GLOSSARY.md`（语义变更就地更新）。
5. **非权威参考**：`docs/design/*` 为专题设计输入；`docs/prior-design/*` 与 `docs/development-plan.md` 仅作历史背景。

## 硬约束
- **模块五构件与零泄漏**：`modules/*` 仅写事实类型、命令、推导器（含槽位）、只读视图（View）、块；不建表、不写迁移、不直连 DB/网络/模型 SDK/环境变量；跨模块仅经真实 `./facts/*`、`./slots/*` 或 `./views/*` 公开契约导入（按 `ADR-0012 / 0013` 禁止新增 `*-studio-host.ts` 进 `modules/*`/`kernel/src/`，多步外部副作用编排归属 `runtime/*` 按域薄装配包）。遇到五构件无法表达的需求，立即停下按 `docs/PRD.md §11` 报告。
- **单一写入与自治**：命令是事实唯一写入口；Temporal 是唯一耐久恢复权威；默认用途为 `{storage}`；自治分三色——绿灯（Tier 1–2 直落带 `undo_token`）、黄灯（粘性/园艺非打扰待审提议）、红灯（目标/锁定/覆写原创/永久删除/超预算须显式确认）。
- **任务流转（Linear）**：所有新需求、缺陷与里程碑统一在 Linear Team `Mangekyo`（`MAN-*`）建单、维护依赖与流转状态；提交信息与验收回执引用对应 `MAN-*` 单号，仅在门禁全绿且实测闭环后置为 Done。
- **平台复用与地图同步**：动手新建任何能力前，必先查阅 `docs/PLATFORM-CAPABILITIES.md`（平台能力与架构地图）；已有对应平台原语时必须直接复用或扩展，禁止重复造轮子；每次新增/扩展/退役平台能力须同步更新该文档。
- **代码纪律**：旧项目 `the-learning-project` 代码不复制进本仓库；与 owner 交流用中文；重大架构变更记入新 ADR。

## 必跑门禁（提交前全绿）
- `pnpm check:contracts`：校验 `.swarm-contracts/FROZEN.sha256` 全部冻结跨包契约（21 份）
- `pnpm build:kernel && pnpm typecheck`：内核构建 + 全仓与 Web 类型检查
- `pnpm check:structure`：导入方向、运行时全局禁令、反压行与行数上限（`kernel`/每模块/`executors/*` ≤15,000，`runtime/` ≤8,000，`surfaces/web/src` ≤48,000）
- `pnpm check:test-budget`：跨语言测试代码占比 ≤10%（严禁靠压行、改名或注水生产代码规避）
- `pnpm test:boundary && pnpm test`（涉及锁/并发/迁移改动须在真实 PostgreSQL 跑 `pnpm test:pg`）
