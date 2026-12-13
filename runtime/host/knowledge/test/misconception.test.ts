import { expect, it } from 'vitest';
import { factId, listLiveFactRows, stableId } from '@mangekyo/kernel/host-api';
import { buildPocketCheatSheetData } from '@mangekyo/module-plan/views/offline-deliverables';
import { extractTodaySignalsFromC5 } from '@mangekyo/module-plan/views/today-c5-signals';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createLearnerContextAssembler, loadAuthoringBasis } from '../learner-context.ts';
import { examMisconceptions } from '../organizer.ts';
import { readMisconceptions } from '../misconceptions.ts';
import { readElasticSediments } from '../textbook-sediments.ts';

const id = (key: string) => factId(stableId('MAN-303', key));
const conceptId = id('concept'), paperId = id('paper'), attempt = id('submission'), turn = id('turn');
const now = new Date().toISOString();
const purpose = ['storage', 'teaching'];

it('MAN-303 同一错因合并授权证据，出题、活教材、考前口袋卡和同伴同步响应撤权', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const send = host.boundHandler([await studioModule('activity'), await studioModule('learner')], createStudioCommandHooks());
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, conceptId, 'content.asset', {
        kind: 'concept', title: '动量守恒', canonicalName: '动量守恒', aliases: [], merged_into: null,
      }, purpose);
    }));
    await send({
      type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'man303-paper',
      input: { id: paperId, data: {
        title: '物理练习', savedAt: now,
        questions: [{ id: 'q', kind: 'exact', prompt: '动量守恒吗？', answers: ['是'], explanation: '看外力', conceptIds: [conceptId] }],
      } },
    });
    const grant = (id: string) => send({
      type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-' + id, input: { id, expectedRev: 1, enabled: true },
    });
    await grant(paperId);
    await send({
      type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'man303-attempt',
      input: { id: attempt, data: { paperId, requestId: 'man303-answer', submittedAt: now, answers: { q: '否' } } },
    });
    const read = (denied?: string) => host.snapshot(tx => readMisconceptions(tx, f => f.ref.id !== denied));
    expect((await read()).items).toEqual([]);
    await grant(attempt);
    const initial = (await read()).items;
    expect(initial).toHaveLength(1);
    const { id: entity, rule } = initial[0]!.value;
    expect((await read(paperId)).items).toEqual([]);
    await send({
      type: 'activity.recordWorkbookCorrection', purpose: 'storage', requestId: 'man303-correction',
      input: { id: id('correction'), purpose: 'teaching', data: {
        paperId, note: '先画出受力图。', attempt: { id: attempt, rev: 2 }, itemId: 'q',
      } },
    });
    await send({
      type: 'learner.declareCognitiveRebuttal', purpose: 'storage', requestId: 'man303-rebuttal',
      input: { id: id('rebuttal'), teach: true, data: {
        kind: 'execution_slip', conceptId, declaredAt: now, targetSubmissionId: attempt,
      } },
    });
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, turn, 'activity.studyTurn', {
      activeProviderId: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:9901/v1', model: 'test',
      sessionId: turn, parentId: null, caseId: 'companion', answer: '动量守恒需要什么条件？',
      workspaceRevision: 'workspace', accountRevision: '11111111-2222-3333-4444-555555555555',
      currentObject: { kind: 'attempt', id: attempt, rev: 2, basisDigest: 'a'.repeat(64) },
    }, purpose)));
    await send({
      type: 'learner.appendMisconception', purpose: 'storage', requestId: 'man303-dialogue',
      input: { id: turn, rev: 1, accessEpoch: '0' },
    });
    await send({
      type: 'activity.recordInteractiveCheck', purpose: 'storage', requestId: 'man303-check',
      input: {
        checkId: id('check'), turnId: turn, sessionId: turn, intent: 'micro_check', conceptIds: [conceptId],
        promptSummary: '合外力为零吗？', response: { answers: [] }, evidenceTier: 'assisted', outcome: 'correct', occurredAt: now,
      },
    });
    const { items } = await read();
    expect(items).toHaveLength(1);
    expect(items[0]!.value).toMatchObject({ id: entity, status: 'active', rule });
    expect(items[0]!.value.evidenceRefs.map(e => e.kind).sort()).toEqual([
      'correction', 'dialogue', 'interactive', 'rebuttal', 'workbook',
    ]);
    const consumers = () => host.snapshot(async tx => {
      const context = await createLearnerContextAssembler(tx).assemble({
        surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], now,
        recipientCheck: async () => true, timeZone: 'UTC',
      });
      const mistakeCrystals = await examMisconceptions(tx, [conceptId], async () => {});
      expect(mistakeCrystals.map(m => m.rule)).toEqual(extractTodaySignalsFromC5(context).mistakeCrystals.map(m => m.rule));
      expect(await examMisconceptions(tx, [id('outside')], async () => {})).toEqual([]);
      const sheet = buildPocketCheatSheetData({ day: now.slice(0, 10), mistakeCrystals });
      const { anchors } = await readElasticSediments(tx, {
        kind: 'textbook', learner: studioLearner, id: id('page'), rev: 1, accessEpoch: '0', purpose,
        title: '物理', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '动量' } }], references: [],
      }, { b: [{ conceptId, state: 'decaying' }] }, now);
      const author = await loadAuthoringBasis(tx, { conceptId }, () => true);
      return [
        author.context.stickingPoints.find(p => p.kind === 'misconception')?.excerpt, anchors.get('b')?.check,
        sheet.panels[0].items[0]?.detail, context.blocks.find(b => b.id === 'B6')?.items.find(i => i.text === rule)?.text,
      ];
    });
    expect(await consumers()).toEqual(Array(4).fill(rule));
    expect(await host.snapshot(tx => listLiveFactRows(tx, {
      types: ['companion.mistakeCrystal', 'companion.memoryAssertion'],
    }))).toEqual([]);
    const privateTurn = await host.snapshot(tx => createLearnerContextAssembler(tx).assemble({
      surface: 'copilot', privacyProfile: 'turn_only', purposeMask: ['teaching'], now, recipientCheck: async () => true, timeZone: 'UTC',
    }));
    expect(JSON.stringify(privateTurn)).not.toContain(rule);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: turn, held: true }, ['storage'])));
    expect((await read()).items[0]!.value.evidenceRefs.map(e => e.kind).sort()).toEqual(['correction', 'rebuttal', 'workbook']);
    await mutateFactAccess(db, attempt, { purpose: ['storage'], bumpEpoch: true });
    expect(await consumers()).toEqual(Array(4).fill(undefined));
    await mutateFactAccess(db, attempt, { purpose, bumpEpoch: true });
    expect((await read()).items).toEqual([]);
  }, { postgres: Boolean(testDatabaseUrl) }));
