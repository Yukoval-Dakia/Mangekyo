import { expect } from 'vitest';
import { stableId } from '../../core/identity.ts';
import { studioJsonApi } from './fixtures/studio-http.ts';
import { holdSeed, seedStudioFacts, studioPgTest } from './fixtures/studio-pg.ts';
import { openInteraction } from './interactive-harness.ts';

studioPgTest('MAN-698 释义限定当前回答，回看免模型，追问不写主线，暂缓后不可重用', async db => {
  const calls: string[] = [];
  await using host = await openInteraction(db, (round, _, messages) => {
    if (!round) return '先看**割线**。' + '两点相连。'.repeat(38) + '再看*割线*与切线，$x_1$ 的值。';
    calls.push(JSON.stringify(messages));
    return round === 1 ? '**割线**的斜率为 $\\frac{y_2-y_1}{x_2-x_1}$。' : '释义2';
  }, true);
  const id = await host.start('gloss-698', '不会发送的原始提问');
  const before = await host.session(id);
  const api = studioJsonApi<{ version: string; explanation?: string }>(host.origin);
  const ask = (body: object) => api('POST', `/api/sessions/${id}/gloss`, { turnId: id, term: '割线', ...body });
  expect((await ask({ term: '不存在' })).status).toBe(400);
  expect(calls).toHaveLength(0);
  const first = await ask({ occurrence: 1 });
  expect(first.body.explanation).toBe('**割线**的斜率为 $\\frac{y_2-y_1}{x_2-x_1}$。');
  expect(calls[0]).toContain('再看【割线】与切线');
  expect(calls[0]).not.toMatch(/原始提问|先看/);
  const cached = { version: first.body.version, occurrence: 1 };
  expect((await ask(cached)).body).toEqual({ version: cached.version });
  expect((await ask({ ...cached, occurrence: 0 })).status).toBe(409);
  expect(calls).toHaveLength(1);
  expect((await ask({ ...cached, question: '请举例', previous: first.body.explanation })).body.explanation).toBe('释义2');
  expect((await ask({ term: '割线与切线，x_1 的值' })).status).toBe(200);
  expect(await host.session(id)).toEqual(before);
  await seedStudioFacts(db, [holdSeed(stableId('gloss-hold'), id)]);
  expect((await ask(cached)).status).toBe(409);
  expect((await ask({})).status).toBe(409);
  expect(calls).toHaveLength(3);
});
