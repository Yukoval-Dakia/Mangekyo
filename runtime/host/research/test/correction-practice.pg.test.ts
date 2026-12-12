import { expect } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { questionAssessmentContract, simpleQuestionAsset, studioPgTest, mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { readyVerification, readVerificationContext, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { createDefaultCorrectionAuthority } from '../research.ts';

studioPgTest('订正换数练习须有已核验的关系与题版，正式发放后可打开，重放只发一份', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const { send } = studioTestCommands(db, [activity, content], 'correction-test', 'teaching');
  const id = (key: string) => factId(stableId('correction', key));
  const original = id('original'), variant = id('variant');
  const ref = (key: string) => ({ id: id(key), rev: 1 as Revision, accessEpoch: '0' as Tick });
  for (const [qid, prompt] of [[original, '求 1+0'], [variant, '求 2-1']] as const)
    await send('content.saveQuestion', qid, {
      id: qid, purpose: 'teaching', asset: { ...simpleQuestionAsset('数值题', prompt), ...questionAssessmentContract('1') },
    });
  const edge = {
    kind: 'variant_of', scope: '基础计算', from: { kind: 'question', sourceUse: ref('original') },
    to: { kind: 'question', sourceUse: ref('variant') }, sourceUses: [ref('original'), ref('variant')],
    variant: { familyId: original, relation: 'numbers_only', preserved: ['运算'], changed: ['数值'], spoilsNext: 'none' },
  };
  await send('content.createKnowledgeEdge', 'weak', { id: id('weak'), purpose: 'teaching', edge });
  const host = studioHost(db), wb = openWorkbook(db, activity);
  const authority = createDefaultCorrectionAuthority(wb.issueCorrectionPractice);
  const { tick, recheck } = await readVerificationContext(db, studioLearner, variant);
  const input = {
    correction: {
      originalQuestion: { ...ref('original'), learner: studioLearner, type: 'content.asset', mode: 'pinned' as const },
      source: { ...ref('source'), learner: studioLearner, type: 'activity.workbookCorrection', mode: 'following' as const },
      admittedAt: tick, correctedAt: new Date().toISOString(),
    },
    through: new Date(Date.now() + 60_000).toISOString(),
  };
  const probe = () => host.snapshot(tx => authority.probe(tx, input));
  const issue = () => host.lockedTx(tx => authority.issue(tx, input));
  expect(await probe()).not.toBe('ready');
  await send('content.recordKnowledgeEdgeEvidence', 'proof', { id: id('proof'), purpose: 'teaching', method: 'trusted_source', edge });
  await send('content.createVerifiedKnowledgeEdge', 'strong', {
    id: id('strong'), purpose: 'teaching', edge, verification: ref('proof'),
  });
  expect(await probe()).not.toBe('ready');
  const version = { ...ref('variant'), recheck };
  await seedVerification(db, studioLearner, version, tick, 'content/question-verification', readyVerification(version, '1'), true);
  expect(await probe()).toBe('ready');
  const stale = { ...input, correction: {
    ...input.correction, originalQuestion: { ...input.correction.originalQuestion, accessEpoch: '1' as Tick },
  } };
  expect(await host.lockedTx(tx => authority.issue(tx, stale))).toBe('coverage_unknown');
  const result = await issue();
  if (typeof result === 'string') throw new Error(result);
  expect((await wb.get(result.issuanceId)).questions).toHaveLength(1);
  expect(await issue()).toEqual(result);
  const { rows } = await db.query(
    `SELECT f.type,r.author,c.type AS command, r.data->'questions'->0->'sourceQuestionRef'->>'id' AS variant
     FROM facts f JOIN fact_revs r ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
     JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
     WHERE f.learner_id=$1 AND f.type IN ('activity.workbookPaper', 'activity.retentionPosttest')`, [studioLearner],
  );
  expect(rows).toEqual([{ type: 'activity.workbookPaper', author: 'companion', command: 'activity.saveWorkbookPaper', variant }]);
  const next = { ...input, correction: { ...input.correction, source: { ...input.correction.source, id: id('next') } } };
  expect(await host.snapshot(tx => authority.probe(tx, next))).not.toBe('ready');
  await mutateFactAccess(db, variant, { purpose: ['storage'], bumpEpoch: true });
  expect(await probe()).not.toBe('ready');
});
