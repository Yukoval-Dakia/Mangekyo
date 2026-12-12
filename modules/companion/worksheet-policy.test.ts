import { describe, expect, it } from 'vitest';
import { derivationId, factId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import {
  planReview, projectWorksheet, readEligibleReview, retentionReviewAnchor, reviewDedupKey, reviewGoal, type ReviewAccess,
} from './views/worksheet-policy.ts';
import {
  ResearchBasisChanged, researchPurpose, researchSettingsType, researchWorksheetType, retentionReviewPermissionType,
} from './views/research.ts';

const settingsId = factId('01ARZ3NDEKTSV4RRFFQ69G5FA1');
const retentionFactId = factId('01ARZ3NDEKTSV4RRFFQ69G5FA2');
const attemptFactId = factId('01ARZ3NDEKTSV4RRFFQ69G5FA3');
const reconciliationKey = factId('01ARZ3NDEKTSV4RRFFQ69G5FA4');
const reconciliationResultId = derivationId('01ARZ3NDEKTSV4RRFFQ69G5FA5');
const expiresAtMs = Date.now() + 3_600_000;

function makeAccess(source: FactSnapshot, worksheet?: FactSnapshot): ReviewAccess {
  const settingsFact={ref:{id:settingsId,rev:2},type:researchSettingsType,accessEpoch:'0',purpose:[researchPurpose],value:{enabled:true,coordinatorRef:'00000000-0000-4000-8000-000000000001'},}as unknown as FactSnapshot;
  const facts = new Map([[settingsId, settingsFact], [source.ref.id, source]]);
  if (worksheet) facts.set(worksheet.ref.id, worksheet);
  const read = { fact: async (id: ReturnType<typeof factId>) => facts.get(id)! } as unknown as ReadContext;
  return {
    read,
    storage: read,
    retention: async fact => fact.type === retentionReviewPermissionType
      ? { key: reconciliationKey, resultId: reconciliationResultId, allowed: true } : null,
  };
}

function makeSpec(id: ReturnType<typeof factId>, anchor: string, workerProfile = 'deterministic_compute', budgetCap = 0) {
  const sourceFactRev = { id, revision: 3, accessEpoch: '0', anchor };
  return {
    dedupKey: reviewDedupKey(sourceFactRev), sourceFactRev, refs: [], workerProfile, budgetCap,
    goal: reviewGoal, autonomyTier: 1, expiresAtMs, settingsRevision: 2,
  };
}

describe('retention worksheet policy', () => {
  const retentionSource={ref:{id:retentionFactId,rev:3},type:retentionReviewPermissionType,accessEpoch:'0',purpose:[researchPurpose],value:{key:reconciliationKey,resultId:reconciliationResultId,allowed:true},}as unknown as FactSnapshot;

  it('plans and authorizes heavy_tutor_prep for retention misses with non-leaking evidence', async () => {
    const access = makeAccess(retentionSource);
    const planned = await planReview(access, makeSpec(retentionFactId, retentionReviewAnchor));
    expect(planned).toMatchObject({ workerProfile: 'heavy_tutor_prep', refs: [] });
    const eligible = await readEligibleReview(access, planned, settingsId);
    expect(eligible).toMatchObject({evidence:null,retention:{kind:'retention_posttest_miss',reconciliationKey,resultId:reconciliationResultId,forecast:'correct',observation:'incorrect',exposure:'independent',href:`/api/retention/${reconciliationKey}`,},});
  });

  it('复习单先验代次和发布标识，再复验保留率许可，撤权后不再返回结果', async () => {
    const id = factId('01ARZ3NDEKTSV4RRFFQ69G5FA6');
    const source = { attemptId: retentionFactId, revision: 3, accessEpoch: '0', questionId: retentionReviewAnchor };
    const worksheet = {
      ...retentionSource, ref: { ...retentionSource.ref, id }, type: researchWorksheetType,
      value: {
        todoId: attemptFactId, source, digest: 'digest', method: 'heavy_tutor_prep', references: [], actualUsdMicros: null,
        draft: { title: '回顾', steps: ['独立回忆'] }, deliveredAt: '2026-12-10T00:00:00Z',
      },
    };
    const access = makeAccess(retentionSource, worksheet);
    const calls: string[] = [];
    const identify = async () => {
      calls.push('identify');
      return id;
    };
    const stale = makeAccess(retentionSource, { ...worksheet, value: { ...worksheet.value, source: { ...source, accessEpoch: '1' } } });
    await expect(projectWorksheet(stale, id, identify)).rejects.toThrow(ResearchBasisChanged);
    expect(calls).toEqual([]);
    const revoked = { ...access, retention: async () => {
      calls.push('retention');
      return null;
    } };
    expect(await projectWorksheet(revoked, id, async () => settingsId)).toBeNull();
    expect(calls).toEqual([]);
    expect(await projectWorksheet(revoked, id, identify)).toBeNull();
    expect(calls).toEqual(['identify', 'retention']);
    expect(await projectWorksheet(access, id, identify)).toMatchObject({
      worksheet: { cost: 0, unit: 'USD_MICROS', source: { ...source, href: `/api/retention/${reconciliationKey}` } }, source: null,
    });
  });

  it('blocks non-prep model profiles on retention and preserves independent checks on workbook attempts', async () => {
    const retention = makeAccess(retentionSource);
    expect(await readEligibleReview(retention, makeSpec(retentionFactId, 'q1'), settingsId)).toBeNull();
    const attemptSource={ref:{id:attemptFactId,rev:3},type:'activity.workbookAttempt',accessEpoch:'0',purpose:[researchPurpose],value:{},}as unknown as FactSnapshot;
    const access = makeAccess(attemptSource);
    expect((await planReview(access, makeSpec(attemptFactId, 'q1'))).workerProfile).toBe('deterministic_compute');
  });
});
