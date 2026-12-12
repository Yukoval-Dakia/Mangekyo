import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mutateFactAccess, questionAssessmentContract, seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { issueGraphQuickPaperResponse } from '../routes.ts';
import { openWorkbook } from '../workbook.ts';

it('仅凭契约关联的题也可组卷，重放先核对来源，撤回后不再入选', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const workbook = openWorkbook(db, await studioModule('activity'));
    const nodeId = factId('01KFS4AAA00000000000000001');
    const questionId = factId('01KFS4AAA00000000000000002');
    const contract = questionAssessmentContract('4');
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, nodeId, 'activity.workspaceEntry', {
        kind: 'concept', title: '加法', body: '求两数之和', basis: [],
      }, ['storage']);
      await seedStudioFact(tx, tick, questionId, 'content.asset', {
        ...simpleQuestionAsset('加法题', '2 + 2 = ?'), ...contract,
        assessment_contract: contract.assessment_contract.map(criterion => ({
          ...criterion, kcLinks: [{ kcId: nodeId, weight: 1, role: 'target', source: 'authored' }],
        })),
      }, ['storage']);
    }));
    const issue = (requestId: string) => issueGraphQuickPaperResponse(db, workbook, nodeId, { requestId });
    const first = await issue('contract-paper');
    expect(first).toMatchObject({ status: 201, body: { questionCount: 1, verificationStatus: 'unverified_ai' } });
    if (!('paperId' in first.body)) throw new Error('未生成试卷');
    expect(await issue('contract-paper')).toMatchObject({ status: 201, body: { paperId: first.body.paperId } });
    await mutateFactAccess(db, questionId, { retract: true });
    await expect(issue('contract-paper')).rejects.toMatchObject({ status: 409 });
    expect(await issue('new-contract-paper')).toMatchObject({ status: 200, body: { kind: 'empty' } });
  }, { postgres: false });
}, 20_000);
