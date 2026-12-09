# ADR-0016：跨端呈现运行时归位与 `@mangekyo/contracts` 契约瘦身

2026-12-09｜已采用（在 [ADR-0013](0013-module-five-primitives-and-host-assembly.md) 之上演进；关联 `MAN-90`）。

## 背景

随着 GenUI 2.0–3.6、微画布（`/sandbox/micro-canvas`）与 AgentHarness v2 演进，`packages/contracts/` 的代码行数攀升至 `3,876 / 4,000L`，距上限仅余 `124L`，直接阻塞后续跨包契约演进（`MAN-92`、`MAN-95`/`MAN-96` 与 inline-citations 单源化）。根因在于两类职责混居在纯契约包内：

1. **呈现运行时函数与微画布套件混入契约包**：`packages/contracts/presentation.ts`（`1,359L`）除纯类型与 schema 常量外，还承载了完整的校验器（`checkShape`、`checkBudget`、`validateArtifact`、`validateInteractiveArtifactV1`、`drawingStroke`、`submittedInputIds`、`classifyArtifactPedagogicalRole`）、规范化与安全检查器（`normalizeArtifact`、`verifyArtifactSecurityAndBindings`）、响应式文本插值（`interpolateReactiveText`）、不完整 JSON 流式预览提取（`extractStreamingArtifactPreview`）与交错段落拆分（`splitInterleavedTurn`、`stripArtifactAnchors`）；`packages/contracts/micro-canvas-kit.ts`（`291L`）则承载 CSS/JS 沙箱视觉套件与能力说明书。
2. **多生产层共享依赖**：`modules/{activity,capture,content}`、`executors/teaching`、`runtime/host`、`surfaces/shared` 与 `surfaces/web` 均需要调用上述纯 ES2024 呈现运行时函数，但领域模块与执行器严禁反向依赖 `surfaces/shared/`，因此这些运行时无法整体下放至表面层，也不应继续膨胀 `packages/contracts/` 或 `kernel/`。
3. **历史反向豁免残留**：`surfaces/shared/presentation/host-authority.ts` 长期通过 `scripts/check-structure.mjs` 中的 `LEGACY_SHARED_IMPORTS` 白名单反向导入 `modules/activity/views/assessment-values.ts`。

## 决定

1. **清晰拆分「零依赖纯协议契约」与「零外部依赖呈现运行时」**：
   - **`packages/contracts/`（`@mangekyo/contracts`）**：仅保留零外部依赖的跨包纯类型、品牌类型、轻量类型守卫（如 `isRecord`）与静态 schema/预算常量（如 `artifactSchema`、`artifactLimits`、`MICRO_CANVAS_CSP`、`presentationCatalog`）。`packages/contracts/presentation.ts` 精简至纯契约，移除 `packages/contracts/micro-canvas-kit.ts`，严禁引入转发空壳。
   - **新增 `packages/presentation-runtime/`（`@mangekyo/presentation-runtime`）**：独立承载纯 ES2024 跨端呈现运行时与微画布套件，按职责拆分为：
     - `validator.ts`（结构/预算/v1 绑定校验、教学职责分类、提交位收集、`drawingStroke`）
     - `normalize.ts`（v2 规范化、CSP/沙箱安全规则与 `@calc_*` 绑定校验）
     - `reactive.ts`（`interpolateReactiveText` 响应式变量插值）
     - `streaming.ts`（`extractStreamingArtifactPreview` 不完整流式 JSON 预览恢复）
     - `interleave.ts`（`splitInterleavedTurn` / `stripArtifactAnchors` 正文交错拆分）
     - `micro-canvas-kit.ts`（`MICRO_CANVAS_KIT_CSS`、`MICRO_CANVAS_KIT_SCRIPT`、`GENUI_CAPABILITY_REFERENCE`）

2. **严格单向无环拓扑与零外部依赖约束（由 `scripts/check-structure.mjs` 强执）**：
   - `packages/contracts/` 保持绝对零依赖，**严禁**依赖 `@mangekyo/presentation-runtime`。
   - `packages/presentation-runtime/` **零第三方外部依赖、零 `node:*`、零 `process.env`/网络/存储访问**，仅允许依赖包内相对路径与 `@mangekyo/contracts`；行数硬顶 `2,000L`；已合法登记于 `scripts/ratchet-baselines.json` 的 `approvedPackages.packages`。
   - `kernel/` 保持领域无关内核定位，**严禁**依赖 `@mangekyo/presentation-runtime`；`kernel/src/presentation-contract.ts` 仅继续重导 `packages/contracts/presentation.ts` 的纯契约。
   - `modules/*`、`executors/*`、`runtime/host`、`surfaces/shared` 与 `surfaces/web` 均合法消费 `@mangekyo/presentation-runtime`（领域模块与执行器须通过包名导入，禁止跨包相对路径）。

3. **彻底清除 `surfaces/shared` 历史反向豁免**：
   - 将 `surfaces/shared/presentation/host-authority.ts` 中的 `projectArtifactSubmission` 改为通过参数注入领域提交构造器（由唯一调用方 `runtime/host/classroom-workbook/presentation-store.ts` 传入 `assessmentSubmission`），移除对 `modules/activity/views/assessment-values.ts` 的反向导入，并在 `scripts/check-structure.mjs` 中永久删除 `LEGACY_SHARED_IMPORTS`。
   - **MAN-162 后续迁移**：服务端独占的 `host-authority.ts` 与 `artifact-intent.ts` 已整体迁出 `surfaces/shared/presentation/`，合并归位至 `runtime/host/classroom-workbook/host-authority.ts`（`artifact-intent.ts` 的薄包装并入其中），`surfaces/shared` 不再保留任何 re-export 空壳。

4. **冻结契约精确重签**：
   - 仅对本次刻意拆分的 `packages/contracts/presentation.ts` 重新计算 SHA-256 并更新 `.swarm-contracts/FROZEN.sha256`；其余 23 份冻结契约字节不变。

## 后果

- **正面**：`packages/contracts/` 从 `3,876L` 降至 `2,684L`（`-1,192L`），为后续 `MAN-92`、`MAN-95`/`MAN-96` 与 inline-citations 单源化释放 `1,316L` 纯契约预算；`packages/` 层补齐覆盖率 `>80%` 的独立单元测试；`surfaces/shared` 反向依赖豁免清零；`@mangekyo/kernel` 打包边界更小更纯净。
- **约束**：后续新增纯跨包协议类型归 `packages/contracts/`，新增跨端呈现编译/安全/流式/画布运行时逻辑归 `packages/presentation-runtime/`；两包均永久禁止引入第三方运行期依赖与 Node/浏览器副作用全局对象。
