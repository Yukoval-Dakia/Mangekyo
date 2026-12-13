# ADR-0043：收紧单文件防巨石硬顶（`singleFileMax` 与 `surfacesWebFileMax`）

2026-12-13 ｜ 已采用（Owner 2026-12-13 批准；承接 [ADR-0021](0021-baseline-raise-requires-adr.md)、[ADR-0032](0032-man-204-baseline-gate-hardening.md) 与 [ADR-0040](0040-advisory-package-line-budgets.md)）

## 背景

[ADR-0040](0040-advisory-package-line-budgets.md) 将包级总行数（`lineBudgets`）降级为 `advisory` 软观测模式时，明确以「单文件上限（`lineBudgets.singleFileMax` 与 `lineBudgets.surfacesWebFileMax`）保持严格硬阻断」作为防止单体巨石膨胀的核心防线。

对 `fecbadcf..b86fa3c0`（含 `MAN-276` 合入）的全仓架构审计暴露了一处历史门禁空转：`scripts/ratchet-baselines.json` 中的 `lineBudgets.singleFileMax` 仍停留在早期建仓值 `15000`（逾当前全仓最大单文件 `runtime/host/classroom-workbook/workbook.ts` `1,377L` 与 `runtime/host/knowledge/textbook.ts` `1,340L` 的 10 倍），`lineBudgets.surfacesWebFileMax` 亦停留在 `1650`（高于当前最大 Web 文件 `surfaces/web/src/shell/DeskLens.tsx` `1,085L` 逾 560 行）。这导致在包级预算转为软观测后，单文件硬阻断实质失效，主干已长出 10 枚千行巨石文件。

## 决定

1. 在 `scripts/ratchet-baselines.json` 中将两项单文件硬阻断上限紧贴当前实测最高值收紧并锁死：
   - `lineBudgets.singleFileMax`：`15000` → **`1380`**
   - `lineBudgets.surfacesWebFileMax`：`1650` → **`1100`**
2. 两项单文件上限继续作为 `pnpm check:structure` 的零容忍硬阻断（不受 `lineBudgetsMode: "advisory"` 豁免），严禁以压行或机械搬运绕过。
3. 后续随着千行巨石拆薄票（`MAN-293`、`MAN-296` 及 `textbook.ts` / `record-flow.ts` / `workbook.ts` 拆分）陆续合入，可通过 `pnpm ratchet:down` 或后续基线收紧将两项上限进一步单调压降至 `<= 1,000` 行。

## 回退

如需临时调整单文件硬顶，须按 [ADR-0021](0021-baseline-raise-requires-adr.md) 经新 ADR 说明原因并获 Owner 批准后更新 `scripts/ratchet-baselines.json`；本裁决不改变运行时行为与数据模型。
