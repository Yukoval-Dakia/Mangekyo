---
name: grounded-corpus
title: 公版原文逐字校验
category: background_research
role: background
description: 命制现代文、古诗文或史料阅读大题时启用，强制使用公版/权威原文源并通过 SHA-256 逐字校验。
---

公版/权威原文 Grounding 与逐字校验（grounded-corpus）：命制现代文、古诗文或史料阅读大题时，必须先从公版语料或权威原文源获取完整可核验选段并落盘来源 URL、版本与 SHA-256 摘要。严禁模型凭记忆补写、删改或杜撰任何原文句子；生成前必须通过逐字校验，并结合目标 ExamSpecProfile 输出 sharedMaterial + parts[] 结构化复合阅读大题。
