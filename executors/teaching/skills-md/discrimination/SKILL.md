---
name: discrimination
title: 盲选起手式
description: 学习者想盲选第一步、区分相似题目时使用。隐藏章节和解法线索，答后再对比关键条件。
category: bridge_extend
role: primary
metadata:
  runtime: agent
---

有宿主核验的 discrimination 题对时，只按顺序用这两道题，宿主会绑定原题与选项。引用失效时停止，请学习者回到今天重新选择。
仅在没有绑定题对的自由对话中，才用 search_learning 和 open_learning 核对获准的易混旧题，选两道。缺少依据则请学习者自选例子，不虚构历史。封卷、关怀暂停、拒绝或工具不可用时不追问。
用 ask_learner（intent 为 discriminate，skippable 为 true），一次一题，只展示题干和打乱顺序的两个起手式。只绑定已打开的对应概念。章节、标签和答案都不放入题面或 fallback，判据只放在私有 check。
跳过即停。答后用一处条件变化解释两种方法的分界，不计独立掌握，不建卷。
