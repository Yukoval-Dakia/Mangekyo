import { expect, it, onTestFinished, vi } from 'vitest';
import { runCompanionAgent as runStudyAgent } from './skills/companion-skill.ts';
import { bodyOf, chatReply, deps, toolCall, watchFetch } from './test/chat.ts';

it('blocks private search fragments and continues the reply when the audit times out', async () => {
  const approved = ['高中圆周运动受力分析', '牛顿第二定律', '30 分钟'];
  const queries = [
    '张三 圆周运动', '沿弧走 圆周运动', '72分 圆周运动', 'TOKEN42 friction', '138 0013 8000', 'learner@example.com',
    '11010119900101001X', '私人资料甲', '物理审核超时', ...approved,
  ];
  const audited: string[] = [];
  const auditBodies: Record<string, unknown>[] = [];
  let round = 0;
  let auditTimeout = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    if (ms !== 8_000) return realTimeout(ms);
    auditTimeout = new AbortController();
    return auditTimeout.signal;
  });
  onTestFinished(() => { timeout.mockRestore(); });
  const send = watchFetch().mockImplementation(async (url, init) => {
    if (url === 'https://api.exa.ai/search') return Response.json({ results: [] });
    const body = bodyOf(init);
    if (body.messages[0].content.startsWith('判断检索词')) {
      auditBodies.push(body);
      const { query } = JSON.parse(body.messages[1].content);
      audited.push(query);
      if (query === '物理审核超时') {
        auditTimeout.abort(new DOMException('Public search audit timed out', 'TimeoutError'));
        init?.signal?.throwIfAborted();
      }
      return chatReply(approved.includes(query) ? 'ALLOW' : 'DENY');
    }
    const query = queries[round++];
    return chatReply(query ? [toolCall(`search-${round}`, 'exa_search', { query })] : '已查证。');
  });
  const result = await runStudyAgent([{ role: 'user', content: '姓名：张三, 原答:(沿弧走). PrivateToken42. 成绩：72。牛顿第二定律，30 分钟。' }], {
    ...deps, toolCallBudget: queries.length,
    tools: { allowSearch: true, checkPublicQuery: true, exaApiKey: 'fixture' },
  });
  const sent = send.mock.calls.filter(([url]) => url === 'https://api.exa.ai/search').map(([, init]) => bodyOf(init).query);
  expect(audited).toEqual(['沿弧走 圆周运动', '72分 圆周运动', 'TOKEN42 friction', '私人资料甲', '物理审核超时', ...approved]);
  expect(auditBodies).toHaveLength(8);
  expect(auditBodies.every(body => body.max_tokens === 1024 && !('max_completion_tokens' in body))).toBe(true);
  expect(timeout).toHaveBeenCalledWith(8_000);
  expect([sent, result.message]).toEqual([approved, '已查证。']);
});
