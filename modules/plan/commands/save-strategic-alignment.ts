import { defineCommand, factId, FactNotFoundError, type FactWrite, type JsonObject, type Revision } from '@mangekyo/kernel';
import { date, instant, object, oneOf, text } from '../facts/common/fields.ts';
import { campaignArcType, normalizeCampaignArcPhase } from '../views/campaign-arc.ts';
import { normalizeSubjectPosture, subjectPostureType } from '../views/capacity-ledger.ts';
import { alignmentDecisionType, extractStrategicStateFromFacts, StrategicInputError } from '../views/strategic-alignment.ts';
import { normalizeTriageTier, triagePolicyType, upsertTriageEntry } from '../views/triage-policy.ts';
import { integer } from '../views/validation.ts';

function validate<T>(parse: () => T): T {
  try { return parse(); }
  catch (error) { throw new StrategicInputError(error instanceof Error ? error.message : '战略设置无效。'); }
}

export default defineCommand({
  type: 'plan.saveStrategicAlignment',
  destructive: true,
  requiredPurpose: 'storage',
  schema: {
    parse(value: unknown) {
      return validate(() => {
        const raw = object(value);
        const id = factId(text(raw.id));
        const type = oneOf(raw.type, [campaignArcType, triagePolicyType, subjectPostureType, alignmentDecisionType]);
        const expectedRev = raw.expectedRev == null ? raw.expectedRev : integer(raw.expectedRev, 1, 2147483647) as Revision;
        const now = instant(raw.now);
        const patch = object(raw.patch);
        return { id, type, expectedRev, now, patch };
      });
    },
  },
  async write(ctx, { id, type, expectedRev, patch, now }): Promise<FactWrite[]> {
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (!(error instanceof FactNotFoundError)) throw error;
      return undefined;
    });
    if (current && current.type !== type) throw new Error('战略安排的类型不匹配。');
    if (expectedRev !== undefined && expectedRev !== (current?.ref.rev ?? null)) {
      throw new Error(`Fact revision conflict: ${id}`);
    }
    const prior = current ? object(current.value) as JsonObject : {};
    const data = validate((): JsonObject => {
      switch (type) {
        case triagePolicyType: {
          const tier = normalizeTriageTier(patch.tier);
          if (!tier) throw new Error('需要有效的战略分层。');
          const { triagePolicy } = extractStrategicStateFromFacts([{ id, type, data: prior }], []);
          return upsertTriageEntry(triagePolicy, {
            scopeId: text(patch.scopeId), tier, source: 'manual', updatedAt: now,
            ...(typeof patch.label === 'string' ? { label: patch.label } : {}),
            ...(typeof patch.capBoundary === 'string' ? { capBoundary: patch.capBoundary } : {}),
            ...(typeof patch.revisitCondition === 'string' ? { revisitCondition: patch.revisitCondition } : {}),
          }).policy;
        }
        case subjectPostureType: {
          const subjectId = text(patch.subjectId);
          const posture = normalizeSubjectPosture(patch.posture);
          if (!posture) throw new Error('无效的学科姿态。');
          const { subjects } = extractStrategicStateFromFacts([{ id, type, data: prior }], []);
          return { subjects: subjects.some(s => s.subjectId === subjectId)
            ? subjects.map(s => s.subjectId === subjectId ? { ...s, posture } : s)
            : [...subjects, { subjectId, label: String(patch.label ?? subjectId), posture, requiredHours: Number(patch.requiredHours) || 6 }] };
        }
        case alignmentDecisionType:
          return { briefId: text(patch.briefId), decision: text(patch.decision ?? 'approved'), decidedAt: now };
        case campaignArcType: {
          const phase = normalizeCampaignArcPhase(patch.phase);
          if (patch.phase != null && !phase) throw new Error('无效的备考阶段。');
          return {
            ...prior,
            ...(patch.phase === undefined ? {} : { manualOverride: phase }),
            ...(Array.isArray(patch.exams) ? { exams: patch.exams.map(value => {
              const exam = object(value);
              return { ref: text(exam.ref), date: date(exam.date),
                ...(typeof exam.title === 'string' ? { title: exam.title } : {}),
                ...(typeof exam.major === 'boolean' ? { major: exam.major } : {}) };
            }) } : {}),
            ...(Array.isArray(patch.dormantScopes) ? { dormantScopes: patch.dormantScopes.map(value => {
              const scope = object(value);
              return { scopeId: text(scope.scopeId),
                ...(typeof scope.label === 'string' ? { label: scope.label } : {}),
                ...(typeof scope.semesterTag === 'string' ? { semesterTag: scope.semesterTag } : {}),
                ...(typeof scope.wakeupDaysBeforeExam === 'number' ? { wakeupDaysBeforeExam: scope.wakeupDaysBeforeExam } : {}) };
            }) } : {}),
            ...(typeof patch.weeklyAvailableHours === 'number' ? { weeklyAvailableHours: patch.weeklyAvailableHours } : {}),
            ...(typeof patch.weeksRemaining === 'number' ? { weeksRemaining: patch.weeksRemaining } : {}),
          };
        }
      }
    });
    return [current
      ? { kind: 'correct', id, expectedRev: current.ref.rev, data }
      : { kind: 'create', id, factType: type, data, purpose: ['storage', 'teaching'] }];
  },
});
