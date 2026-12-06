# ADR-0014：统一内部 AgentPlatform 与 LLM 传输层

2026-12-04｜已采用（取代 [ADR-0009](superseded/0009-editable-agent-loop.md) 与 [ADR-0010](superseded/0010-pi-agent-sdk.md)）。

## 背景

在 v0.14 演进过程中，仓库内先后沉淀出四套独立的 Agent/模型循环（`agent-loop.ts` / `study-agent.ts`、`onboarding-agent.ts`、`runTeachingTurn`、`vision-ocr.ts`），六处重复的 JSON 抽取与修复逻辑，四套独立的 HTTP/看门狗封装，以及七个分散的工具定义岛。`executors/teaching/` 膨胀至近 1.5 万行红线，且 `modules/companion/sessions-studio-host.ts` 在上一轮尚未完成时直接返回 `HTTP 409`，阻断回合内补充输入（steer）。

ADR-0009 确立了“仓库内可控 TypeScript 循环”的方向，ADR-0010 曾选定 Pi Agent Core / Pi AI 作为上层抽象；但在引入多层提示词编排、Qwen3 混合工具检索（BM25 + 同义词 + 向量 RRF）、多模态 Anthropic Messages 转换、确定性 `EffectLedger` 重放、以及 Temporal 单步交接与回合内 `steer`/`followUp` 后，外包两套循环抽象已无必要，且增加双层适配摩擦。

## 决定

1. **抽取纯传输层 `executors/llm-transport/`（`@mangekyo/executor-llm-transport`）**：
   - 仅依赖 `@mangekyo/kernel`，承载 OpenAI Chat Completions 与 Anthropic Messages 协议适配（含 `user` `image_url` 到 Anthropic `image` 块转换）、TTFT 90s / Idle 60s 流式看门狗、5 次指数退避重试、401/402/403 与余额/鉴权快速失败分类、有界响应读取、模型发现（`/v1/models` 与能力目录，含 `reasoningLevels` 门控）、路由与同意校验、本地配置与语音转写。
2. **建设统一底座 `executors/agent-platform/`（`@mangekyo/executor-agent-platform`，≤ 8,000 行）**：
   - **唯一循环 `AgentRunner`**：提供 `runAgent` 与 `runAgentStep`（`stepMode: 'single_step'` 产出可序列化的 `AgentTurnState` 交还 Temporal），原生支持回合内 `SteeringChannel` / `TurnSteeringRegistry`（`steer` 在工具批结算与下一轮 `prepareRound` 之间注入；`followUp` 在退出前排空），通过 `EffectLedgerPort` 保证中断重放零重复计费，内置并发读/写键屏障 `executeToolBatch`、`ThinkingFlusher`、`StreamEventSink`、HTTP 400 无工具回退与 `nudge` 收敛。
   - **唯一结构化与双盲解运行器 `StructuredOutputRunner`**：统一单轮结构化输出、后台推理强度封顶、空内容重试、截断 2x `maxTokens` 重试、1 轮 JSON 自动修复与 `runDualBlindSolve`。
   - **唯一 JSON 修复器 `JsonRepair`**：统一 `<think>` 剥离、围栏提取、LaTeX 转义修复与 `salvageTruncatedArray`。
   - **统一工具注册表 `ToolRegistry` & `PromptComposer` & `ContextManager`**：合并工具元数据与并发策略，内置 `find_tools`（`Intl.Segmenter('zh')` BM25 + 双语同义词 + Qwen3 向量 RRF）与 `open_tool_result`，经由 `McpPort` 隔离 MCP 传输；L0/L1/L2/日期时区/数据隔离提示词编排与两阶段 token 窗口压缩。
3. **能力薄技能化（Thin Skills）**：所有教学、出题、验题、教材、教研、OCR 与冷启动能力均以声明式 `SkillSpec` 挂接于 `AgentPlatform`，不再自建循环或 HTTP 传输。

## 后果

- **正面**：消除四套平行循环、六处 JSON 解析与四套流式包装；原生支持回合内 `steer` 取代 `HTTP 409`；`executors/teaching/` 与 `executors/agent-platform/` 各自稳定控制在 8,000 行以内。
- **纪律**：严禁在 `executors/agent-platform/` 与 `executors/llm-transport/` 之外新增 LLM HTTP `fetch`、第二套 Agent 循环或第二套 JSON 提取器。
