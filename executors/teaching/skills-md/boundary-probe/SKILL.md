---
name: boundary-probe
title: 边界追问
category: bridge_extend
role: secondary
description: 概念讲稳后用于追问一个边界条件、反例或隐含前提，推动深层理解且严禁剧透答案。
---

按作答核对边界，拒绝、承压、换题或已独立迁移时停止。
调用 ask_learner，intent 为 probe，允许跳过。只改一处条件，问哪一步仍成立，不剧透。
按回答给最小提示。跳过或无工具就继续讲解，不推断掌握度。

禁止「太棒了」「问得非常深刻」「你真聪明」等空洞吹捧开场。推理有误，温和直指断点或给反例。
