import { expect, it, vi } from 'vitest';
import { derivationId, storeSettledValue } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { openStudio } from '../../companion/sessions.ts';
import { slotType, stableId, studioHost, studioLearner, studioModule, teachingRead } from '../../core/identity.ts';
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
      expect(room.handout?.blocks.length).toBeLessThanOrEqual(3);
      expect(room.handout?.blocks.map(b => b.kind)).toEqual(['explanation', 'question']);
      const custom = await api('POST', path, {
        ...input, requestId: 'man252-custom', isDay1FirstLesson: true,
        blocks: Array.from({ length: 4 }, (_, i) => ({ kind: 'explanation', id: 'b' + i, title: '自选', markdown: '讲义' })),
      });
      expect(custom.status, JSON.stringify(custom.body)).toBe(202);
      const supplied = custom.body.classroom ?? custom.body;
      expect(supplied.handout?.blocks).toHaveLength(4);
      expect(supplied.isDay1FirstLesson).toBeUndefined();
      const longId = 'first-lesson-explanation-block-0123456789abcd';
      if (mode === 'start') expect(await deliver(room)).toEqual([longId, 'c']);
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
