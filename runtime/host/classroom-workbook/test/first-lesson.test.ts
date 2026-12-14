import { expect, it, vi } from 'vitest';
import { derivationId, storeSettledValue } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { openStudio } from '../../companion/sessions.ts';
import { slotType, stableId, studioHost, studioLearner, studioModule, teachingRead } from '../../core/identity.ts';
import { syncWorkspaceRouteAuthorization } from '../../core/settings.ts';
import { prepareClassroomHandout } from '../../knowledge/classroom-prep.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';

type Room = Awaited<ReturnType<Awaited<ReturnType<typeof openStudio>>['classrooms']['start']>>;
const topic = '冰面上的惯性';
const root = '/api/classrooms';

it.each(['start', 'prep'])('MAN-252 %s opens a single first lesson and offers a live review only tomorrow', async mode => {
  await withLearnerDatabase(studioLearner, async db => {
    const activity = await studioModule('activity');
    const config = openStudioTestConfig('man252-');
    config.writeSettings({ version: 2, ...mockProviderSettings({ credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7' }) });
    const sessions = await openStudio(db, activity);
    const organizer = openOrganizer(db, activity, await studioModule('plan'));
    const server = await startStudioHttp(db, { organizer }, { sessions });
    const api = studioJsonApi<Room & { classroom?: Room }>(server.origin);
    const getToday = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(server.origin);
    const review = async () => {
      const result = await getToday('GET', '/api/today?timeZone=Asia%2FTokyo');
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body.firstLessonReview;
    };
    const deliver = async (room: Room) => {
      expect(room.generation).toBe('pending');
      const host = studioHost(db);
      const turn = await host.snapshot(tx => teachingRead(tx).fact(room.sessionId, { mode: 'following' }));
      expect(JSON.stringify(turn.value).includes('isDay1FirstLesson=true')).toBe(Boolean(room.isDay1FirstLesson));
      const longId = 'first-lesson-explanation-block-0123456789abcd';
      const blocks = [
        { id: longId, kind: 'explanation', title: '直觉', markdown: '阻力趋于零时，速度保持不变。' },
        { id: 'b', kind: 'explanation', title: '边界', markdown: '改变速度需要合外力。' },
        { id: 'c', kind: 'question', title: '检验', snapshot: { kind: 'rubric', prompt: '冰面无摩擦时会怎样？' } },
        { id: 'd', kind: 'question', title: '加练', snapshot: { kind: 'rubric', prompt: '换成木板呢？' } },
      ];
      await host.lockedTx(tx => tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
        kind: 'publish', previous: null, id: derivationId(stableId('man252-reply', room.id)),
        slotType, key: room.sessionId, deriver: 'fixture', scope: {},
        manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
        value: { classroomPlan: blocks.map(b => b.title), classroomHandout: { blocks } },
      }, { onSlotChanged: async () => {} })));
      const ready = await api('GET', [root, room.id].join('/'));
      expect(ready.status, JSON.stringify(ready.body)).toBe(200);
      return ready.body.handout?.blocks.map(b => b.id);
    };
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-03-01T14:58:00Z');
    try {
      const input = { topic, minutes: 25, requestId: 'man252-first' };
      const path = mode === 'start' ? root : root + '/prep';
      const started = await api('POST', path, input);
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const room = started.body.classroom ?? started.body;
      expect(room).toMatchObject({ isDay1FirstLesson: true, minutes: 3 });
      expect(room).toMatchObject({ handoutSource: 'fallback', handoutDegraded: true, handoutReady: false });
      expect(room.handout?.blocks.length).toBeLessThanOrEqual(3);
      expect(room.handout?.blocks.map(b => b.kind)).toEqual(['explanation', 'question']);
      const custom = await api('POST', path, {
        ...input, requestId: 'man252-custom', isDay1FirstLesson: true,
        blocks: Array.from({ length: 4 }, (_, i) => ({ kind: 'explanation', id: 'b' + i, title: '自选', markdown: '讲义' })),
      });
      expect(custom.status, JSON.stringify(custom.body)).toBe(202);
      const supplied = custom.body.classroom ?? custom.body;
      expect(supplied).toMatchObject({ handoutSource: 'caller', handoutDegraded: false, handoutReady: true });
      expect(supplied.handout?.blocks).toHaveLength(4);
      expect(supplied.isDay1FirstLesson).toBeUndefined();
      const longId = 'first-lesson-explanation-block-0123456789abcd';
      expect(room.generation).toBe('ready');
      expect(room.steps.map(step => step.id)).toEqual(room.handout?.blocks.map(b => b.id));
      expect(room.activeStepId).toBe(room.steps[0]!.id);
      const op = mode === 'start' ? 'finish' : 'archive';
      const closed = await api('POST', [root, room.id, op].join('/'), { requestId: 'man252-close', expectedRev: room.rev });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.isDay1FirstLesson).toBe(true);
      const second = await api('POST', root, { ...input, requestId: 'man252-second', isDay1FirstLesson: true });
      expect(second.status).toBe(202);
      expect(second.body.isDay1FirstLesson).toBeUndefined();
      expect(second.body.minutes).toBe(25);
      expect(await deliver(second.body)).toEqual([longId, 'b', 'c', 'd']);
      expect(await review()).toBeNull();

      vi.setSystemTime('2026-03-01T15:02:00Z');
      if (mode === 'start') {
        const archived = await api('POST', [root, room.id, 'archive'].join('/'), {
          requestId: 'man252-archive', expectedRev: closed.body.rev,
        });
        expect(archived.status).toBe(200);
      }
      expect(await review()).toMatchObject({ title: '明天验一验', classroomId: room.id, prompt: expect.stringContaining(topic) });
      vi.setSystemTime('2026-03-02T15:02:00Z');
      expect(await review()).toBeNull();
      vi.setSystemTime('2026-03-02T03:02:00Z');
      if (mode === 'start') await mutateFactAccess(db, room.id, { retract: true });
      else await mutateFactAccess(db, room.sessionId, { purpose: ['storage'] });
      expect(await review()).toBeNull();
    } finally {
      vi.useRealTimers();
      config.close();
      await server.close();
    }
  }, { postgres: false });
}, 30_000);

