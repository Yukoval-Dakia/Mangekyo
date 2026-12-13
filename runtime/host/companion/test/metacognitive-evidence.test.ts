import { expect, it, vi } from 'vitest';
import { readCurrentTeachingFeedback } from '@mangekyo/module-companion/views/teaching-feedback';
import { acknowledgeStartedWork, relayPending } from '../../../../kernel/src/work/index.ts';
import { responseFrame } from '../../../../executors/teaching/test/chat.ts';
import { prepareSessionEvents } from '../stream.ts';
import { openStudio } from '../sessions.ts';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { startMockServer } from './fixtures/studio-http.ts';
import * as pacing from '../../core/dialogue-pacing.ts';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { learningToolsMethod, slotType, stableId, studioLearner } from '../../core/identity.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { earlyClosure, type CalibrationBasis, type ClosureContext } from '../metacognitive-evidence.ts';
import { loadTeachingCraft, teach } from '../teach.ts';

const id = (key: string) => factId(stableId('man145', key));
const at = (minute: number) => new Date(Date.UTC(2026, 8, 1, 0, minute)).toISOString();
const closure: ClosureContext = {
  text: '懂了', history: { outcomes: [], parentReplyAtMs: Date.parse(at(5)), parentLength: 90 }, guard: { localHour: 12 },
  submittedAtMs: Date.parse(at(5)) + 3000, focusId: id('a'),
};

it('只承认长解释后三秒内的收口，明确断言无需计时', () => {
  expect(earlyClosure(closure)).toBe(true);
  expect(earlyClosure({ ...closure, submittedAtMs: closure.submittedAtMs! + 1 })).toBe(false);
  expect(earlyClosure({ ...closure, history: { ...closure.history, parentLength: 2 } })).toBe(false);
  expect(earlyClosure({ ...closure, submittedAtMs: undefined, text: '我完全掌握了' })).toBe(true);
  expect(earlyClosure({ ...closure, history: { parentProbe: true, outcomes: [] } })).toBe(false);
});

