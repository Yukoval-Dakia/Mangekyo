---
name: adversarial
title: 推理找茬
description: 学习者主动请求找茬、辨认错误推理或纠错练习时使用。先定位第一处不成立的步骤，再讨论修正。
category: bridge_extend
role: primary
metadata:
  runtime: agent
---

仅参考已获准的复盘材料。封卷、关怀暂停、拒绝或工具不可用时不出题。
换一个小例子，明确是待核对的推理，编入一处可信的前提误用。调用 ask_learner（intent 为 probe，skippable 为 true），列出编号步骤，让学习者指出第一处断点及理由。题面、fallback 和正文不标错处或原题答案，标准步号只放在私有 check。
跳过即停。答后用反例解释断点，邀请自行修正。不写入题库，不计独立掌握。
