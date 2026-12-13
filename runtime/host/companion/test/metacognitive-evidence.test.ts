import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { type CalibrationBasis, type ClosureContext } from '../metacognitive-evidence.ts';
import { loadTeachingCraft } from '../teach.ts';

const id = (key: string) => factId(stableId('man145', key));
const at = (minute: number) => new Date(Date.UTC(2026, 8, 1, 0, minute)).toISOString();
const closure: ClosureContext = {
  guard: { localHour: 12 },
  submittedAtMs: Date.parse(at(5)) + 3000, focusId: id('a'),
};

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
    const craft = (overrides: Partial<ClosureContext> = {}) =>
      db.snapshot({ learner: studioLearner }, tx => loadTeachingCraft(tx, {
        closure: { ...closure, ...overrides }, slotKey: id('slot'), historyLength: 2, classroom: false, classroomId: id('room'),
        carePaused: false, carePauseId: id('care'), referenceIds: [id('a')], hasCurrentObject: true, sessionId: id('session'),
        hasContextMaterial: true, hasJitEvidence: false, hasJitRefusal: false,
      }));
    const focusId = id('concept');
    expect((await craft({ focusId })).targetConceptState).toBe('untested');
    await attempt('a', 0, 1, '3');
    expect((await craft({ focusId })).targetConceptState).toBe('fragile');
    for (const guard of [{ localHour: 22 }, { localHour: 12, hoursToExam: 24 }]) {
      expect((await craft({ focusId, guard })).targetConceptState).toBeUndefined();
    }
    await write([{ kind: 'create', id: id('claim'), factType: 'learner.workbookSelfEvaluation', purpose,
      data: { attemptId: id('a'), paperId: id('papera'), itemId: 'q', verdict: 'mastered',
        recordedAt: at(2), attemptRef: { id: id('a'), rev: 2 } } }], ++n);
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    await attempt('b', 3, 5, '8');
    expect((await craft()).epistemicCheckNeeded).toBe(true);
    expect((await craft({ guard: { localHour: 22 } })).epistemicCheckNeeded).toBeUndefined();
    expect((await craft({ maySend: fact => fact.ref.id !== id('paperb') })).epistemicCheckNeeded).toBeUndefined();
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
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    await write([{ kind: 'set_purpose', id: id('claim'), expectedRev: 2 as Revision, purpose }], ++n);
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
    expect((await craft({ focusId: id('d'), submittedAtMs: Date.parse(at(7)) })).targetConceptState).toBe('fragile');
    await attempt('c', 6, 8, '9');
    expect((await craft({ submittedAtMs: Date.parse(at(8)) })).independentTransferSolved).toBe(true);
    await write([{ kind: 'set_purpose', id: id('b'), expectedRev: 2 as Revision, purpose: ['storage'] }], ++n);
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
    await write([{ kind: 'set_purpose', id: id('a'), expectedRev: 2 as Revision, purpose: ['storage'] }], ++n);
    expect((await craft()).epistemicCheckNeeded).toBeUndefined();
  }, { postgres: false }));
