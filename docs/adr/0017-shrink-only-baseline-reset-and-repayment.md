# ADR-0017：Shrink-Only 行数预算的一次性基线重设与还款义务

2026-12-09｜已采用（在 [ADR-0016](0016-presentation-runtime-and-contracts-slim.md) 之后；关联 `MAN-167`、`MAN-162`）。

> **2026-12-10 更新**：本文「还款义务」中的 `3,093L` 机械还款目标与 v0.18.0 还清期限，已由 [ADR-0023](0023-man-167-repayment-demoted-to-guardrail.md) 降级为护栏；`lineBudgets` 的一次性重设、新上限与 Shrink-Only 语义仍然有效。本文保留当日欠账数字作为历史记录，但不再作为验收门禁。

## 背景

Anti-Goodhart Gate v2 的 Shrink-Only 行数预算（`scripts/ratchet-baselines.json` 的 `lineBudgets`）在 2026-12-09 演化为**镜像棘轮**：`pnpm ratchet:down` 把每个桶的上限压到恰好等于当前实际值，于是全仓 `kernel`、`runtimeTotal`、`surfacesShared`、`surfacesWeb`、6 个 `modules/*`、9 个 `executors/*` **全部 `actual == ceiling`，余量为 0**。任何一行新增都必然违规。

与此同时开发线有 7 个已通过本地门禁的 open PR（`#463` `#466` `#467` `#468` `#469` `#470` `#471`）全部被拦在门外。审计确认了三件事：

1. **对冲不可行**。仓库自己审计过的死代码池（`scripts/no-orphan-wiring.mjs` 的 `LEGACY_ORPHAN_COMMANDS` / `LEGACY_ORPHAN_ROUTES` 存量白名单）实测仅 `211L`，而 7 个 PR 的毛增需求为 `2,484L`，相差约 11.8 倍。「每个 PR 删等量死代码」在当前代码库物理上不可执行。
2. **上限已被手工抬高过**。`scripts/check-structure.mjs` 的 `shrinkScalar` 只在 `actual < ceiling` 时写回，**不存在任何抬高路径**。因此 `origin/main` 上 `chore(ratchet): recalibrate baselines after rebase onto main` 这类提交（`aa5e08e3`、`805f6563`、`5478c04d`）不可能是脚本产物，是手工编辑基线文件。2026-12-09 当日手工抬高合计 **`+478L`**（当日同时压低 `-3,013L`，净 `-2,535L`）。
3. **`lineTargets` 与现实脱节**。`lineTargets` 声明 `runtimeTotal <= 12000`、`modules.content <= 6000`、`surfacesWeb <= 35000`，实际分别为 `39,175`（3.26 倍）、`12,404`（2.07 倍）、`52,684`（1.51 倍）。经 `git log -S` 追溯，这三个数字随 `dabdb0ac`（2026-12-06，`install Anti-Goodhart Gate v2`）一次性写入，**仓库内没有任何文档、ADR 或计算过程给出其依据**。它们是愿景值而非预算，不构成当前上限的合法来源。

## 决定

**一次性、显式、有记录地重设 `lineBudgets`，之后恢复严格 Shrink-Only。**

1. **额度来源 = open PR 的实测净增量**，逐桶用 `git diff --numstat --no-renames origin/main...<branch>` 按 `scripts/check-structure.mjs` 同一分桶规则实测，不取整、不估算。
2. **余量按「实测增量的 5%」计，而非「桶总量的 5%」**。二者相差两个数量级：按桶总量 5% 计会引入 `+7,683L` 与任何 PR 无关的纯余量；按增量 5% 计仅 `+129L`，且仍足以吸收 rebase 时的量测漂移。取后者。
3. **纯搬迁桶（`surfacesShared`）不补余量**：`#467` 使其净减 `-532L`，新上限直接取 `1849 - 532 = 1317`。
4. **本次总账 = 实测需求 + 增量余量 + 当日已手工抬高的 `+478L`**，全部记入还款义务（见下）。此后**任何 PR 不得再夹带 `recalibrate baselines` 手改**；如需再次重设，必须新开 ADR。
5. **本次重设必然是手工编辑基线文件，这是它需要 ADR 的原因**。`pnpm ratchet:down` 只会单向收紧，物理上无法抬高上限（`shrinkScalar` 仅在 `actual < ceiling` 时写回）。因此重设这一步只能手填——这正是它必须由 Owner 批准并记入 ADR、且只能做一次的理由。重设合入后，基线文件重新回到「仅由 `ratchet:down` 写入」的状态。