it.each(['model', 'unconfigured', 'unavailable', 'failed'])('MAN-270 direct first lesson is writable with %s', async mode => {
  await withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('man270-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    const requests: string[] = [];
    const markdown = '冰球在无摩擦水平冰面上滑行，合力为零，速度不变。';
    const prompt = '若冰球初速度为 2 m/s，3 秒后速度是多少？';
    const blocks = [
      { id: 'ice', kind: 'explanation', title: '冰球的惯性', markdown },
      { id: 'extra', kind: 'explanation', title: '边界', markdown: '有阻力时速度会变。' },
      { id: 'try', kind: 'question', title: '试一试', snapshot: { kind: 'short-answer', prompt },
        gradingKey: { expected: '2 m/s', explanation: '没有合外力，速度保持不变。' } },
      { id: 'more', kind: 'question', title: '再试', snapshot: { kind: 'rubric', prompt: '换成木板呢？' } },
    ];
    const model = await startMockServer((_req, res, body) => {
      requests.push(body);
      if (mode === 'failed') {
        res.writeHead(400).end();
        return;
      }
      const message = { role: 'assistant', content: JSON.stringify({ blocks }) };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        model: 'fixture-model', choices: [{ message, finish_reason: 'stop' }],
      }));
    });
    if (mode !== 'unconfigured') config.writeSettings({ version: 2, ...mockProviderSettings({
      baseUrl: model.origin + '/v1', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
    }) });
    if (mode === 'model' || mode === 'failed') await syncWorkspaceRouteAuthorization();
    const sessions = await openStudio(db, await studioModule('activity'));
    const server = await startStudioHttp(db, {}, { sessions });
    const api = studioJsonApi<Room & { classroom?: Room }>(server.origin);
    try {
      const input = { topic, rationale: '冰球以 2 m/s 滑上光滑水平冰面。', minutes: 25, requestId: 'man270-first' };
      const { status, body } = await api('POST', root, input);
      expect(status, JSON.stringify(body)).toBe(202);
      expect(body).toMatchObject({ isDay1FirstLesson: true, minutes: 3, generation: 'ready' });
      const ids = body.handout!.blocks.map(b => b.id);
      expect(ids).toHaveLength(2);
      expect(body.steps.map(step => step.id)).toEqual(ids);
      expect(body.activeStepId).toBe(ids[0]);
      const text = JSON.stringify(body.handout);
      expect(text).not.toContain('先用一个极简特例');
      if (mode === 'model') {
        expect(requests).toHaveLength(1);
        expect(requests[0]).toContain('isDay1FirstLesson=true');
        expect(requests[0]).toContain(input.rationale);
        expect(text).toContain(markdown);
        expect(text).toContain(prompt);
        expect(ids).toEqual(['ice', 'try']);
      } else {
        expect(requests.length > 0).toBe(mode === 'failed');
        expect(text).toContain('自查');
        expect(text).toContain(input.rationale);
      }
      const calls = requests.length;
      expect((await api('POST', root, input)).body.id).toBe(body.id);
      expect(requests).toHaveLength(calls);
      if (mode === 'model') {
        const longContent = '前置背景条件说明。'.repeat(50) + '尾部核心问题与作答依据：电阻 R=0.4 Ω 时的安培力计算。';
        const prepared = await prepareClassroomHandout(
          { topic, isDay1FirstLesson: true, currentLearningObject: { title: '长作答记录', content: longContent } },
          {
            requestId: 'man270-long-object',
            loadProvider: async () => mockProviderSettings({
              baseUrl: model.origin + '/v1', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
            }),
          },
        );
        expect(prepared.source).toBe('model');
        expect(requests.at(-1)).toContain('尾部核心问题与作答依据：电阻 R=0.4 Ω 时的安培力计算。');
      }
      const path = [root, body.id].join('/');
      expect((await api('GET', path)).body.steps).toEqual(body.steps);
      const stored = await studioHost(db).snapshot(tx => teachingRead(tx).fact(body.id, { mode: 'following' }));
      expect(stored.value).toMatchObject({ steps: body.steps });
      expect(stored.value).not.toHaveProperty('isDay1FirstLesson');
      expect(stored.value).not.toHaveProperty('pending');
      const submitted = await api('POST', [path, 'blocks', ids[1], 'submit'].join('/'), {
        requestId: 'man270-answer', answer: '2 m/s',
      });
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
      expect(submitted.body.classroom?.handout?.blocks[1]?.status).toBe('answered');
      if (mode === 'model') {
        const secondRationale = '光滑水平导轨间距 L=0.5 m，导轨一端接电阻 R=0.4 Ω，求安培力。';
        const second = await api('POST', root, {
          topic: '磁场中导体棒的运动', rationale: secondRationale, minutes: 15, requestId: 'man270-second',
        });
        expect(second.status, JSON.stringify(second.body)).toBe(202);
        const turnFact = await studioHost(db).snapshot(tx => teachingRead(tx).fact(second.body.sessionId as never, { mode: 'following' }));
        expect(JSON.stringify(turnFact.value)).toContain(secondRationale);
      }
    } finally {
      await server.close();
      await model.close();
      config.close();
    }
  }, { postgres: false });
}, 30_000);
