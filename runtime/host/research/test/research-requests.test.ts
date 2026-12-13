import { expect, it, vi } from 'vitest';
import { factId, learnerId, type Db, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { gradeWorkbook, workbookAttemptType, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { researchPurpose, researchWorksheetType, retentionReviewPermissionType } from '@mangekyo/module-companion/views/research';
import { retentionReviewPermissionId } from '../../knowledge/research-settings.ts';
import { openMemoryNetwork } from '../memory-network.ts';
import { readWorksheetById, retentionReviewAnchor } from '../research-sources.ts';
import { openTransparency } from '../transparency.ts';

const command = vi.fn();
const read = { fact: vi.fn() };
const worksheetId = factId('A'.repeat(26));
const attemptId = factId('B'.repeat(26));
const paperId = factId('C'.repeat(26));
const tx: ReadTransaction = { learner: learnerId('F'.repeat(26)), query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) };
vi.mock('../../core/identity.ts', async original => ({
  ...await original<object>(), storageRead: () => read, studioModule: async () => ({}),
  studioHost: () => ({ boundHandler: () => command }),
}));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<object>(), resolveWorkPublication: async () => ({ factId: worksheetId }),
}));
vi.mock('../../knowledge/research-settings.ts', async original => ({
  ...await original<object>(), researchReader: () => read,
}));
vi.mock('../../knowledge/learner-radar.ts', () => ({
  readMissedPosttest: async () => true, readAuthorizedRetention: async () => ({ forecasts: [], reconciliations: [] }),
}));
vi.mock('../../core/external-source-host.ts', async original => ({
  ...await original<object>(),
  externalSourceReadScope: () => ({ read: (fn: (tx: ReadTransaction) => unknown) => fn(tx) }),
}));
vi.mock('@mangekyo/module-content/views/knowledge-graph-overview', async original => ({
  ...await original<object>(),
  readAuthorizedKnowledgeGraph: async () => ({
    nodes: [], edges: [], questionConceptLinks: [],
    pendingProposals: [{ proposalId: 'relation', edgeKind: 'related_to' }, { proposalId: 'entity' }],
  }),
}));

it('只给有授权关系类型的待审提议补齐接受和拒绝动作', async () => {
  const graph = await openTransparency({} as Db).knowledgeGraph();
  const path = '/api/workspace/relations/proposals/relation';
  expect(graph.pendingProposals).toEqual([
    {
      proposalId: 'relation', edgeKind: 'related_to',
      actions: {
        accept: { method: 'POST', path, body: { decision: 'accept' } },
        reject: { method: 'POST', path, body: { decision: 'reject' } },
      },
    },
    { proposalId: 'entity' },
  ]);
});

it('偏好先校验操作、文本和版本，冲突不泄露内核错误，单独变更用途不要求文本', async () => {
  const network = openMemoryNetwork({} as Db);
  const input = { id: attemptId, requestId: 'request-1', expectedRev: 1 };
  for (const [patch, message] of [
    [{ action: 'declare' }, '偏好操作无效。'],
    [{ text: '\0' }, '请输入有效的学习偏好。'],
    [{ text: 'a'.repeat(601) }, '偏好文字超出长度限制。'],
    [{ text: '简明', expectedRev: 2_147_483_648 }, '偏好版本无效，请刷新后再试。'],
  ] as const) {
    await expect(network.mutatePreference('revise', { ...input, ...patch })).rejects.toMatchObject({ status: 400, message });
  }
  expect(command).not.toHaveBeenCalled();
  command.mockRejectedValueOnce(new Error('Fact revision conflict: private'));
  await expect(network.mutatePreference('retract', input)).rejects.toMatchObject({
    status: 409, message: '这条偏好已变更或无法修改，请刷新后再试。',
  });
  command.mockResolvedValueOnce({ wrote: [{ id: attemptId, rev: 2 }] });
  await network.mutatePreference('purposes', { ...input, teaching: true });
  expect(command).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'learner.setPreferencePurposes', input: { id: attemptId, expectedRev: 1, teaching: true, research: false },
  }));
});

it('复习单只在授权有效时生成原卷或后测链接，不暴露内部 retentionKey', async () => {
  const deliveredAt = '2026-12-10T00:00:00.000Z';
  const paper = workbookPaper({
    title: '卷', savedAt: deliveredAt, questions: [{ id: 'q1', prompt: '选项', kind: 'exact', answers: ['A'] }],
  });
  const attempt = {
    paperId, paper, requestId: 'request-1', submittedAt: deliveredAt, gradingVersion: 'workbook-v2',
    ...gradeWorkbook(paper, { q1: 'B' }), assessmentConsent: [],
  };
  const ref = { attemptId, revision: 1, accessEpoch: '0', questionId: 'q1' };
  const key = factId('D'.repeat(26));
  const permission = { key, resultId: 'E'.repeat(26), allowed: true };
  const posttest = { ...ref, questionId: retentionReviewAnchor, attemptId: retentionReviewPermissionId(key) };
  const worksheet = (source: typeof ref) => ({
    purpose: [researchPurpose], type: researchWorksheetType,
    value: {
      todoId: attemptId, source, digest: 'digest', method: 'heavy_tutor_prep', references: [], actualUsdMicros: null,
      draft: { title: '复习', steps: ['重做'] }, deliveredAt,
    },
  });
  const witness = { ref: { id: attemptId, rev: 1 }, accessEpoch: '0', purpose: [researchPurpose] };
  read.fact.mockImplementation(async id => id === worksheetId ? worksheet(ref) : { ...witness, type: workbookAttemptType, value: attempt });
  const result = await readWorksheetById(tx, worksheetId);
  expect(result?.worksheet.source).toEqual({ ...ref, href: `/api/papers/${paperId}/attempts/${attemptId}/research/${worksheetId}/source` });
  expect(result?.source).toMatchObject({ paperId, questionId: 'q1' });
  read.fact.mockImplementation(async id => id === worksheetId ? worksheet(posttest) : {
    ...witness, ref: { id: posttest.attemptId, rev: 1 }, type: retentionReviewPermissionType, value: permission,
  });
  const retained = await readWorksheetById(tx, worksheetId);
  expect(retained?.worksheet.source).toEqual({ ...posttest, href: `/api/retention/${key}` });
  expect(retained?.source).toBeNull();
  expect(retained).not.toHaveProperty('retentionKey');
  permission.allowed = false;
  expect(await readWorksheetById(tx, worksheetId)).toBeNull();
});
