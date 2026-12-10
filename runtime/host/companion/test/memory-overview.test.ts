import { describe, expect, it } from 'vitest';
import {
  FactNotFoundError, factId, learnerId,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '../../../../kernel/src/host-api.ts';
import { stableId } from '../../core/identity.ts';
import { readMemoryOverview } from '../memory-overview.ts';

type SeedFact = {
  readonly id: FactId;
  readonly type: string;
  readonly rev?: number;
  readonly accessEpoch?: string;
  readonly purpose?: readonly string[];
  readonly data: unknown;
};

type SeedDerivation = {
  readonly id: string;
  readonly slot_type: string;
  readonly slot_key: string;
  readonly deriver: string;
  readonly effective_tick: string;
  readonly value: unknown;
  readonly manifest: unknown;
};

function createFakeOverviewDb(input: {
  readonly facts: readonly SeedFact[];
  readonly derivations?: readonly SeedDerivation[];
  readonly deniedIds?: ReadonlySet<string>;
  readonly deniedTeachingIds?: ReadonlySet<string>;
}) {
  const learner = learnerId(stableId('test-learner', 'overview'));
  const byId = new Map<string, FactSnapshot>(
    input.facts.map(f => [
      f.id,
      {
        ref: { id: f.id, rev: (f.rev ?? 1) as Revision },
        type: f.type,
        purpose: [...(f.purpose ?? ['storage', 'teaching'])],
        accessEpoch: (f.accessEpoch ?? '0') as Tick,
        value: f.data,
      } as unknown as FactSnapshot,
    ]),
  );
  const query = async <T>(sql: string, params: readonly unknown[] = []): Promise<{ rows: T[] }> => {
    if (sql.includes('SELECT clock::text FROM learners')) return { rows: [{ clock: '100' } as T] };
    if (sql.includes('COUNT(*)::integer AS count FROM jsonb_to_recordset')) {
      const items = JSON.parse(String(params[1])) as { id: string }[];
      const ok = items.filter(i => byId.has(i.id) && !input.deniedTeachingIds?.has(i.id)).length;
      return { rows: [{ count: ok } as T] };
    }
    if (sql.includes('FROM slot_state s JOIN derivations d')) {
      const slotType = String(params[1]);
      return { rows: (input.derivations ?? []).filter(d => d.slot_type === slotType) as T[] };
    }
    if (sql.includes('FROM facts f JOIN fact_revs r')) {
      const types = Array.isArray(params[1]) ? (params[1] as string[]) : [];
      const rows = input.facts
        .filter(f => types.includes(f.type))
        .map(f => ({
          id: f.id,
          type: f.type,
          currentRev: f.rev ?? 1,
          accessEpoch: f.accessEpoch ?? '0',
          purpose: [...(f.purpose ?? ['storage', 'teaching'])],
          createdTick: '10',
          changedTick: '10',
          data: f.data,
        }));
      return { rows: rows as T[] };
    }
    return { rows: [] };
  };
  const tx = { learner, query } as unknown as ReadTransaction;
  const reader = (denied?: ReadonlySet<string>) => ({
    async fact(id: FactId) {
      if (denied?.has(id) || input.deniedIds?.has(id)) throw new FactNotFoundError(id);
      const snap = byId.get(id);
      if (!snap) throw new FactNotFoundError(id);
      return snap;
    },
  }) as unknown as Pick<ReadContext, 'fact'>;
  return {
    learner,
    tx,
    readStorage: reader(),
    readTeaching: reader(input.deniedTeachingIds),
    check: async () => {},
  };
}

describe('readMemoryOverview glass-box pass-through', () => {
  it('exposes observed vs FIRe prior_belief vs unknown, stabilityDays, examDecay, fireEdges, weaknessSummary, metacognitivePatterns, and quietMasteryMirror', async () => {
    const cHigh = factId(stableId('mo', 'c-high'));
    const cPrereq = factId(stableId('mo', 'c-prereq'));
    const cGraphPrior = factId(stableId('mo', 'c-graph-prior'));
    const cUnknown = factId(stableId('mo', 'c-unknown'));
    const qHigh = factId(stableId('mo', 'q-high'));
    const paperOld = factId(stableId('mo', 'paper-old'));
    const paperNew = factId(stableId('mo', 'paper-new'));
    const attOld = factId(stableId('mo', 'att-old'));
    const attNew = factId(stableId('mo', 'att-new'));
    const proof = factId(stableId('mo', 'edge-proof'));
    const examRule = factId(stableId('mo', 'exam-rule'));
    const asOf = '2026-11-20T08:00:00.000Z';

    const use = (id: FactId) => ({ id, rev: 1, accessEpoch: '0' });
    const facts: SeedFact[] = [
      { id: cHigh, type: 'content.asset', data: { kind: 'concept', canonicalName: '链式求导', aliases: [], merged_into: null } },
      { id: cPrereq, type: 'content.asset', data: { kind: 'concept', canonicalName: '复合函数拆解', aliases: [], merged_into: null } },
      { id: cGraphPrior, type: 'content.asset', data: { kind: 'concept', canonicalName: '隐函数求导', aliases: [], merged_into: null } },
      { id: cUnknown, type: 'content.asset', data: { kind: 'concept', canonicalName: '曲率半径', aliases: [], merged_into: null } },
      { id: proof, type: 'content.knowledgeEdgeEvidence', data: { method: 'trusted_source' } },
      {
        id: factId(stableId('mo', 'e-target')),
        type: 'content.knowledgeEdge',
        data: {
          kind: 'targets_concept', scope: 'calculus',
          from: { kind: 'question', sourceUse: use(qHigh) },
          to: { kind: 'concept', sourceUse: use(cHigh) },
          sourceUses: [use(qHigh), use(cHigh)],
        },
      },
      {
        id: factId(stableId('mo', 'e-prereq')),
        type: 'content.knowledgeEdge',
        data: {
          kind: 'prereq_of', scope: 'calculus',
          from: { kind: 'concept', sourceUse: use(cPrereq) },
          to: { kind: 'concept', sourceUse: use(cHigh) },
          sourceUses: [use(cPrereq), use(cHigh)],
          verification: use(proof),
        },
      },
      {
        id: examRule,
        type: 'plan.rule',
        data: { kind: 'exam', title: '微积分期中', date: '2026-11-30', scope: ['链式求导'], weights: [{ topic: '链式求导', weight: 1 }] },
      },
      {
        id: attOld,
        type: 'activity.workbookAttempt',
        data: {
          paperId: paperOld, requestId: 'req-old-1', submittedAt: '2026-10-25T09:00:00.000Z', gradingVersion: 'workbook-v1',
          paper: {
            title: '链式求导初测', materialId: null, savedAt: '2026-10-25T08:00:00.000Z',
            questions: [{ id: 'i1', kind: 'numeric', prompt: '求 sin(2x^2) 的导数', answer: 4, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: qHigh, rev: 1 } }],
          },
          answers: { i1: 2 },
          feedback: [{
            questionId: 'i1', result: 'incorrect', answer: 2,
            expected: { kind: 'numeric', value: 4, tolerance: 0, unit: null }, explanation: null, errorStage: 'execution',
          }],
        },
      },
      {
        id: attNew,
        type: 'activity.workbookAttempt',
        data: {
          paperId: paperNew, requestId: 'req-new-1', submittedAt: '2026-11-18T09:00:00.000Z', gradingVersion: 'workbook-v1',
          paper: {
            title: '链式求导复测', materialId: null, savedAt: '2026-11-18T08:00:00.000Z',
            questions: [{ id: 'i1', kind: 'numeric', prompt: '求 cos(3x^2) 的导数', answer: -6, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: qHigh, rev: 1 } }],
          },
          answers: { i1: -6 },
          feedback: [{
            questionId: 'i1', result: 'correct', answer: -6,
            expected: { kind: 'numeric', value: -6, tolerance: 0, unit: null }, explanation: null,
          }],
        },
      },
    ];

    const learner = learnerId(stableId('test-learner', 'overview'));
    const mkManifest = (id: FactId) => ({
      version: 1, learner, purpose: 'teaching', gatherTick: '20',
      inputs: [{ kind: 'fact', id, rev: 1, accessEpoch: '0', mode: 'following' }],
    });
    const derivations: SeedDerivation[] = [
      {
        id: stableId('mo', 'fc-high'), slot_type: 'predict.forecast', slot_key: stableId('mo', 'k-high'),
        deriver: 'learner/retention-forecast@1', effective_tick: '25',
        manifest: mkManifest(attNew),
        value: {
          kind: 'value',
          value: {
            method: { id: 'cognition', version: '6.1' },
            estimate: {
              kind: 'probabilistic', probability: 0.86, interval: [0.76, 0.93], uncertainty: 0.12, effectiveEvidence: 3,
              stabilityDays: 18.5, crossingAt: '2026-11-28T08:00:00.000Z',
              bucket: { kcId: cHigh, representation: 'symbolic', context: 'practice', method: 'direct' }, basis: null,
            },
            input: {
              target: { activity: 'frozen-workbook-item', paper: { id: paperNew, rev: 1 }, itemId: 'i1', condition: 'same-item', gradingVersion: 'workbook-v1', dimensions: { kcId: cHigh } },
              window: { requestedAt: '2026-11-18T09:05:00.000Z', through: '2026-11-25T09:05:00.000Z' },
              observedThrough: '20', observations: [],
            },
          },
        },
      },
      {
        id: stableId('mo', 'fc-gp'), slot_type: 'predict.forecast', slot_key: stableId('mo', 'k-gp'),
        deriver: 'learner/retention-forecast@1', effective_tick: '24',
        manifest: mkManifest(attNew),
        value: {
          kind: 'value',
          value: {
            method: { id: 'cognition', version: '6.1' },
            estimate: {
              kind: 'unknown', reason: 'prior-belief-only:graph',
              priorBelief: { priorReason: 'graph', probability: 0.62, interval: [0.4, 0.8] },
            },
            input: {
              target: { activity: 'frozen-workbook-item', paper: { id: paperNew, rev: 1 }, itemId: 'i2', condition: 'same-item', gradingVersion: 'workbook-v1', dimensions: { kcId: cGraphPrior } },
              window: { requestedAt: '2026-11-18T09:05:00.000Z', through: '2026-11-25T09:05:00.000Z' },
              observedThrough: '20', observations: [],
            },
          },
        },
      },
    ];

    const env = createFakeOverviewDb({ facts, derivations });
    const result = await readMemoryOverview(env.tx, asOf, {
      readStorage: env.readStorage,
      readTeaching: env.readTeaching,
      check: env.check,
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });

    expect(result.beliefState).toEqual({
      [cHigh]: 'observed',
      [cPrereq]: 'prior_belief',
      [cGraphPrior]: 'prior_belief',
      [cUnknown]: 'unknown',
    });
    expect(result.stabilityDays).toEqual({ [cHigh]: 18.5 });

    const highProfile = result.conceptProfiles.find(p => p.conceptId === cHigh);
    const prereqProfile = result.conceptProfiles.find(p => p.conceptId === cPrereq);
    const graphPriorProfile = result.conceptProfiles.find(p => p.conceptId === cGraphPrior);
    expect(highProfile).toMatchObject({
      beliefState: 'observed', stabilityDays: 18.5, retrievability: 0.86,
      crossingAt: '2026-11-28T08:00:00.000Z', examWillCrossBeforeTarget: true,
    });
    expect(prereqProfile).toMatchObject({
      beliefState: 'prior_belief', priorBelief: { priorReason: 'fire' }, stabilityDays: null,
    });
    expect(prereqProfile?.fireBadge).toContain('FIRe');
    expect(graphPriorProfile).toMatchObject({
      beliefState: 'prior_belief', priorBelief: { priorReason: 'graph', probability: 0.62 },
    });

    expect(result.fireEdges).toHaveLength(1);
    expect(result.fireEdges[0]).toMatchObject({ prereqConceptId: cPrereq, higherConceptId: cHigh, promotesToObserved: false });
    expect(result.examDecay.targetDateIso).toBe('2026-11-30T09:00:00.000Z');
    expect(result.examDecay.crossingBeforeTargetCount).toBe(1);
    expect(result.weaknessSummary.status).toBe('insufficient_evidence');
    expect(result.metacognitivePatterns).toMatchObject({ metacognitiveHabits: [], masteryIllusionAlerts: [] });
    expect(result.quietMasteryMirror.status).toBe('ready');
    if (result.quietMasteryMirror.status === 'ready') {
      expect(result.quietMasteryMirror.card).toMatchObject({
        conceptId: cHigh, conceptTitle: '链式求导', badges: [], toneVerified: true,
        past: { stuckExcerpt: '求 sin(2x^2) 的导数', href: `/papers/${paperOld}` },
        present: { independentStepExcerpt: '求 cos(3x^2) 的导数', href: `/papers/${paperNew}` },
      });
    }
  });

  it('drops revoked concepts and unauthorized forecast derivations cleanly', async () => {
    const cRevoked = factId(stableId('mo', 'c-revoked'));
    const env = createFakeOverviewDb({
      facts: [{ id: cRevoked, type: 'content.asset', data: { kind: 'concept', canonicalName: '已撤权概念', aliases: [], merged_into: null } }],
      deniedIds: new Set([cRevoked]),
    });
    const result = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      readStorage: env.readStorage, readTeaching: env.readTeaching, check: env.check,
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(result.conceptProfiles).toEqual([]);
    expect(result.beliefState).toEqual({});
    expect(result.fireEdges).toEqual([]);
    expect(result.quietMasteryMirror).toEqual({ status: 'no_eligible_pair', reason: 'missing_witness' });
  });

  it('MAN-171 reports honest null projection when cognition@6.1 gives neither stabilityDays nor crossingAt', async () => {
    const cBare = factId(stableId('mo', 'c-bare'));
    const qBare = factId(stableId('mo', 'q-bare'));
    const paperBare = factId(stableId('mo', 'paper-bare'));
    const attBare = factId(stableId('mo', 'att-bare'));
    const asOf = '2026-11-20T08:00:00.000Z';
    const use = (id: FactId) => ({ id, rev: 1, accessEpoch: '0' });
    const facts: SeedFact[] = [
      { id: cBare, type: 'content.asset', data: { kind: 'concept', canonicalName: '无真值概念', aliases: [], merged_into: null } },
      {
        id: factId(stableId('mo', 'e-bare')),
        type: 'content.knowledgeEdge',
        data: {
          kind: 'targets_concept', scope: 'calculus',
          from: { kind: 'question', sourceUse: use(qBare) },
          to: { kind: 'concept', sourceUse: use(cBare) },
          sourceUses: [use(qBare), use(cBare)],
        },
      },
      {
        id: attBare,
        type: 'activity.workbookAttempt',
        data: {
          paperId: paperBare, requestId: 'req-bare-1', submittedAt: '2026-11-18T09:00:00.000Z', gradingVersion: 'workbook-v1',
          paper: {
            title: '无真值初测', materialId: null, savedAt: '2026-11-18T08:00:00.000Z',
            questions: [{ id: 'i1', kind: 'numeric', prompt: '求 x^2 的导数', answer: 2, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: qBare, rev: 1 } }],
          },
          answers: { i1: 2 },
          feedback: [{ questionId: 'i1', result: 'correct', answer: 2, expected: { kind: 'numeric', value: 2, tolerance: 0, unit: null }, explanation: null }],
        },
      },
    ];
    const learner = learnerId(stableId('test-learner', 'overview'));
    const derivations: SeedDerivation[] = [{
      id: stableId('mo', 'fc-bare'), slot_type: 'predict.forecast', slot_key: stableId('mo', 'k-bare'),
      deriver: 'learner/retention-forecast@1', effective_tick: '25',
      manifest: {
        version: 1, learner, purpose: 'teaching', gatherTick: '20',
        inputs: [{ kind: 'fact', id: attBare, rev: 1, accessEpoch: '0', mode: 'following' }],
      },
      value: {
        kind: 'value',
        value: {
          method: { id: 'cognition', version: '6.1' },
          estimate: {
            kind: 'probabilistic', probability: 0.86, interval: [0.76, 0.93], uncertainty: 0.12, effectiveEvidence: 3,
            bucket: { kcId: cBare, representation: 'symbolic', context: 'practice', method: 'direct' }, basis: null,
          },
          input: {
            target: { activity: 'frozen-workbook-item', paper: { id: paperBare, rev: 1 }, itemId: 'i1', condition: 'same-item', gradingVersion: 'workbook-v1', dimensions: { kcId: cBare } },
            window: { requestedAt: '2026-11-18T09:05:00.000Z', through: '2026-11-25T09:05:00.000Z' },
            observedThrough: '20', observations: [],
          },
        },
      },
    }];

    const env = createFakeOverviewDb({ facts, derivations });
    const result = await readMemoryOverview(env.tx, asOf, {
      readStorage: env.readStorage, readTeaching: env.readTeaching, check: env.check,
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });

    const profile = result.conceptProfiles.find(p => p.conceptId === cBare);
    expect(profile).toMatchObject({ stabilityDays: null, crossingAt: null, examProjectedRetrievability: null });
    expect(result.stabilityDays).toEqual({});
    const decayNode = result.examDecay.nodes.find(n => n.id === cBare);
    expect(decayNode).toMatchObject({ projectedRetrievability: null, projectedStatus: 'unknown', willCrossBeforeTarget: false });
    expect(result.examDecay.crossingBeforeTargetCount).toBe(0);
  });
});
