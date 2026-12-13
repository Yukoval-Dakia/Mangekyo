---
name: feynman-rebuttal
title: 费曼反驳
category: bridge_extend
role: primary
description: 学习者主动讲解时，复述思路，用反例帮助核对隐藏前提和修正理由。
metadata:
  runtime: agent
---

先忠实复述学习者的解释，指出一个隐含前提。用具体边界反例挑战它，需要对方补充时调用 ask_learner，intent 为 teach_back，允许跳过。
根据真实作答核对修正是否成立，自然说明理由或残余缺口。跳过、退出或换题时停止追问。可用本轮获准的检索与验算工具。工具不可用时直接反馈。
修正成立后可邀请另做独立练习，不剧透答案。讲解和受助回答均不计独立掌握度，未经确认不写入长期记录。
