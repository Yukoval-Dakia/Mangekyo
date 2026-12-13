import { expect, it, vi } from 'vitest';
import {
  factId, listEffectReceipts, listLiveFactRows, readCurrentValueDerivations, recordCompletedEffect, stableId,
} from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { openStudio } from '../../companion/sessions.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openIntake } from '../../core/intake.ts';
import { curiosityOwner } from '../curiosity.ts';
import { createStudioCritiqueRoutePack } from '../studio-critique-routes.ts';
import { openTextbook } from '../textbook.ts';

const wilderness = '/api/curiosity/wilderness';
const questions = '/api/me/open-questions';
const topic = '复数乘法';
const question = '复数乘法和向量旋转是什么关系？';
const day = 86_400_000;

it('MAN-246 shares one isolated drawer and quiet period across actual textbook, classroom and studio reads', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const hooks = createStudioCommandHooks();
    const textbook = openTextbook(db, await studioModule('content'), hooks);
    const classrooms = openClassrooms(db, await studioModule('activity'), hooks);
    const care = openCarePause(db, await studioModule('companion'));
    const server = await startStudioHttp(db, {
      textbook, routePacks: [createStudioCritiqueRoutePack({ db })],
    }, { sessions: { classrooms } });
    const api = studioJsonApi<{
      questions: { id: string; rev: number; question: string }[];
      curiosityEcho: { topic: string; purpose: string[] } | null; echo: unknown; notes: unknown[];
    }>(server.origin);
    const get = async (path: string) => {
      const result = await api('GET', path);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body;
    };
    const now = Date.parse('2026-03-01T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(now);
    try {
      const page = await textbook.create({
        learner: studioLearner, requestId: 'echo-page', clientEditSeq: 1, purpose: ['storage', 'teaching'],
        page: { title: '几何', blocks: [{ id: 'intro', parentId: null, body: { kind: 'text', text: '观察旋转。' } }] },
      });
      await textbook.linkConcept({ learner: studioLearner, id: page.id, requestId: 'echo-link', title: topic });
      const room = factId(stableId('room'));
      const sessionId = factId(stableId('origin'));
      const ownerId = curiosityOwner(studioLearner);
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, sessionId, 'activity.studyTurn', {
          sessionId, parentId: null, answer: '开课', caseId: 'companion', model: 'm', baseUrl: 'http://x',
          classroom: { mode: 'start', evidence: [] },
        });
        await seedStudioFact(tx, tick, room, 'activity.classroom', {
          topic: '平面几何', status: 'archived', sessionId, lastTurnId: sessionId, plans: [],
          steps: [{ id: 'step', title: '从复数乘法看旋转', status: 'skipped' }],
        });
        const legacy = {
          id: 'old', topic: '光的折射', excerpt: '水里弯曲的筷子', tags: [], purpose: ['curiosity'],
          curiosityWilderness: true, createdAt: new Date().toISOString(),
        };
        await recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId, stepKey: 'note:old', label: 'curiosity-note', input: legacy, result: legacy,
        });
      }));
      const bookPath = '/api/textbooks/' + page.id;
      const roomPath = '/api/classrooms/' + room;
      const checkEcho = async (expected: unknown) => {
        for (const path of [roomPath, bookPath]) expect((await get(path)).curiosityEcho).toEqual(expected);
        expect((await get(wilderness)).echo).toEqual(expected);
      };
      await api('POST', '/api/studio-critique/projects', { op: 'create', title: topic, goal: '写一篇短文' });
      const added = await api('POST', questions, { action: 'add', question });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      expect((await api('POST', questions, { action: 'add', question, grade: 1 })).status).toBe(400);
      expect((await api('POST', questions, { action: 'add', question, purpose: 'teaching' })).status).toBe(400);
      expect((await api('POST', wilderness, { topic: '微积分', excerpt: '面积', tags: ['积分'] })).status).toBe(201);
      const all = (await get(questions)).questions;
      expect(all).toHaveLength(2);
      const q = all.find(entry => entry.question === question)!;
      expect(q.rev).toBe(1);
      // 仅更新 tags 与清空 tags 均能通过校验并持久化，且影响回声关键词匹配。
      const tagged = await api('POST', questions, { action: 'update', id: q.id, expectedRev: 1, tags: ['相量旋转', '欧拉'] });
      expect(tagged.status, JSON.stringify(tagged.body)).toBe(201);
      const updatedQ = (await get(questions)).questions.find(entry => entry.id === q.id)! as {
        id: string; rev: number; tags?: string[];
      };
      expect(updatedQ.rev).toBe(2);
      expect(updatedQ.tags).toEqual(['相量旋转', '欧拉']);
      expect((await get(wilderness)).notes).toHaveLength(3);
      await checkEcho(null);
      vi.setSystemTime(now + 7 * day);
      expect((await get(wilderness + '?keywords=相量旋转')).echo).toMatchObject({ sourceKind: 'open_question', noteId: q.id, rev: 2 });
      const cleared = await api('POST', questions, { action: 'update', id: q.id, expectedRev: 2, tags: [] });
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(201);
      const clearedQ = (await get(questions)).questions.find(entry => entry.id === q.id)! as {
        id: string; rev: number; tags?: string[];
      };
      expect(clearedQ.rev).toBe(3);
      expect(clearedQ.tags).toBeUndefined();
      const expected = expect.objectContaining({ sourceKind: 'open_question', noteId: q.id, rev: 3, topic: question });
      await checkEcho(expected);
      const echo = (await get(bookPath)).curiosityEcho!;
      expect(isCuriosityIsolated(echo)).toBe(true);
      const config = openStudioTestConfig('echo-', {}, { intake: true });
      try {
        const accountRevision = '00000000-0000-4000-8000-000000000001';
        const settings = mockProviderSettings({ credentialRevision: accountRevision });
        config.writeSettings({ version: 2, ...settings });
        const { activeProviderId: providerId, baseUrl, protocol, model, reasoningEffort } = settings;
        const route = { providerId, baseUrl, protocol, model, reasoningEffort, accountRevision };
        const studio = await openStudio(db, await studioModule('activity'));
        const intake = openIntake(db, await studioModule('capture'), await studioModule('content'));
        const prompt = '【好奇心旷野 · 几何】\n' + echo.topic;
        const saved = await intake.capture({
          requestId: 'echo-intake', purposePreset: 'turn_only', deletionWatermark: '0',
          filename: 'question.txt', bytes: Buffer.from(prompt),
        });
        if (!('id' in saved)) throw new Error('缺少仅本轮材料');
        const session = await studio.start('companion', 'echo-chat', prompt, { id: saved.id, mode: 'ask' }, [], route);
        expect(session).toMatchObject({ privacyProfile: 'turn_only', backgroundUnderstanding: { allowed: false } });
      } finally { config.close(); }
      expect((await get(bookPath + '?rev=1')).curiosityEcho).toBeNull();
      expect((await get(wilderness + '?keywords=折射')).echo).toMatchObject({ sourceKind: 'legacy_note', noteId: 'old' });
      await care.pause('quiet');
      await checkEcho(null);
      await care.resume();
      await checkEcho(expected);
      expect((await api('POST', '/api/curiosity/echo/dismiss', {})).status).toBe(200);
      vi.setSystemTime(now + 21 * day - 1);
      await checkEcho(null);
      vi.setSystemTime(now + 21 * day);
      await checkEcho(expected);
      await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, stableId('exam'), 'plan.rule', {
        kind: 'exam', date: new Date(Date.now() + 2 * day).toISOString(),
      }, ['storage'])));
      await checkEcho(null);
      expect((await get(wilderness + '?hoursToExam=999')).echo).toBeNull();
      vi.setSystemTime(now + 24 * day);
      await checkEcho(expected);
      expect((await api('POST', questions, { action: 'archive', id: q.id, expectedRev: clearedQ.rev })).status).toBe(201);
      await checkEcho(null);
      await host.snapshot(async tx => {
        const rows = await listLiveFactRows(tx, { purpose: 'curiosity' });
        expect(rows).toHaveLength(2);
        expect(rows.every(row => isCuriosityIsolated(row) && row.type === 'learner.openQuestion')).toBe(true);
        expect(await listLiveFactRows(tx, { types: ['learner.openQuestion'], purpose: 'teaching' })).toEqual([]);
        expect(await listLiveFactRows(tx, { types: ['plan.today', 'plan.task', 'learner.openQuestion'], purpose: 'storage' })).toEqual([]);
        expect(await readCurrentValueDerivations(tx, forecastType, 1)).toEqual([]);
        expect(await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: ['curiosity-note'] })).toHaveLength(1);
      });
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  }, { postgres: false });
}, 30_000);