it('只从实时教学授权下的自评和下一次独立作答形成话题提醒，撤权立即失效', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity] = await loadStudioTestModules('activity');
    const { send } = studioTestCommands(db, [activity], 'man145-command', 'storage');
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const purpose = ['storage', 'teaching'];
    let n = 0;
    await write([{ kind: 'create', id: id('concept'), factType: 'content.asset', purpose,
      data: { kind: 'concept', canonicalName: '加法', aliases: [], merged_into: null } }], ++n);
    const grant = (key: string) => write([{ kind: 'set_purpose', id: id(key), expectedRev: 1 as Revision, purpose }], ++n);
    const attempt = async (key: string, minute: number, x: number, answer: string) => {
      const paperId = id('paper' + key);
      await send('activity.saveWorkbookPaper', 'paper' + key, { id: paperId, data: {
        title: key, savedAt: at(minute), materialId: null,
        questions: [{ id: 'q', kind: 'numeric', prompt: x + '+1', answer: x + 1, unit: null, tolerance: 0, conceptIds: [id('concept')] }],
      } });
      await grant('paper' + key);
      await displayPaperItems(openWorkbook(db, activity), paperId, 2, ['q']);
      await send('activity.submitWorkbookAttempt', 'attempt' + key, { id: id(key), data: {
        paperId, paperRev: 2, submittedAt: at(minute + 1), requestId: id('request' + key), answers: { q: answer },
      } });
      await grant(key);
    };
    const craft = (text = '懂了', overrides: Partial<ClosureContext> = {}) =>
      db.snapshot({ learner: studioLearner }, tx => loadTeachingCraft(tx, {
        closure: { ...closure, text, ...overrides }, slotKey: id('slot'), historyLength: 2, classroom: false, classroomId: id('room'),
        carePaused: false, carePauseId: id('care'), referenceIds: [id('a')], hasCurrentObject: true, sessionId: id('session'),
        hasContextMaterial: true, hasJitEvidence: false, hasJitRefusal: false,
      }));
    const focusId = id('concept');
    expect((await craft('懂了', { focusId })).targetConceptState).toBe('untested');
    await attempt('a', 0, 1, '3');
    expect((await craft('懂了', { focusId })).targetConceptState).toBe('fragile');
    for (const guard of [{ localHour: 22 }, { localHour: 12, hoursToExam: 24 }]) {
      expect((await craft('懂了', { focusId, guard })).targetConceptState).toBeUndefined();
    }
    expect((await craft('我确定答案是3')).epistemicCheckNeeded).toBe(true);
    expect((await craft('我确定答案是2')).epistemicCheckNeeded).toBeUndefined();
    await write([{ kind: 'create', id: id('claim'), factType: 'learner.workbookSelfEvaluation', purpose,
      data: { attemptId: id('a'), paperId: id('papera'), itemId: 'q', verdict: 'mastered',
        recordedAt: at(2), attemptRef: { id: id('a'), rev: 2 } } }], ++n);
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    await attempt('b', 3, 5, '8');
    expect((await craft()).epistemicCheckNeeded).toBe(true);
    expect((await craft('懂了', { guard: { localHour: 22 } })).epistemicCheckNeeded).toBeUndefined();
    expect((await craft('懂了', { maySend: fact => fact.ref.id !== id('paperb') })).epistemicCheckNeeded).toBeUndefined();
    await write([{ kind: 'set_purpose', id: id('claim'), expectedRev: 1 as Revision, purpose: ['storage'] }], ++n);
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    const turn = {
      caseId: 'companion', parentId: id('parent'), sessionId: id('session'), submittedAtMs: Date.parse(at(2)),
      answer: '我完全掌握了', model: 'test', baseUrl: 'http://localhost', currentObject: {
        kind: 'attempt', id: id('a'), rev: 2, basisDigest: 'a'.repeat(64),
      },
    };
    for (const preset of ['save_only', 'turn_only', 'ephemeral_24h']) {
      await write([{ kind: 'create', id: id(preset), factType: 'activity.studyTurn', purpose,
        data: { ...turn, purposePreset: preset } }], ++n);
      expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    }
    await write([{ kind: 'create', id: id('assertion'), factType: 'activity.studyTurn', purpose, data: turn }], ++n);
    const basis: CalibrationBasis[] = [];
    const checked = await db.snapshot({ learner: studioLearner }, tx => loadTeachingCraft(tx, {
      closure, slotKey: id('slot'), historyLength: 2, classroom: false, classroomId: id('room'),
      carePaused: false, carePauseId: id('care'), referenceIds: [id('a')], hasCurrentObject: true, sessionId: id('session'),
      hasContextMaterial: true, hasJitEvidence: false, hasJitRefusal: false,
    }, basis));
    expect(checked.epistemicCheckNeeded).toBe(true);
    expect(basis).toContainEqual(expect.objectContaining({
      mode: 'pinned',
      fact: expect.objectContaining({ ref: expect.objectContaining({ id: id('paperb'), rev: 2 }) }),
    }));
    await runDialogue(db, activity, 'evaluate');
    // 冻结试卷按 rev 1 授权教学后又被修订到 rev 2 时，校准证据必须保留 pinned 模式，整轮 teach 不被误判为过期。
    const pinnedPaper = {
      title: 'd', savedAt: at(4), materialId: null,
      questions: [{ id: 'q', kind: 'numeric', prompt: '2+2', answer: 4, unit: null, tolerance: 0, conceptIds: [id('concept')] }],
    };
    await write([{ kind: 'create', id: id('paperd'), factType: 'activity.workbookPaper', purpose, data: pinnedPaper }], ++n);
    await displayPaperItems(openWorkbook(db, activity), id('paperd'), 1, ['q']);
    await send('activity.submitWorkbookAttempt', 'attemptd', { id: id('d'), data: {
      paperId: id('paperd'), paperRev: 1, submittedAt: at(5), requestId: id('requestd'), answers: { q: '5' },
    } });
    await grant('d');
    await write([{ kind: 'correct', id: id('paperd'), expectedRev: 1 as Revision, data: { ...pinnedPaper, title: 'd-revised' } }], ++n);
    await runDialogue(db, activity, 'skip', 'man145-pinned-', '我确定答案是5', id('d'));
    await attempt('c', 6, 8, '9');
    expect((await craft('懂了', { submittedAtMs: Date.parse(at(8)), history: {
      parentReplyAtMs: Date.parse(at(8)) - 2000, parentLength: 90, outcomes: [],
    } })).epistemicCheckNeeded).toBeUndefined();
    await write([{ kind: 'set_purpose', id: id('b'), expectedRev: 2 as Revision, purpose: ['storage'] }], ++n);
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    await write([{ kind: 'set_purpose', id: id('a'), expectedRev: 2 as Revision, purpose: ['storage'] }], ++n);
    expect((await craft('我确定答案是3')).epistemicCheckNeeded).toBeUndefined();
  }, { postgres: false }));

