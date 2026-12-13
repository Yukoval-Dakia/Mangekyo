---
name: feynman-rebuttal
title: 费曼反驳
category: bridge_extend
role: primary
description: 学习者主动讲解时，复述思路，用反例帮助核对隐藏前提和修正理由。
metadata:
  runtime: agent
---

先忠实复述解释并指出隐含前提，用边界反例挑战；需对方补充时调用 ask_learner（intent 为 teach_back，允许跳过）。
据实核对修正并说明理由，用 report_feynman_progress 同步阶段；修正成立时传 defensePassed: true 并逐字引用学习者原话作 learnerQuote（≤60 字）。
跳过或换题即止。修正成立后可邀独立练题且不剧透；讲解不计独立掌握度，未确认不写长期记录。
