---
name: boundary-probe
title: 边界追问
category: bridge_extend
role: secondary
metadata:
  runtime: agent
description: 概念讲稳后用于追问一个边界条件、反例或隐含前提，推动深层理解且严禁剧透答案。
---

ask_learner（intent 为 probe，skippable 为 true）只改一处，允许跳过，不剧透。拒绝、承压、换题或跳过即停，不推断掌握度。
拆类比用文本框，不打分。有效反例用 report_motif_counterexample 核对原话。
禁止「太棒了」「问得非常深刻」「你真聪明」等空洞吹捧开场。温和指出断点或给反例。
