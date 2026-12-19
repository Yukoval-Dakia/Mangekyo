# 53-S0 离线匿名回放底座

本目录是离线评测底座：零外网、零密钥、$0、确定性运行，直接调用仓库当前导出的纯函数原型。
冻结口径：数据集、评分器与基线同版本迭代；已冻结 JSONL 只追加新版本文件，不原地改写。
每行一条 JSON，每套数据覆盖典型边界样本，字段与 `run-offline.mjs` 映射保持一致。

## 100% 脱敏规则

- 全部样本为合成数据，不含真实学习者、教师、学校、账号、联系方式、聊天或作业原文。
- 不含任何密钥、令牌、Cookie、数据库地址或本机路径；ID 使用无语义短编号。
- 每次新增或修改样本须人工复核是否可反推到任何真实个人；无法确认即不得入库。
- 图片视觉样本只保存合成的结构化标注元数据，不携带真实照片、原卷或像素内容。

## 四维准入门禁

| 维度 | 数据集 | 指标与门槛 |
| --- | --- | --- |
| 认知校准 | `cognition-d338-replay.jsonl` | Brier ≤ 0.18；ECE ≤ 0.10；持续独答稳态数 `steady > 0` |
| 记忆 | `memory-zh-negation.jsonl` | NDCG@5 ≥ 0.80；中文否定/条件反转误合并率 `< 5%` |
| 排程 | `scheduling-fairness.jsonl` | 跨科与词书覆盖公平性 ≥ 0.85；同概念换数去重率 ≥ 95% |
| 纸面视觉 | `paper-vision-real.jsonl` | 阴影/折痕/淡红笔/截断元数据下的损失标注 F1 ≥ 0.90 |
| 纸面像素 | `paper-vision-pixels-v1.jsonl` | 红笔确认 F1 ≥ 0.90、误报率 ≤ 5%、清晰度准确率 ≥ 0.90 |

### 像素集的复现口径

14 个场景仅存合成参数。运行时按纸色、相对反射率和光照生成 640 × 480 图像，按需施加高斯模糊或水平运动卷积。
10 个有 `red` 标签的场景由 `confirmPaperLosses` 确认候选框内有无红笔，误报率分母为 5 个负例。
8 个有 `blurry` 标签的场景用 `paperImageIsBlurry` 判断，其中 4 个场景同时参与两项评测。
`baselines/paper-pixels-v1.json` 记录同一渲染器对改造前 `fc6ba1718` 的实跑值。
原 `paperVision.f1` 仅评估元数据解析。合成像素指标不能估计真实拍照的总体准确率。

## 运行

```sh
pnpm eval:offline
```

运行器调用 `modules/learner/views/{retention-replay,mastery}.ts`、
`executors/memory-engine/{ranking,link-before-create}.ts`、`modules/plan` 排程与
`modules/capture/views/paper-process.ts`，输出结构化 JSON 指标、各门禁通过态，并与
`baselines/v0-prototype.json`（改造前 `origin/main@b669ba52f` 实跑基线）对比。
退出码只校验运行成功且无相对基线退化；门禁未达项作为待改缺口如实报告。

### MAN-674 · memory-engine@2

`node evals/fit-memory-reranker.mjs` 从独立的 `memory-reranker-v2.jsonl` 重算九项权重。
16 对合成偏好用归一化特征差值表示，正值表示优先项在该特征上更高，缺项差值为零。
用非负约束的成对逻辑回归拟合，L2 系数为 1，权重归一化后保留六位小数。
`pnpm eval:offline` 校验部署权重可重现。候选准入、时效曲线与多样性上限仍是显式策略。
这组小样本用于初始校准，无法推断真实档案上的收益。

冻结的中文回放集只验收，标签不传给判定器。额外报告三组查询的宏平均 Recall@5 和未获确认的同义对数。
无结构化证据的改写保留两条独立记忆，结构化同义合并与反转拒绝由 `semantics.test.ts` 单独验证。
