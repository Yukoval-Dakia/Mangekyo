---
name: formal-verify-mangekyo
description: MAN-679 内核与宿主红线路径的有界 TLA+ 形式化验证（TLC）。
---
# Mangekyo 轻量 TLA+ 形式化验证

## 触发红线
凡改动下列任一路径，合入前**必须**运行并通过 `node scripts/verify-tla.mjs`（普通模式；禁止用 `--syntax-only` 冒充 TLC 验证）：
- `kernel/src/commands/{handle,writes}.ts`
- `kernel/src/work/{demand,effects,wait}.ts`
- `kernel/src/projections/{barrier,capture,p3}.ts`
- `runtime/host/companion/intake-vision.ts`
- `runtime/host/research/research-maintenance.ts`

路径若已迁移，先用 `rg` 定位同职责实现再按红线执行；本技能只做有界协议安全性检查，不替代单元/集成/PG 测试。

## 模型一：`specs/CommandIdempotencyAndRev.tla`
- 代码边界：`kernel/src/commands/handle.ts`（learner 锁、`checkLifetime`、重放/receipt 幂等）、
  `kernel/src/commands/writes.ts`（`expectedRev` 乐观并发、`access_epoch`、tombstone 检查）、
  `kernel/src/lifecycle.ts`（`assertUnburned`、`deletionWatermark`、永久擦除）。
- `.cfg` 有界配置：2 并发写者、2 版本上限（`MaxRev = 2`）、1 擦除者。
- 状态：`{lockHolder, rev, accessEpoch, deletionWatermark, burned, cmdLog, contentHash}`。
- Safety 不变量：
  - `Inv_NoBurnedResurrection`：擦除后墓碑永久化，内容哈希固定擦除哨兵，不能复活/重写。
  - `Inv_IdempotentReceiptStable`：同一 commandId 只落一次唯一版本与 receipt，重放不改状态。
  - `Inv_NoLostUpdate`：版本号等于已提交命令数且互异，内容哈希对应最新已提交版本。
  - `Inv_GrantContinuationSound`：grant 续写须有非零授权 epoch，且绝不在擦除水位后签发。

## 模型二：`specs/ExclusiveEffectAndOcrLock.tla`
- 代码边界：`kernel/src/work/effects.ts`（`effectKey` 状态机 `none -> started -> done | unknown` 与付费发送）、
  `kernel/src/work/demand.ts` / `wait.ts`（`generation` 递增与旧代次失效）、
  `runtime/host/core/intake-vision.ts`（OCR 提交前校验 `job.generation === ref.generation`）、
  `runtime/host/research/research-maintenance.ts`（独占维护租约与 `zeroOutputStreak` 熔断）。
- `.cfg` 有界配置：2 worker、2 模型代次（`MaxGen = 2`）、熔断阈值 `StrikeLimit = 2`。
- Safety 不变量：
  - `Inv_AtMostOncePaidSend`：同一 `effectKey` 最多启动/付费发送一次，终态不再重发。
  - `Inv_NoStaleGenerationCommit`：旧 `generation` 的 OCR/模型结果不能提交到当前代次。
  - `Inv_ExclusiveMaintenanceLease`：维护租约任一时刻最多一个持有者，仅持有者可推进维护。
  - `Inv_CircuitBreakerMonotonic`：`zeroOutputStreak` 单调累积并在阈值锁存熔断，不得回退。

## 本地运行 TLC
```bash
node scripts/verify-tla.mjs --syntax-only   # 仅静态完整性校验，不执行 TLC，不算证明
node scripts/verify-tla.mjs                 # 完整模式：探测 tlc 或 java + tla2tools.jar
```
- 探测顺序：PATH 的 `tlc`；否则 `java` + `TLA2TOOLS_JAR`；再回退 `/usr/local/share/tla2tools.jar` 与 `~/tla2tools.jar`。
  TLC 使用临时 `-metadir`，不污染仓库；未找到运行时则 fail-closed 退出 1 并打印安装指引。
- 安装：将 `tla2tools.jar` 放至上述路径，或 `export TLA2TOOLS_JAR=/absolute/path/to/tla2tools.jar`（需 Java 17+）。
- 手动运行：在 `specs/` 执行 `java -cp "$TLA2TOOLS_JAR" tlc2.TLC -config <Model>.cfg <Model>.tla`。

## 反例排查指南
1. 记录 TLC 报出的违规不变量与完整轨迹（哪个 Action 在哪个状态破坏约束）。
2. 对照代码边界检查：锁/事务串行化、幂等键与 receipt、`expectedRev`/epoch/watermark、generation 比对、租约与熔断更新。
3. 修正代码或模型后重跑完整模式；严禁弱化不变量、删除反例分支或用 `--syntax-only` 制造假绿。
4. 将反例沉淀为确定性回归测试，并补跑 `pnpm check:structure` 与相关测试后再提交。
