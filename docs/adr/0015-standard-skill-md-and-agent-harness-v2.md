# ADR-0015：标准 `SKILL.md` 渐进披露协议与 AgentHarness v2

2026-12-08｜已采用（在 [ADR-0014](0014-unified-agent-platform.md) 之上演进；关联 `MAN-67`）。

## 背景

ADR-0014 将历史四套平行循环收口为 `executors/llm-transport/` 与 `executors/agent-platform/`，但对照 2026 业界主流 Agent Harness（Claude Code / Codex / OpenCode）与开放 Agent Skills 规范，仍存在以下结构性代差：

1. **非标「技能」与静态缓存打穿**：
   - `executors/teaching/teaching-skills.ts` 以硬编码中文正则表动态挑选 13 条短 prompt 并拼入 `composeCompanionSystemPrompt`，而 `companion-tools.ts` 将其整体标为 `cache: 'static'` 置于第 0 位。每次用户输入命中不同正则即从第 0 字节打穿 Anthropic `cache_control` 与 OpenAI `prompt_cache_key`。
   - `executors/teaching/skills/*.ts` 实为硬编码 TypeScript 单轮结构化抽取器，而非可发现、可组合、带随附参考资料的开放 `SKILL.md` 规范。
2. **上下文压缩破坏 KV-Cache 且丢失结构状态**：`manageAgentContextWindow` 每轮无状态重算裁剪但不落检查点，超线后每轮移动前缀导致缓存归零；溢出压缩退化为 90 字截断列表，丢失工具轨迹、ULID 与未决错误。
3. **传输与循环健壮性短板**：缺少原生 `response_format: json_schema` / `tool_choice`、OpenAI 兼容推理模型工具回合缺少 `reasoning_content` 回传、工具入参不做 JSON Schema 校验、工具运行期异常直接中断整轮、无签名级死循环检测、`truncated` 丢弃已输出正文、预算/轮次耗尽无收口轮、`single_step` 跨步丢失归档句柄与恢复状态且 `followUp` 未入 `EffectLedger`。
4. **缺少一等编排原语与观测**：无平台级 `runSubagent`（隔离上下文 + 预算/取消/子账本继承）、无声明式 Lifecycle Hooks，也缺少逐轮 TTFT / Cache 命中率 / 压缩事件 / 工具耗时轨迹。

## 决定

1. **跨包零依赖契约层（`@mangekyo/contracts`）**：
   - 新增 `@mangekyo/contracts/skill-spec`：承载业界标准 `SKILL.md`（YAML frontmatter `name` / `description` / `allowed-tools` / `compatibility` / `metadata` + `references/` 安全相对路径规范）解析器、静态 `<available_skills>` 目录索引渲染器，以及已核验 `Playbook` 到同协议 Skill 条目的安全投影（严格隔离数据与宪法边界）。
   - 新增 `@mangekyo/contracts/agent-harness`：承载 `ResponseFormatSpec`、`ToolChoiceSpec`、零依赖 JSON Schema 工具入参校验器、可序列化 `DoomLoopState` 死循环状态机、`CompactionCheckpoint` 与结构化确定性摘要、以及 `AgentRoundTelemetry` / `AgentHarnessHooks` / `SubagentBudget` 契约。
   - **不修改 `.swarm-contracts/FROZEN.sha256` 中的 20 份冻结契约**（保持 `prompt-composer.ts` 等零破坏）。

2. **三级模型自主渐进披露 `SkillRegistry`（M1）**：
   - **L1（恒定静态前缀）**：仅将轻量 `<available_skills>` 目录索引（`name` + `description`）置于 `cache: 'static'`，与恒定宪法共用永不漂移的缓存前缀；每轮动态教学节律与实证信号移入 `cache: 'dynamic'`。
   - **L2（按需激活）**：平台注册只读工具 `read_skill(name)`，模型自主决定何时激活并在对话尾部追加完整 `SKILL.md` 正文（零前缀突变）。
   - **L3（深层参考）**：平台注册只读工具 `read_skill_resource(name, path)`，按安全沙箱相对路径按需读取技能目录 `references/` 下的细则/ rubric / 考纲参考。
   - 将 `executors/teaching/teaching-skills.ts` 中的 13 项教学技艺迁移为真实 `executors/teaching/skills-md/<name>/SKILL.md` 目录，保留兼容导出供既有测试与调用方平滑过渡。

3. **AgentHarness v2 核心运行时保障（M2）**：
   - **原生结构化输出与推理链保真**：`llm-transport` 协议层支持 OpenAI `response_format`（`json_schema` / `json_object`）与 `tool_choice`，Anthropic 支持 `tool_choice`（含强制工具 Schema）；`StructuredOutputRunner` 支持声明式 `jsonSchema` 优先走原生结构化输出，遇 400 或旧代理自动回退 `JsonRepair`；OpenAI 兼容推理模型（如 DeepSeek）保留并在同一用户回合内透传 `reasoning_content`。
   - **参数校验、异常隔离与死循环熔断**：`AgentRunner` 在执行工具前统一按 JSON Schema 校验参数并返回 `invalid_args`；非 `AbortError` 运行期工具异常隔离为 `isError: true` 结构化 `ToolError` 喂回模型自愈；内置签名级 `DoomLoop` 检测器阻断重复失败/重复参数死循环；`truncated: true` 保留部分正文并支持有界自动续写；触达 `toolCallBudget` 或 `maxRounds` 时关闭工具走收口总结轮。
   - **Temporal `single_step` 完整可恢复性**：将 `archivedResults`、`doomLoop`、`compaction` 检查点序列化进 `AgentTurnState`，且 `pollFollowUp` 经 `EffectLedger` 记账。
   - **提交式上下文压缩（Committed Compaction Checkpoint）**：`ContextManager` 在离散压缩边界生成并写回持久化检查点（支持可插拔 LLM 结构化摘要 + 确定性结构兜底，保留目标、ULID、决策、未决错误与下一步），在检查点之间冻结前缀以维持高 KV-Cache 命中率。

4. **一等 `runSubagent`、Lifecycle Hooks 与逐轮轨迹观测（M3）**：
   - 平台提供 `runSubagent` 原语：独立隔离上下文窗口、受限工具白名单、继承 `AbortSignal` / 轮次与工具预算 / 子命名空间 `EffectLedger`。
   - 平台提供声明式 `AgentHarnessHooks`（`beforeModelCall` / `afterModelCall` / `beforeToolCall` / `afterToolCall` / `onCompaction`）与逐轮 `AgentRoundTelemetry`（`ttftMs`、`cacheHitRate`、`compactionEvent`、`activatedSkills`、`toolCalls` 耗时与错误分类）。

## 后果

- **正面**：教学技能与个人已核验 Playbook 收口为业界通用 `SKILL.md` 开放生态格式；多轮伴学与长工具链的 Prompt Cache 命中率从根本上不再被动态正则与每轮重算压缩破坏；工具调用与结构化输出可靠性达到 2026 头部 Agent Harness 标准。
- **约束**：新增教学/教研技能一律以 `SKILL.md` 目录声明；禁止再把每轮动态变化的文本塞入 `cache: 'static'` 头部系统消息；`executors/agent-platform/`、`executors/llm-transport/` 与 `executors/teaching/` 均维持 Shrink-Only 行数与语义门禁全绿。