async function runDialogue(
  db: Parameters<typeof openStudio>[0], activity: Parameters<typeof openStudio>[1],
  response: 'evaluate' | 'skip', prefix = 'man145-', closeText = '懂了', attemptId = id('a'),
) {
  const config = openStudioTestConfig(prefix);
  const sent: string[] = [];
  const model = await startMockServer((_req, res, body) => {
    sent.push(body);
    const content = body.includes('[[probe:confirmed]]') ? '[[probe:confirmed]]\n没错，和也减一。[[probe:confirmed]]'
      : body.includes('反事实微验') ? '[[probe:ask]]加数减一，和还一样吗？' : '把两个加数放到数轴上，先标出起点，再向右移动。'.repeat(5);
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(responseFrame({ content }, 'test-model', 'stop') + 'data: [DONE]\n\n');
  });
  const resolvePacing = pacing.resolveTurnPacing;
  const clock = vi.spyOn(pacing, 'resolveTurnPacing').mockImplementation((input, question) =>
    resolvePacing({ ...input, timeZone: 'UTC', nowMs: Date.parse('2026-09-01T12:00:00Z') }, question));
  try {
    const accountRevision = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
    const settings = mockProviderSettings({ baseUrl: model.origin, model: 'test-model', credentialRevision: accountRevision });
    const { activeProviderId: providerId, baseUrl, protocol, reasoningEffort } = settings;
    const route = { providerId, baseUrl, protocol, reasoningEffort, accountRevision, model: settings.model };
    config.writeSettings({ version: 2, ...settings });
    config.writeAccess({ version: 1, routes: {
      [providerId]: { enabled: true, baseUrl, protocol, credentialRevision: accountRevision, revision: 'grant-1' },
    } });
    const studio = await openStudio(db, activity);
    await prepareSessionEvents(db);
    const settle = async (turn: string) => {
      await relayPending(db, async (_lane, intent) => {
        const ref = await acknowledgeStartedWork(db, intent, { deriver: learningToolsMethod });
        if (!ref) throw new Error('缺少教学作业');
        await teach(db, ref);
      }, { deriver: learningToolsMethod });
      return db.snapshot({ learner: studioLearner }, async tx =>
        (await readCurrentTeachingFeedback(tx, slotType, turn)).rows[0]?.value);
    };
    const session = await studio.start('companion', `${prefix}start`, '帮我讲一下这题', undefined, undefined, route,
      { kind: 'attempt', id: attemptId, rev: 2 });
    expect(await settle(session.id)).toMatchObject({ action: 'companion_reply' });
    const probe = await studio.answer(session.id, session.id, closeText, `${prefix}close`, undefined, route);
    expect(await settle(probe.currentTurnId)).toMatchObject({ epistemicProbe: true, message: '加数减一，和还一样吗？' });
    const check = sent.find(body => body.includes('反事实微验'));
    expect(check).not.toMatch(/mild_overconfidence|masteryIllusionAlerts|skipped_probe/);
    if (response === 'evaluate') {
      const reply = await studio.answer(session.id, probe.currentTurnId, '不一样，因为一个加数减一，和也减一', `${prefix}reply`, undefined, route);
      expect(await settle(reply.currentTurnId)).toMatchObject({ epistemicOutcome: 'confirmed', message: '没错，和也减一。' });
      return;
    }
    const count = sent.length;
    const skip = await studio.answer(session.id, probe.currentTurnId, '真懂了，先跳过', `${prefix}skip`, undefined, route);
    expect(await settle(skip.currentTurnId)).toMatchObject({ epistemicOutcome: 'skipped_probe', message: '好，先跳过。' });
    expect(sent).toHaveLength(count);
  } finally {
    clock.mockRestore();
    await model.close();
    config.close();
  }
}
