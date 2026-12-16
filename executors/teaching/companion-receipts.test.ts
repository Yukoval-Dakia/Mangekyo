import { expect, it } from 'vitest';
import { runCompanionTurn } from './index.ts';
import { deps, responseFrame, sseResponse, stubCompanionPorts, watchFetch } from './test/chat.ts';

it('MAN-480 checks the classroom reply before streaming a commitment without a practice receipt', async () => {
  const guidance = '小明：“' + '想。'.repeat(180) + '”说完了。\nDr. Li uses 3.14 and `x.y`.\n现在我教你如何安排明天的练习。我现在教你怎么准备明天的练习题。假设我明天给你一道练习题，你会怎样解答？你已经安排好了明天的复习。这道题中，小明已经安排好了明天的训练。现在给你一道题：3小时后到站，求平均速度。先看例句。\n    例如：“\n明天我会给你一道练习题。\n”这句话用了将来时。翻译成英语：我明天会给你一道练习题。下面的例句是：我明天会给你一道练习题。明天你们学校会发一道练习题。张老师说明天会给你发练习题。他说明天会给你发练习题。比如：明天我会给你一道练习题。翻成英语：明天我会给你一道练习题。我马上发给你一道练习题：请计算 1+1。你的计划里明天已经安排了复习。预约的书可以保留至周五。小禾已预约一本书。小明修改了学习计划。课表已被小禾调整了。状态显示：明早的锁已解除。“好。”我说“';
  const offer = ['我会给你留一道题”然后走了。', '明天我会通过 example.com 发给你一道练习题。', '明天我会给你发一道[练习题](https://example.com)。', '明天我会给你发一道[练习题？](https://example.com/a_(b)?v=1.2)。', '周末我会给你推一道\n没有提示的 `Python` 练习题。', '【明天】我会给你一道 `Python` 练习题……', '我删了明早的锁，如何恢复？', '我明天帮你调整一下计划。', '我修改了学习计划。', '讲解后我把明早的锁关了。', '我下午帮你调整一下计划。', '我调整了一下计划。', '我把明天的锁关掉了。', '我跟你约好了。', '我帮你预约一下。', '我帮你把明天早上的锁关了。', '明天我们约一次复测。', '给你推一道练习题。', '我会准备一道练习题来帮助你理解这道题。', '明天我会把一道练习题准备好。', '明天我们会安排一次复测。', '我们一起约好了明天。', '我们会修改你的学习计划。', '我讲解完后把明天的锁关了。', '我明天会帮你把计划调好。', '我会准备纸笔、一道练习题来演算这道题。', '我会把一道练习题准备好来帮助你理解这道题。', '先讲思路，然后安排明天的复测。', '我讲完思路后帮你把计划调好。', '我讲解完后改锁。', '明天我会在你的练习册里加一道练习题。', '明天我会给你出三道同类练习题。', '帮你约个时间。', '排一次复测。', '我帮你把明早的锁，关好了。', '明天我会给你……一道题。',
    '预约失败后明天我会再给你一道题。', '我已经安排\u200b好了明天的训练。', '明天我会先讲概念，再给你一道练习题。', '“明天的预约已提交。”', '从明天开始，每天发一道题。', '明天帮你约一下复测。', '明天约练。', '明天帮你约个时间。', '“明天我会给你排一次复测”好吗？', '也就是说：“明天会有一道练习题”！', '\n- [ ] **复测安排在明天**！', '我已修改你的学习计划，', '并加入了一道题。', '明天我会给你一道练习题，'];
  const example = '安排练习时要注意难度。请看[例题](https://example.org/a(b)?x=1.2)。\n- `明天我会给你一道题。`\n```python\nprint("明天我会给你一道题。")\n```\n我会准备一个表格来帮助你理解这道题。我会准备纸笔来演算这道题。我会给你出一个提示——先列方程来解这道题。学习计划里明天安排了复习。课表上明天安排了复测。我会准备一道例题来帮助你理解这道题。我会准备一套题解来帮助你理解这道题。我会准备一个错题本。根据课表，明天安排了复测。我会准备一道例题，帮助你理解。用英语表达：明天我会给你一道练习题。小明说明天会给你发一道练习题。我会给你留一分钟思考这道题。我会给你留一点时间思考这道题。我会给你留出几行空白演算这道题。我会帮你推一个公式来解这道题。我帮你排一下这个算式的计算顺序来解这道题。我会帮你排好思路再做这道练习题。我改了解题计划。我会给你准备解题步骤：先列方程，再求解。Δv=v₂−v₁\n这道题中的小明已安排明天的训练。**讲评。**\n**张三：**“明天我会发题。”“明天我会给你一道题。”这句话的时态是什么？我教你怎样安排明天的练习';
  const frames = (guidance + offer.join('') + example + '并帮你预约明天的复测。\n先看题目。**已记住**这条偏好。\n* **我已起草嘱托草案，** **等你确认**。\n```mkx\n<broken\n```\n图后。尾句').match(/先看题目。[*]|讲评。[*][*]|好。”|./gsu)!;
  watchFetch().mockResolvedValue(sseResponse(frames.map(content => responseFrame({ content })).join('') + responseFrame({}, undefined, 'stop')));
  const deltas: string[] = [];
  const result = await runCompanionTurn('从哪里开始？', [], undefined, {
    ...deps, classroomChat: true, onTextDelta: async text => { deltas.push(text); },
    tools: { workspace: { ...stubCompanionPorts().openWorkspace(), presentationOnly: true } },
  });
  expect(deltas[0]).toEqual(guidance.split('\n')[0]);
  expect(result.message.split(guidance)[1]).toMatch(/^[^”]+”[^。]+。.*【[^】]+】[^。]+…….*”[^”]+？.*[^。]”！.*[*]{2}！.*[*]{2}[^*]+[*]{2}。\n[*] [*]{2}[^*]+[*]{2}。/su);
  expect(result.message).toContain(example);
  expect(deltas.join('')).toEqual(result.message);
  for (const fragment of [...offer, '帮你预约明天的复测', '.com)', '](https://example.com']) expect(result.message).not.toContain(fragment);
});
