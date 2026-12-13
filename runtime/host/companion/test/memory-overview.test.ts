import { describe, expect, it, vi } from 'vitest';
import {
  FactNotFoundError, factId, learnerId,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import * as fireCredit from '@mangekyo/module-plan/views/fire-credit';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { claimUndoToken, stableId } from '../../core/identity.ts';
import { queryCurrentMemoryClaims } from '../../knowledge/claim-evidence.ts';
import { readActiveMisconceptionConceptIds, readMemoryOverview } from '../../research/memory-overview.ts';
import { openTransparency } from '../../research/transparency.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedDerivationSlot } from './fixtures/studio-pg.ts';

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
  readonly authors?: ReadonlyMap<string, string>;
  readonly births?: readonly { factId: FactId; commandId: string; type: string; state: string }[];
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
  const birthReads: string[] = [];
  const query = async <T>(sql: string, params: readonly unknown[] = []): Promise<{ rows: T[] }> => {
    if (input.births) {
      const selected = (value: unknown, key: string) => Array.isArray(value) && value.includes(key);
      if (sql.includes('FROM fact_revs r JOIN facts f')) {
        birthReads.push('revisions');
        const rows = input.births.filter(b => selected(params[2], b.factId) && params[1] === 1);
        return { rows: rows as T[] };
      }
      if (sql.includes('FROM commands WHERE')) {
        birthReads.push('commands');
        const rows = input.births.filter(b =>
          selected(params[1], b.type) && selected(params[2], b.commandId) && selected(params[3], b.state));
        return { rows: rows.map(b => ({ id: b.commandId })) as T[] };
      }
    }
    if (sql.includes('author FROM fact_revs WHERE')) {
      const author = input.authors?.get(String(params[1]));
      return { rows: author ? [{ author, tick: '5' } as T] : [] };
    }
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
    birthReads,
    readStorage: reader(),
    readTeaching: reader(input.deniedTeachingIds),
    check: async () => {},
  };
}

