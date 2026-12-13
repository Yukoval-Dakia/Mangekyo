import { expect, it } from 'vitest';
import { GENUI_CAPABILITY_REFERENCE } from '@mangekyo/presentation-runtime/micro-canvas-kit';
import { DAY1_PREP_RULES } from '@mangekyo/module-activity/views/classroom';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openStudio } from '../../companion/sessions.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { syncWorkspaceRouteAuthorization } from '../../core/settings.ts';
import { classroomPrepSkill } from '../../knowledge/classroom-prep.ts';

const topic = '双杆模型 R=0';
const root = '/api/classrooms';
const draft = { handoutDegraded: true, handoutReady: false, handoutSource: 'fallback' };
const ready = { handoutDegraded: false, handoutReady: true, handoutSource: 'model' };

it('MAN-289 keeps the full GenUI reference out of the three-minute first lesson', () => {
  const first = classroomPrepSkill.buildPrompt({ topic, minutes: 3, isDay1FirstLesson: true })[0]!.content;
  const regular = classroomPrepSkill.buildPrompt({ topic, minutes: 20 })[0]!.content;
  expect(first).toContain(DAY1_PREP_RULES);
  expect(first).not.toContain(GENUI_CAPABILITY_REFERENCE);
  expect(first).not.toContain('micro_canvas');
  expect(first?.length).toBeLessThan(1000);
  expect(regular).toContain(GENUI_CAPABILITY_REFERENCE);
  expect(regular).toContain('"mkx"');
});

it('MAN-289 retries a failed confirmed start independently and protects concurrent self-check answers', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('man289-');
    const requests: { id: unknown; body: string }[] = [];
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let failing = true;
    const blocks = [
      { id: 'blk-1', kind: 'explanation', title: '速度差', markdown: '先看两杆间的相对运动。' },
      { id: 'blk-2', kind: 'question', title: '检验', snapshot: { kind: 'rubric', prompt: '何时不再有相对运动？' } },
    ];
    const model = await startMockServer(async (req, res, body) => {
      requests.push({ id: req.headers['x-client-request-id'], body });
      if (failing) {
        res.writeHead(400).end();
        return;
      }
      arrived.resolve();
      await release.promise;
      const message = { role: 'assistant', content: JSON.stringify({ blocks }) };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        model: 'fixture-model', choices: [{ message, finish_reason: 'stop' }],
      }));
    });
    config.writeSettings({ version: 2, ...mockProviderSettings({
      baseUrl: model.origin + '/v1', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
    }) });
    await syncWorkspaceRouteAuthorization();
    const sessions = await openStudio(db, await studioModule('activity'));
    const server = await startStudioHttp(db, {}, { sessions });
    type Room = Awaited<ReturnType<typeof sessions.classrooms.start>>;
    const api = studioJsonApi<Room & { items: Room[]; classroom: Room }>(server.origin);
    try {
      const input = { topic, rationale: '左杆初速为 2 m/s', requestId: 'man289-first' };
      const { body: room } = await api('POST', root, input);
      expect(room).toMatchObject(draft);
      const path = root + '/' + room.id;
      const retry = (requestId: string, expectedRev = room.rev) =>
        api('POST', path + '/reprepare-handout', { requestId, expectedRev });
      for (const suffix of ['', '?status=active']) {
        expect((await api('GET', root + suffix)).body.items[0]).toMatchObject(draft);
      }
      const initialId = requests.at(-1)?.id;
      expect(initialId).toBeTruthy();
      const failed = await retry(input.requestId);
      expect(failed.status, JSON.stringify(failed.body)).toBe(200);
      expect(failed.body).toMatchObject({ ...draft, rev: room.rev, handout: room.handout });
      const failureId = requests.at(-1)?.id;
      expect(failureId).not.toBe(initialId);
      failing = false;
      const racing = retry('man289-race');
      await Promise.race([arrived.promise, racing.then(result => { throw new Error(JSON.stringify(result)); })]);
      const submitted = await api('POST', path + '/blocks/blk-2/submit', { requestId: 'man289-answer', answer: '动量守恒' });
      release.resolve();
      expect(submitted.status).toBe(200);
      expect((await racing).status).toBe(409);
      const answered = submitted.body.classroom;
      expect(answered).toMatchObject(draft);
      const success = await retry('man289-retry', answered.rev);
      expect(success.status, JSON.stringify(success.body)).toBe(200);
      expect(requests.at(-1)?.id).not.toBe(failureId);
      expect(requests.at(-1)?.body).toContain(input.rationale);
      expect(requests.at(-1)?.body).toContain('isDay1FirstLesson=true');
      expect(success.body).toMatchObject({ ...ready, id: room.id, rev: answered.rev + 1 });
      const updated = success.body.handout!.blocks;
      expect(updated[0]?.title).toBe('速度差');
      expect(updated[1]?.id).not.toBe('blk-2');
      expect(updated[2]).toEqual(answered.handout!.blocks[1]);
      expect(success.body.steps.map(step => step.id)).toEqual(updated.map(block => block.id));
      expect((await api('GET', path)).body).toMatchObject(ready);
      expect((await api('GET', root + '?status=active')).body.items[0]).toMatchObject(ready);
      const calls = requests.length;
      expect((await retry('man289-retry', answered.rev)).body).toMatchObject(ready);
      expect((await retry('man289-again', success.body.rev)).status).toBe(409);
      expect(requests).toHaveLength(calls);
    } finally {
      release.resolve();
      await server.close();
      await model.close();
      config.close();
    }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 30_000);