## 分桶数字

以 `origin/main` = `78c68607` 为基线（已含 `#472`、`#473`、`#475` 的净减）：

| 桶 | 实际 | open PR 实测净增 | 新上限 | 余量 |
|---|---:|---:|---:|---:|
| `runtimeTotal` | 39,175 | +1,021 | 40,248 | +52 |
| `surfacesWeb` | 52,682 | +649 | 53,364 | +33 |
| `surfacesShared` | 1,849 | −532 | 1,317 | 0 |
| `modules.plan` | 8,123 | +287 | 8,425 | +15 |
| `modules.activity` | 12,304 | +224 | 12,540 | +12 |
| `modules.content` | 12,384 | +137 | 12,528 | +7 |
| `modules.learner` | 10,951 | +81 | 11,037 | +5 |
| `modules.companion` | 5,965 | +55 | 6,023 | +3 |
| `executors.teaching` | 9,506 | +32 | 9,540 | +2 |

毛增需求合计 **`2,486L`**，按增量 5% 计的纯余量合计 **`129L`**。`surfacesShared` 的 `-532L` 是 `#467` 带来的独立减重，**不与借入额相抵**（减重是减重，借债是借债，混在一起算会让欠账凭空消失）。各 PR 对应分桶：`#463` `MAN-146`（learner +70 / runtime +67 / companion +55 / web +39 / teaching +7）、`#466` `MAN-116`（web +90）、`#467` `MAN-162`（runtime +524 / shared −532）、`#468` `MAN-100`（plan +287 / runtime +133 / web +39）、`#469` `MAN-107`（web +246 / activity +224 / runtime +77 / teaching +25 / learner +11）、`#470` `MAN-112`（runtime +170 / web +153）、`#471` `MAN-135`（content +137 / web +82 / runtime +50）。

**关于 `#475`（`MAN-144`）释放的 `26L`**：该 PR 在既有上限内落地，**未抬高任何基线**，使 `modules.content` −20、`modules.plan` −4、`surfacesWeb` −2。这 `26L` 的作用是**让三个桶的新上限更低**（相对初版 −20 / −4 / −2），**不是让欠账更少**——借入额由 open PR 的增量决定，与 `main` 当前实际值无关。两者不可混算。

## 还款义务

本次重设借入 **`2,615L`**（毛增需求 `2,486L` + 增量余量 `129L`），连同当日已手工抬高的 `478L`，**合计欠账 `3,093L`**。

- **期限**：v0.18.0 发版前。
- **票**：`MAN-167`。
- **靶点**：`no-orphan-wiring` 存量白名单 `211L`（零风险，先做）；`modules/content` 拆薄（`12,404` → 目标 `6,000`，需设计，主战场）。
- **验收**：`pnpm ratchet:down` 后各桶上限低于本 ADR 的「新上限」列；全套 Anti-Goodhart Gate v2 全绿。
- **纪律**：严禁靠压行、改名、伪 `./facts/*` 导出、新增 `*Ports`/`*Deps` 袋来凑行数。

## 后果

- **正面**：7 个已过门禁的 PR 可以按序合入；「镜像棘轮」退化为治理信号缺失的问题被显式终结；手改基线这条路被 ADR 明令堵死；欠账有数字、有期限、有票。
- **约束**：这是一次**借债**，不是放宽门禁。Shrink-Only 本身不变——`ratchet:down` 仍只会单向收紧。若 v0.18.0 前未还清，下次只能再开 ADR，而第二次的举证责任更重（须先解释为何 `MAN-167` 未完成）。
- **未决**：`lineTargets` 的依据问题本 ADR **不解决**，只记录其不存在。它是愿景值还是预算、要不要改成可推导的目标，另行提案。
- **更正**：`AGENTS.md` 称「10 份现行生效 ADR」，实际为 12 份（本 ADR 生效后 13 份）。随本 ADR 一并更正。