describe('readMemoryOverview glass-box pass-through', () => {
  it('MAN-330 仅实测预测带集中练习标记，实时推导覆盖旧预测后可静默退场', async () => {
    const asOf = '2026-11-20T08:00:00.000Z';
    const learner = learnerId(stableId('test-learner', 'overview'));
    const recent = factId(stableId('mo', 'recent'));
    const spaced = factId(stableId('mo', 'spaced'));
    const prior = factId(stableId('mo', 'prior'));
    const unseen = factId(stableId('mo', 'unseen'));
    const facts = [recent, spaced, prior, unseen].map(id => ({ id, type: 'content.asset', data: { kind: 'concept', title: id } }));
    const derivations = [recent, spaced, prior].map(id => ({
      id: stableId('forecast', id), slot_type: 'predict.forecast', slot_key: id,
      deriver: 'learner/retention-forecast@1', effective_tick: '25',
      manifest: {
        version: 1, learner, purpose: 'teaching', gatherTick: '20',
        inputs: [{ kind: 'fact', id, rev: 1, accessEpoch: '0', mode: 'following' }],
      },
      value: { kind: 'value', value: {
        input: { target: { dimensions: { kcId: id } } },
        estimate: {
          ...(id === prior ? { kind: 'unknown', priorBelief: { priorReason: 'graph' } } : { kind: 'probabilistic', probability: 0.88 }),
          controlState: { n_indep: 3, max_interval_days: 0.2, s_long: 1.2, cramming_risk: id !== spaced },
        },
      } },
    }));
    const env = createFakeOverviewDb({ facts, derivations });
    const options = {
      ...env, calibration: { status: 'unknown' as const, totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    };
    const before = await readMemoryOverview(env.tx, asOf, options);
    expect(before.conceptProfiles.filter(p => p.crammingRisk).map(p => p.conceptId)).toEqual([recent]);
    expect(before.beliefState).toEqual({ [recent]: 'observed', [spaced]: 'observed', [prior]: 'prior_belief', [unseen]: 'unknown' });

    const node = {
      status: 'fading', independentAttempts: 3, retrievability: 0.88, lastEvidenceAt: asOf, recentEvidenceRefs: [],
    } as const;
    const after = await readMemoryOverview(env.tx, asOf, {
      ...options,
      cognition: { asOf, concepts: [
        { ...node, conceptId: recent, crammingRisk: false },
        { ...node, conceptId: spaced, crammingRisk: true },
        { ...node, conceptId: unseen, status: 'unknown', crammingRisk: true },
      ] },
    });
    expect(after.conceptProfiles.filter(p => p.crammingRisk).map(p => p.conceptId)).toEqual([spaced]);
    expect(after.conceptProfiles.find(p => p.conceptId === recent)).not.toHaveProperty('crammingRisk');
  });

  it('MAN-249 serves FIRe hints and engine priors with revisioned evidence', { timeout: 20_000 }, async () => {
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
    const prereq = {
      kind: 'prereq_of', scope: 'calculus',
      from: { kind: 'concept', sourceUse: use(cPrereq) },
      to: { kind: 'concept', sourceUse: use(cHigh) },
      sourceUses: [use(cPrereq), use(cHigh)],
    };
    const facts: SeedFact[] = [
      { id: cHigh, type: 'content.asset', data: { kind: 'concept', title: '链式求导', blocks: [], aliases: [], merged_into: null } },
      { id: cPrereq, type: 'content.asset', data: { kind: 'concept', title: '复合函数拆解', blocks: [], aliases: [], merged_into: null } },
      { id: cGraphPrior, type: 'content.asset', data: { kind: 'concept', title: '隐函数求导', blocks: [], aliases: [] } },
      { id: cUnknown, type: 'content.asset', data: { kind: 'concept', title: '曲率半径', blocks: [], aliases: [], merged_into: null } },
      { id: proof, type: 'content.knowledgeEdgeEvidence', data: { method: 'trusted_source', edge: prereq } },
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
        data: { ...prereq, verification: use(proof) },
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
            questions: [{
              id: 'i1', kind: 'numeric', prompt: '求 sin(2x^2) 的导数', answer: 4, tolerance: 0, unit: null,
              explanation: null, sourceQuestionRef: { id: qHigh, rev: 1 },
            }],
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
        rev: 3,
        data: {
          paperId: paperNew, requestId: 'req-new-1', submittedAt: '2026-11-18T09:00:00.000Z', gradingVersion: 'workbook-v1',
          paper: {
            title: '链式求导复测', materialId: null, savedAt: '2026-11-18T08:00:00.000Z',
            questions: [{
              id: 'i1', kind: 'numeric', prompt: '求 cos(3x^2) 的导数', answer: -6, tolerance: 0, unit: null,
              explanation: null, sourceQuestionRef: { id: qHigh, rev: 1 },
            }],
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
      inputs: [{ kind: 'fact', id, rev: facts.find(f => f.id === id)?.rev ?? 1, accessEpoch: '0', mode: 'following' }],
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
              fitStatus: 'prior_locked',
              stabilityDays: 18.5, crossingAt: '2026-11-28T08:00:00.000Z', controlState: { r_mrr: 0.6 },
              bucket: { kcId: cHigh, representation: 'symbolic', context: 'practice', method: 'direct' }, basis: null,
            },
            input: {
              target: {
                activity: 'frozen-workbook-item', paper: { id: paperNew, rev: 1 }, itemId: 'i1', condition: 'same-item',
                gradingVersion: 'workbook-v1', dimensions: { kcId: cHigh },
              },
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
              target: {
                activity: 'frozen-workbook-item', paper: { id: paperNew, rev: 1 }, itemId: 'i2', condition: 'same-item',
                gradingVersion: 'workbook-v1', dimensions: { kcId: cGraphPrior },
              },
              window: { requestedAt: '2026-11-18T09:05:00.000Z', through: '2026-11-25T09:05:00.000Z' },
              observedThrough: '20', observations: [],
            },
          },
        },
      },
    ];

    const denied = createFakeOverviewDb({ facts, derivations, deniedTeachingIds: new Set([attNew]) });
    const restricted = await readMemoryOverview(denied.tx, asOf, {
      ...denied, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(restricted.stabilityDays).toEqual({});
    expect(restricted.beliefState[cGraphPrior]).toBe('unknown');
    expect(restricted.conceptProfiles.find(p => p.conceptId === cHigh)).toMatchObject({
      beliefState: 'observed', independentCount: 2, retrievability: null,
    });
    expect(restricted.conceptProfiles.find(p => p.conceptId === cHigh)).not.toHaveProperty('fitStatus');

    const env = createFakeOverviewDb({ facts, derivations });
    const result = await readMemoryOverview(env.tx, asOf, {
      readStorage: env.readStorage,
      readTeaching: env.readTeaching,
      check: env.check,
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });

    expect(result.beliefState).toEqual({
      [cHigh]: 'observed',
      [cPrereq]: 'unknown',
      [cGraphPrior]: 'prior_belief',
      [cUnknown]: 'unknown',
    });
    expect(result.stabilityDays).toEqual({ [cHigh]: 18.5 });

    const highProfile = result.conceptProfiles.find(p => p.conceptId === cHigh);
    const prereqProfile = result.conceptProfiles.find(p => p.conceptId === cPrereq);
    const graphPriorProfile = result.conceptProfiles.find(p => p.conceptId === cGraphPrior);
    expect(highProfile).toMatchObject({
      beliefState: 'observed', stabilityDays: 18.5, retrievability: 0.86, fitStatus: 'prior_locked',
      crossingAt: '2026-11-28T08:00:00.000Z', examWillCrossBeforeTarget: true,
      evidenceRefs: expect.arrayContaining([{ id: attNew, rev: 3, href: `/papers/${paperNew}` }]),
    });
    expect(prereqProfile).toMatchObject({
      beliefState: 'unknown', priorBelief: null, stabilityDays: null,
      retrievability: null, examProjectedRetrievability: null, examWillCrossBeforeTarget: null,
    });
    expect(prereqProfile?.fireBadge).toContain('FIRe');
    expect(graphPriorProfile).toMatchObject({
      beliefState: 'prior_belief', priorBelief: { priorReason: 'graph', probability: 0.62 },
    });

    expect(result.fireEdges).toHaveLength(1);
    expect(result.fireEdges[0]).toMatchObject({ prereqConceptId: cPrereq, higherConceptId: cHigh, promotesToObserved: false });
    expect(result.examDecay.targetDateIso).toBe('2026-11-30T09:00:00.000Z');
    expect(result.examDecay.crossingBeforeTargetCount).toBe(1);
    expect(highProfile?.examProjectedRetrievability).toBeNull();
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

    await withLearnerDatabase(learner, async db => {
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        for (const { id, type, rev = 1, data } of facts) {
          const scope = { learner_id: learner, purpose: ['storage', 'teaching'], sticky: false };
          await tx.insert('facts', { ...scope, id, type, current_rev: rev, created_tick: tick, changed_tick: tick });
          for (let revision = 1; revision <= rev; revision++) {
            await tx.insert('fact_revs', {
              ...scope, fact_id: id, rev: revision, kind: 'value', author: 'learner', command_id: id,
              tick, data: JSON.stringify(data),
            });
          }
        }
      }));

      const transparency = openTransparency(db, undefined, learner);
      const { origin, close } = await startStudioHttp(db, { transparency });
      const computeCredit = vi.spyOn(fireCredit, 'computeFireCredit');
      try {
        const api = studioJsonApi<Awaited<ReturnType<typeof transparency.memoryOverview>>>(origin, { strict: true });
        const profile = async () => {
          const response = await api('GET', '/api/memory/overview');
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          return response.body.conceptProfiles.find(p => p.conceptId === cPrereq);
        };
        expect(await profile()).toMatchObject({
          beliefState: 'unknown', priorBelief: null, fireBadge: expect.stringContaining('FIRe'),
        });
        expect(computeCredit).toHaveBeenCalledWith(expect.objectContaining({
          evidence: expect.arrayContaining([expect.objectContaining({ submissionId: attNew, submissionRev: 3 })]),
        }));

        const priorBelief = {
          priorReason: 'fire', probability: 0.32, interval: [0.2, 0.47], basisRefs: [{ id: attNew, rev: 3 }],
        };
        await db.tx({ learner }, tx => tx.withLearnerWrite(tick => seedDerivationSlot(tx, tick, {
          id: stableId('mo', 'fc-fire'), slotType: 'predict.forecast', slotKey: stableId('mo', 'k-fire'),
          deriver: 'learner/retention-forecast@1', manifest: { ...mkManifest(attNew), gatherTick: tick },
          value: {
            kind: 'value',
            value: {
              method: { id: 'cognition', version: '6.1' },
              estimate: { kind: 'unknown', reason: 'prior-belief-only:fire', priorBelief },
              input: {
                target: {
                  activity: 'frozen-workbook-item', paper: { id: paperNew, rev: 1 }, itemId: 'i1', condition: 'same-item',
                  gradingVersion: 'workbook-v1', dimensions: { kcId: cPrereq },
                },
                window: { requestedAt: asOf, through: '2026-11-25T09:05:00.000Z' }, observedThrough: tick, observations: [],
              },
            },
          },
        })));
        const fromEngine = await profile();
        expect(fromEngine?.beliefState).toBe('prior_belief');
        expect(fromEngine?.priorBelief).toEqual(priorBelief);
      } finally {
        computeCredit.mockRestore();
        await close();
      }
    }, { postgres: false });
  });

  it('drops revoked concepts and unauthorized forecast derivations cleanly', async () => {
    const cRevoked = factId(stableId('mo', 'c-revoked'));
    const env = createFakeOverviewDb({
      facts: [{ id: cRevoked, type: 'content.asset', data: { kind: 'concept', canonicalName: '已撤权概念', aliases: [], merged_into: null } }],
      deniedIds: new Set([cRevoked]),
    });
    const preloadFollowing = vi.fn(async (_ids: readonly FactId[]) => {});
    const result = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, readStorage: { ...env.readStorage, preloadFollowing },
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(preloadFollowing.mock.calls).toEqual([[[cRevoked]]]);
    expect(result.conceptProfiles).toEqual([]);
    expect(result.beliefState).toEqual({});
    expect(result.fireEdges).toEqual([]);
    expect(result.quietMasteryMirror).toEqual({ status: 'no_eligible_pair', reason: 'missing_witness' });
  });
});

