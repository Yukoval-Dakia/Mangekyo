import { expect, it } from 'vitest';
import { runStudyAgent } from './study-agent.ts';
import { bodyOf, chatReply, deps, toolCall, watchFetch } from './test/chat.ts';

it('only dispatches agent-written public queries to Exa', async () => {
  const queries = ['张晓雨 圆周运动', '沿弧走 圆周运动', '72分 圆周运动', '私人资料甲', '高中圆周运动受力分析'];
  const sent: unknown[] = [];
  let round = 0;
  watchFetch().mockImplementation(async (url, init) => {
    const body = bodyOf(init);
    if (url === 'https://api.exa.ai/search') {
      sent.push(body.query);
      return Response.json({ results: [{ title: '公开资料', url: 'https://example.test/physics' }] });
    }
    if (!body.tools && body.messages[0].content.startsWith('判断检索词'))
      return chatReply(body.messages[1].content.includes('私人资料甲') ? 'DENY' : 'ALLOW');
    const query = queries[round++];
    return chatReply(query ? [toolCall(`search-${round}`, 'exa_search', { query })] : '已查证。');
  });
  await runStudyAgent([{ role: 'user', content: '姓名：张晓雨，原答：沿弧走，成绩：72。要如何复习？' }], {
    ...deps, runEffect: (step, invoke) => invoke(String(step.index), send => send()),
    tools: { allowSearch: true, checkPublicQuery: true, exaApiKey: 'fixture' },
  });
  expect(sent).toEqual(['高中圆周运动受力分析']);
});