describe('current memory window', () => {
  const type = 'companion.memoryAssertion';
  const id = (n: number) => factId(String(n).padStart(26, '0'));
  it('does not classify malformed or superseded misconception references as active', async () => {
    const facts = [1, 2].map(n => ({
      id: id(n), type, data: { version: 2, kind: 'misconception', belief: { supersedes: n === 2 ? { id: id(1) } : null } },
    }));
    const { tx, readStorage, check } = createFakeOverviewDb({ facts });
    expect(await readActiveMisconceptionConceptIds(tx, readStorage, check)).toEqual(new Set());
  });

  it('uses belief turn before citation, includes inaccessible successors in supersession and filters before paging', async () => {
    const facts = [1, 2, 3, 4, 5].map(n => ({
      id: id(n), type, purpose: n === 3 ? ['storage'] : ['all'],
      data: {
        version: 2, text: 'Topic', evidence_refs: [{ id: id(20) }],
        belief: {
          turn: id(10 + n), forgotten: n === 4 ? 'true' : false,
          supersedes: n === 3 ? { id: id(1) } : n === 5 ? { id: id(2) } : null,
        },
      },
    }));
    const { tx } = createFakeOverviewDb({ facts });
    const ids = async (opts: Parameters<typeof queryCurrentMemoryClaims>[1]) =>
      (await queryCurrentMemoryClaims(tx, { ...opts, type })).map(row => row.id);
    expect(await ids({ ownTurn: id(15), query: 'TOP' })).toEqual([id(2)]);
    expect(await ids({ ownTurn: id(20) })).toEqual([id(5)]);
    expect(await ids({ learner: true, before: id(5) })).toEqual([id(4), id(3)]);
  });

  it('checks legacy quotes and learner corrections against the teaching grant, author and exact span', async () => {
    const quote = '分步讲';
    const ref = (n: number) => ({ id: id(n), rev: 1, accessEpoch: '0' });
    const claim = { version: 1, category: 'claim', scope: { kind: 'general' }, text: '保留原话', action: 'remember',
      origin: 'turn', supersedes: null, evidence_refs: [{ ...ref(8), excerpt: quote, start: 1 }] };
    const facts = [
      { quote, source: ref(7) }, claim,
      { ...claim, action: 'correct', origin: 'learner', evidence_refs: [], supersedes: ref(2) },
      { ...claim, evidence_refs: [{ ...ref(8), excerpt: quote, start: 0 }] },
      { quote, source: ref(9) }, { quote, source: ref(10) },
    ].map((data, i) => ({ id: id(i + 1), type: 'companion.claim', data }));
    const env = createFakeOverviewDb({
      facts: [...facts, ...[7, 8, 9, 10].map(n => ({
        id: id(n), type: 'activity.studyTurn', purpose: ['all'],
        data: { caseId: 'companion', memoryVersion: 1, workspaceRevision: 'w', answer: n === 8 ? '请分步讲' : quote },
      }))],
      authors: new Map([[id(7), 'learner'], [id(8), 'learner'], [id(9), 'companion'], [id(10), 'learner']]),
      deniedTeachingIds: new Set([id(10)]),
    });
    const result = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(result.categories.claim.map(item => [item.id, item.basis])).toEqual([
      [id(3), [{ kind: 'turn-quote', ...ref(8), excerpt: quote, start: 1 }]],
      [id(1), [{ kind: 'turn-quote', ...ref(7), excerpt: quote, start: 0 }]],
    ]);
  });

  it('keeps preference grants and expired states distinct from the sorted directive and rule lanes', async () => {
    const claim = {
      version: 1, category: 'claim', action: 'remember', text: '声明', origin: 'learner',
      scope: { kind: 'general' }, evidence_refs: [], supersedes: null,
    };
    const expired = { ...claim, category: 'state', valid_until: '2025-01-01T08:00:00.000Z' };
    const facts = [
      { id: id(1), type: 'companion.claim', data: expired },
      { id: id(2), type: 'companion.claim', data: claim },
      { id: id(3), type: 'learner.preference', data: { text: '只保存' }, purpose: ['storage'] },
      { id: id(4), type: 'learner.preference', data: { text: '指定学科', scope: { subject: '数学' } } },
      { id: id(5), type: 'learner.preference', data: { text: '全局' } },
    ];
    const env = createFakeOverviewDb({ facts });
    const overview = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(overview.categories.preference.map(item => item.mayTeach)).toEqual([false, false, true]);
    expect(overview.categories.state).toMatchObject([{ id: id(1), expired: true, mayTeach: false }]);
    expect(overview.stickyDirectives.map(item => item.id)).toEqual([5, 4, 3, 2].map(id));
    expect(overview.lanes.rules.map(item => item.id)).toEqual([3, 4, 5, 2].map(id));
  });

  it('keeps an entire legacy assertion only if every evidence revision and access epoch still matches', async () => {
    const evidence = [7, 8].map(n => ({ id: id(n), rev: 1, accessEpoch: '2', itemId: 'i1', direction: 'support' }));
    const legacy = {
      text: '曾经做过', scope: { subject: '数学' }, links: [{ kind: 'source', id: id(7) }], evidence,
    };
    const facts = [
      { id: id(1), type, data: legacy, rev: 2, accessEpoch: '5' },
      { id: id(2), type, data: { ...legacy, evidence: [evidence[0], { ...evidence[1], accessEpoch: '1' }] } },
      ...[7, 8].map(n => ({ id: id(n), type: 'activity.workbookAttempt', accessEpoch: '2', data: {} })),
    ];
    const env = createFakeOverviewDb({ facts });
    const overview = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(overview.hypotheses).toMatchObject([{
      id: id(1), status: 'learner-corrected', sticky: true, kind: 'observation',
      basis: evidence.map(ref => ({ id: ref.id, anchor: ref.itemId, accessEpoch: '2', excerpt: '' })),
      actions: { correct: { body: { rev: 2, accessEpoch: '5' } } },
    }]);
    expect(overview.hypotheses[0]?.actions.undo).toBeUndefined();
    expect(overview.lanes.growth).toEqual(overview.hypotheses);
  });

  it('drops withdrawn playbooks before the cap and lets counterexamples override verified status', async () => {
    const facts = Array.from({ length: 36 }, (_, n) => ({
      id: id(n), type: 'learner.playbook', data: {
        withdrawn: n === 0 ? true : n === 1 ? 'true' : false, strategy_steps: [42, '一步'],
        status: 'verified', counterexamples: n === 2 ? [false, '反例'] : [],
      },
    }));
    const env = createFakeOverviewDb({ facts });
    const { lanes } = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(lanes.playbooks.map(p => p.id)).toEqual(facts.slice(2, 34).map(f => f.id));
    expect(lanes.playbooks[0]).toMatchObject({ status: 'anti_pattern', counterexamples: ['反例'], steps: ['一步'] });
    expect(lanes.playbooks[1]?.status).toBe('verified');
  });

  it('offers undo only for revision one created by an accepted completed command', async () => {
    const births = ['companion.saveBelief', 'companion.manageMemory', 'other', 'companion.saveBelief', 'companion.saveBelief']
      .map((type, n) => ({ factId: id(n), commandId: id(20 + n), type, state: n === 3 ? 'pending' : 'done' }));
    const facts = births.map(({ factId }, n) => ({
      id: factId, type: 'companion.claim', rev: n === 4 ? 2 : 1,
      data: { version: 1, category: 'claim', action: 'remember', text: '声明', origin: 'learner',
        scope: { kind: 'general' }, evidence_refs: [], supersedes: null },
    }));
    const env = createFakeOverviewDb({ facts, births });
    const result = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(env.birthReads).toEqual(['revisions', 'commands']);
    expect(result.categories.claim.map(item => item.actions.undo?.body.undo_token)).toEqual([
      undefined, undefined, undefined, claimUndoToken(id(21), id(1)), claimUndoToken(id(20), id(0)),
    ]);
  });

  it('preloads the first 50 claims without replacing a denied claim with the paging sentinel', async () => {
    const facts = Array.from({ length: 53 }, (_, n) => ({
      id: id(n), type: 'companion.claim',
      data: {
        version: 1, category: 'claim', action: 'remember', text: '声明', origin: 'learner',
        scope: { kind: 'general' }, evidence_refs: [], supersedes: null,
      },
    }));
    const env = createFakeOverviewDb({ facts, deniedIds: new Set([id(52)]) });
    const preloadFollowing = vi.fn(async (_ids: readonly FactId[]) => {});
    const result = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, readStorage: { ...env.readStorage, preloadFollowing },
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    const page = facts.toReversed().slice(0, 50).map(f => f.id);
    expect(preloadFollowing.mock.calls).toEqual([[page]]);
    expect(result.categories.claim.map(item => item.id)).toEqual(page.slice(1));
  });

  it('limits storage opens to 64 while reading the complete assertion history just once', async () => {
    const facts = Array.from({ length: 70 }, (_, n) => ({ id: id(n), type, data: {} }));
    const env = createFakeOverviewDb({ facts });
    const read = vi.spyOn(env.readStorage, 'fact');
    const preloadFollowing = vi.fn(async (_ids: readonly FactId[]) => {});
    const query = vi.spyOn(env.tx, 'query');
    await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, readStorage: { ...env.readStorage, preloadFollowing },
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    const page = facts.slice(0, 64).map(f => f.id);
    expect(preloadFollowing.mock.calls).toEqual([[page]]);
    expect(read.mock.calls.map(([id]) => id)).toEqual(page);
    const assertionReads = query.mock.calls.filter(([, args]) => Array.isArray(args?.[1]) && args[1].includes(type));
    expect(assertionReads).toHaveLength(1);
  });

  it('keeps learner declarations but refuses an inaccessible predecessor or a stale object', async () => {
    const base = { version: 1, category: 'claim', action: 'remember', text: '需保留', origin: 'learner',
      scope: { kind: 'general' }, evidence_refs: [], supersedes: null };
    const ref = { id: id(2), rev: 1, accessEpoch: '0' };
    const facts = [
      base, base, { ...base, action: 'correct', supersedes: ref },
      { ...base, scope: { kind: 'object', object: id(1), basis: [{ ...ref, id: id(1), accessEpoch: '1' }] } },
    ].map((data, i) => ({ id: id(i + 1), type: 'companion.claim', data }));
    const env = createFakeOverviewDb({ facts, deniedIds: new Set([id(2)]) });
    const overview = await readMemoryOverview(env.tx, '2026-11-20T08:00:00.000Z', {
      ...env, calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
    });
    expect(overview.categories.claim.map(item => item.id)).toEqual([id(1)]);
    expect(overview.categories.claim[0]?.basis).toEqual([{ kind: 'learner-declaration', ...ref, id: id(1) }]);
  });
});

describe('MAN-136 /memory/overview 门槛跃迁实证录', () => {
  const id = (key: string) => factId(stableId('anthology', key));
  const ref = (key: string) => ({ id: id(key), rev: 1 as Revision, accessEpoch: '0' as Tick });
  const asOf = '2026-11-20T08:00:00.000Z';
  const calibration = { status: 'unknown' as const, totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] };
  const makeCase = (key: string, submittedAt: string, outcome: 'correct' | 'incorrect') => {
    const paperId = id(`paper-${key}`);
    const answer = outcome === 'correct' ? 4 : 2;
    const paper = {
      title: '导数练习', materialId: null, savedAt: submittedAt,
      questions: [{
        id: 'item', kind: 'numeric', prompt: '求 x² 在 x=2 的导数', answer: 4, tolerance: 0, unit: null,
        explanation: null, sourceQuestionRef: { id: id('q'), rev: 1 },
      }],
    };
    const submission = { id: id(key), type: 'activity.workbookAttempt', rev: 1 as Revision };
    const data = {
      paperId, paper, requestId: `anthology-${key}`, submittedAt, gradingVersion: 'workbook-v1', answers: { item: answer },
      paperRev: 1, effectiveDurationMs: 2000, pacing: { version: 1, items: [] },
      feedback: [{
        questionId: 'item', result: outcome, answer, expected: { kind: 'numeric', value: 4, tolerance: 0, unit: null }, explanation: null,
      }],
    };
    const evidence = {
      conceptId: id('kc'), submission, questionId: id('q'), questionRev: 1 as Revision, itemId: 'item',
      occurredAt: submittedAt, recordedTick: '10' as Tick, outcome, exposure: 'independent', helpLevel: 'independent',
      basisRefs: [
        { id: paperId, rev: 1 as Revision, type: 'activity.workbookPaper' },
        { id: id('edge'), rev: 1 as Revision, type: 'content.knowledgeEdge' },
      ],
    } as const;
    return { facts: [{ ...submission, data }, { id: paperId, type: 'activity.workbookPaper', data: paper }], evidence };
  };
  const old = makeCase('old', '2026-09-10T09:00:00.000Z', 'incorrect');
  const recent = makeCase('recent', '2026-11-18T09:00:00.000Z', 'correct');
  const base: SeedFact[] = [
    { id: id('kc'), type: 'content.asset', data: { kind: 'concept', canonicalName: '链式求导' } },
    { id: id('q'), type: 'content.asset', data: { kind: 'question' } },
    { id: id('edge'), type: 'content.knowledgeEdge', data: {
      kind: 'targets_concept', scope: 'calculus', from: { kind: 'question', sourceUse: ref('q') },
      to: { kind: 'concept', sourceUse: ref('kc') }, sourceUses: [ref('q'), ref('kc')],
    } },
    ...old.facts, ...recent.facts,
  ];
  async function overview(
    seed: Partial<Parameters<typeof createFakeOverviewDb>[0]> = {},
    options: Partial<Parameters<typeof readMemoryOverview>[2]> = {},
  ) {
    const env = createFakeOverviewDb({ facts: base, ...seed });
    const result = await readMemoryOverview(env.tx, asOf, {
      ...env, calibration, attemptEvidence: [old.evidence, recent.evidence], ...options,
    });
    return result.thresholdAnthology;
  }

  it('按真实作答摘录并挂接可用口诀、已验证讲法和本条声明，撤权后单独移除附件', async () => {
    const entry = (await overview()).quarters[0]!.entries[0]!;
    expect(entry).toMatchObject({
      past: { stuckExcerpt: '求 x² 在 x=2 的导数 · 我的作答：2', href: `/papers/${id('paper-old')}?attempt=${id('old')}&item=item` },
      present: {
        excerpt: '求 x² 在 x=2 的导数 · 我的作答：4', kind: 'independent',
        href: `/papers/${id('paper-recent')}?attempt=${id('recent')}&item=item`,
      },
    });
    expect(await overview({}, { dismissedAnthologyIds: [entry.id] })).toEqual({ asOf, quarters: [], totalEntries: 0 });
    const facts = [...base, {
      id: id('pin'), type: 'activity.ownWordsTakeaway', data: {
        version: 1, authority: 'directive', category: 'claim', origin: 'learner', action: 'remember',
        scope: {
          kind: 'object', object: id('kc'), anchor: { paperId: id('paper-old'), itemId: 'item' }, basis: [ref('kc'), ref('old')],
        },
        evidence_refs: [], supersedes: null, sticky: true, text: '先看内层', valid_until: null,
      },
    }, {
      id: id('note'), type: 'learner.preference', data: { scope: { context: entry.id }, text: '先分层！' },
    }, {
      id: id('pb'), type: 'learner.playbook', data: {
        version: 1, strategyId: '拆解', status: 'verified', scope: { triggerConcepts: [id('kc')] },
        preconditions: ['复合函数'], strategy_steps: ['拆成两层'], counterexamples: [], exit_conditions: ['完成'],
        reflection: { rationale: '分层求导', metric: '订正', evidence_refs: [ref('old')] },
      },
    }];
    expect((await overview({ facts })).quarters[0]!.entries[0]).toMatchObject({
      pin: { text: '先看内层' }, playbook: { strategyId: '拆解' }, note: '先分层。',
    });
    const deniedTeachingIds = new Set([id('pb'), id('pin'), id('note')]);
    expect((await overview({ facts, deniedTeachingIds })).quarters[0]!.entries[0]).toMatchObject({
      pin: null, playbook: null, note: null,
    });
  });

  it('D06：storage 可见但 teaching 已撤回的见证、原卷、题源与概念均不能入选', async () => {
    for (const key of ['old', 'recent', 'paper-old', 'paper-recent', 'q', 'kc', 'edge']) {
      expect((await overview({ deniedTeachingIds: new Set([id(key)]) })).totalEntries).toBe(0);
    }
    for (const purpose of [['storage'], ['teaching', 'turn-only'], ['teaching', 'ephemeral_24h'], ['teaching', 'save_only']]) {
      const facts = base.map(f => f.id === id('recent') ? { ...f, purpose } : f);
      expect((await overview({ facts })).totalEntries).toBe(0);
    }
    const assisted = { ...recent.evidence, exposure: 'exposed' as const, helpLevel: 'hinted' as const };
    expect((await overview({}, { attemptEvidence: [old.evidence, assisted] })).totalEntries).toBe(0);
  });

  it('只允许本次高负荷作答有当前有效的 model-competition@1 实证时提前入选', async () => {
    const earlier = makeCase('earlier', '2026-09-12T09:00:00.000Z', 'correct');
    const facts = [...base, ...earlier.facts];
    const options = { attemptEvidence: [old.evidence, earlier.evidence] };
    const derivation: SeedDerivation = {
      id: id('model'), slot_type: 'learner.modelCompetition', slot_key: id('kc'), effective_tick: '25',
      deriver: 'learner/model-competition@1',
      manifest: {
        version: 1, learner: stableId('test-learner', 'overview'), purpose: 'storage', gatherTick: '20',
        inputs: ['earlier', 'recent'].map(k => ({ kind: 'fact', mode: 'following', ...ref(k) })),
      },
      value: { kind: 'value', value: {
        state: 'observed', competing_models: [], camouflage_zone: false, high_load_passes: 1, low_load_passes: 0,
        relapse_state: 'inhibited_under_load', evidence_refs: [ref('earlier')],
      } },
    };
    const seed = { facts, derivations: [derivation] };
    expect((await overview({ facts }, options)).totalEntries).toBe(0);
    expect((await overview(seed, options)).quarters[0]!.entries[0]!.present.kind).toBe('inhibited_under_load');
    expect((await overview({ ...seed, deniedTeachingIds: new Set([id('recent')]) }, options)).totalEntries).toBe(0);
    // 同一份作答里同概念若有错题，或后续又出现复发错题，都不能把该历史作答标为高负荷已稳住
    const sameAttemptWrong = { ...earlier.evidence, itemId: 'item-2', outcome: 'incorrect' as const };
    expect((await overview(seed, { attemptEvidence: [old.evidence, earlier.evidence, sameAttemptWrong] })).totalEntries).toBe(0);
    const relapse = makeCase('relapse', '2026-09-14T09:00:00.000Z', 'incorrect');
    expect((await overview(
      { ...seed, facts: [...facts, ...relapse.facts] },
      { attemptEvidence: [old.evidence, earlier.evidence, relapse.evidence] },
    )).totalEntries).toBe(0);
  });
});
