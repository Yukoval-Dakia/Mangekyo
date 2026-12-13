import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { WireSlice } from '../../executors/python-deriver/schema.ts';
import {
  buildCanonicalEvidenceSliceV2,
  cognitiveRebuttalSignal,
  cognitiveRebuttalType,
  projectCognitiveRebuttalsIntoEvents,
  type CognitiveRebuttalRecord,
} from './views/evidence-slice-v2.ts';
import { buildSelectionEvidenceSlice } from './views/question-selection.ts';
import { indexRecordFlowSnapshot } from './views/record-flow.ts';
import type { CognitionOutput } from './views/retention.ts';
import { assertCognitionTristateInvariant, type CognitionHardGateResult } from './views/shadow-calibration-pk.ts';
import { atDay, mkCrit, mkEv, mkSlice } from './test/evidence.ts';

type V6Out = CognitionOutput & CognitionHardGateResult;

async function derive61(host: PythonDeriverHost, slice: WireSlice): Promise<V6Out> {
  const res = await host.derive('learner/cognition@6.1', slice, { priorBundle: 'builtin' });
  expect(res.kind).toBe('ok');
  if (res.kind !== 'ok' || res.outcome.kind !== 'value') throw new Error('expected ok value');
  const value = res.outcome.value as V6Out;
  expect(assertCognitionTristateInvariant(value).ok).toBe(true);
  return value;
}

const obs = (res: V6Out, kc: string) => {
  const b = res.beliefs_v2?.find(x => x.kc_id === kc);
  if (!b || b.state !== 'observed' || !b.control_state) throw new Error(`missing observed belief ${kc}`);
  return b;
};

const AUTH = { purpose: ['cognition'], recipient_id: 'man-123-test', inputs: [] } as const;
const withRebuttals = (slice: WireSlice, rebuttals: readonly CognitiveRebuttalRecord[], extra?: Partial<WireSlice>): WireSlice =>
  buildCanonicalEvidenceSliceV2({
    ...(slice as unknown as Parameters<typeof buildCanonicalEvidenceSliceV2>[0]),
    ...(extra as unknown as Partial<Parameters<typeof buildCanonicalEvidenceSliceV2>[0]>),
    authorization: AUTH,
    rebuttals,
  }) as unknown as WireSlice;

describe('MAN-123 cognitive rebuttal projection -> cognition@6.1 mathematical invariants', () => {
  let host: PythonDeriverHost;
  beforeAll(() => { host = createPythonDeriverHost(); host.warmup(); });
  afterAll(async () => { await host.close(); });

  it('keeps C1 shadow parity bit-for-bit identical when no rebuttals are present', async () => {
    const baseSlice = mkSlice({
      as_of_at: atDay(4),
      events: [mkEv('s1', ['K1'], { occurred_at: atDay(0) }), mkEv('s2', ['K1'], { occurred_at: atDay(2) })],
      candidate_pool: [{ ref: 'q1', concept_ids: ['K1'], item_novelty: 'transfer', est_min: 3 }],
    });
    const rebuilt = withRebuttals(baseSlice, []);
    const [a, b] = await Promise.all([derive61(host, baseSlice), derive61(host, rebuilt)]);
    expect(b).toEqual(a);
  });

  it('lucky_guess weakens positive evidence, widens sigma2, blocks FIRe credit, and preserves original outcome', async () => {
    const cg = {
      nodes: [
        { kc_id: 'H', kli_profile: 'procedural_fluency' as const },
        { kc_id: 'P', kli_profile: 'procedural_fluency' as const },
      ],
      edges: [{ from_kc_id: 'H', to_kc_id: 'P', kind: 'encompasses' as const, weight: 0.85, verified: true, ref: { id: 'e1', rev: 1 } }],
    };
    const events = [
      mkEv('p1', ['P'], { occurred_at: atDay(0) }),
      mkEv('h1', ['H'], { occurred_at: atDay(2), effective_duration_ms: 12_000 }),
    ];
    const rebuttals: CognitiveRebuttalRecord[] = [{
      id: 'reb-guess-1',
      rev: 1,
      data: { kind: 'lucky_guess', conceptId: 'H', targetSubmissionId: 'h1', declaredAt: atDay(2.1) },
    }];
    const plainSlice = mkSlice({ as_of_at: atDay(3), concept_graph: cg as unknown as NonNullable<WireSlice['concept_graph']>, events });
    const guessSlice = withRebuttals(plainSlice, rebuttals);
    const h1Event = guessSlice.events.find(e => e.ref === 'h1');
    expect(h1Event?.outcome).toBe('correct');
    expect(h1Event?.claim_ids).toContain(cognitiveRebuttalSignal('lucky_guess', 'reb-guess-1'));

    const [plain, guessed] = await Promise.all([derive61(host, plainSlice), derive61(host, guessSlice)]);
    const hPlain = obs(plain, 'H');
    const hGuess = obs(guessed, 'H');
    const pPlain = obs(plain, 'P');
    const pGuess = obs(guessed, 'P');

    expect(hGuess.control_state!.mu).toBeLessThan(hPlain.control_state!.mu);
    expect(hGuess.control_state!.sigma2).toBeGreaterThan(hPlain.control_state!.sigma2);
    expect(hGuess.control_state!.s_long).toBeLessThan(hPlain.control_state!.s_long);
    expect(pGuess.control_state!.s_long).toBeLessThan(pPlain.control_state!.s_long);
    expect((guessed.anomalies ?? []).some(a => a.type === 'lucky-guess-check')).toBe(true);
  });

  it('execution_slip preserves original incorrect outcome, reduces theta penalty, and blocks false blindspot diagnosis', async () => {
    const itemModel = { discrimination: 1.8, difficulty: 0, guess: 0.05, slip: 0.05, source: 'calibrated' as const };
    const events = [
      mkEv('a0', ['K1'], { occurred_at: atDay(0), outcome: 'correct', item_model: itemModel }),
      mkEv('a1', ['K1'], { occurred_at: atDay(0.1), outcome: 'correct', item_model: itemModel }),
      mkEv('a2', ['K1'], { occurred_at: atDay(0.2), outcome: 'incorrect', confidence: 0.9, item_model: itemModel }),
      mkEv('a3', ['K1'], { occurred_at: atDay(0.3), outcome: 'incorrect', confidence: 0.9, item_model: itemModel }),
    ];
    const rebuttals: CognitiveRebuttalRecord[] = [
      { id: 'reb-slip-2', rev: 1, data: { kind: 'execution_slip', conceptId: 'K1', targetSubmissionId: 'a2', declaredAt: atDay(0.6) } },
      { id: 'reb-slip-3', rev: 1, data: { kind: 'execution_slip', conceptId: 'K1', targetSubmissionId: 'a3', declaredAt: atDay(0.9) } },
    ];
    const plainSlice = mkSlice({ as_of_at: atDay(1), events });
    const slipSlice = withRebuttals(plainSlice, rebuttals);
    expect(slipSlice.events.filter(e => e.ref === 'a2' || e.ref === 'a3').every(e => e.outcome === 'incorrect')).toBe(true);

    const [plain, slipped] = await Promise.all([derive61(host, plainSlice), derive61(host, slipSlice)]);
    const kPlain = obs(plain, 'K1');
    const kSlip = obs(slipped, 'K1');

    expect(kSlip.control_state!.mu).toBeGreaterThan(kPlain.control_state!.mu);
    expect(kPlain.env_policy?.micro_response).toBe('counterexample');
    expect(kPlain.env_policy?.action).toBe('counterexample');
    expect(kSlip.env_policy?.micro_response).not.toBe('counterexample');
    expect(kSlip.env_policy?.action).not.toBe('counterexample');
    expect(kSlip.env_policy?.explanation_depth).not.toBe('full_derivation');
    expect((slipped.anomalies ?? []).some(a => a.type === 'high-confidence-error')).toBe(false);
  });

  it('feel_shaky widens posterior sigma2 without changing theta or historical scores and lifts into high_uncertainty', async () => {
    const events = [
      mkEv('k1', ['K1'], { occurred_at: atDay(0) }),
      mkEv('k2', ['K1'], { occurred_at: atDay(2) }),
      mkEv('k3', ['K1'], { occurred_at: atDay(5) }),
    ];
    const candidate_pool = [{ ref: 'probe-k1', concept_ids: ['K1'], item_novelty: 'transfer' as const, est_min: 3 }];
    const plainSlice = mkSlice({ as_of_at: atDay(6), events, candidate_pool });
    const shakySlice = withRebuttals(plainSlice, [
      { id: 'reb-shaky-1', rev: 1, data: { kind: 'feel_shaky', conceptId: 'K1', declaredAt: atDay(5.5) } },
    ]);

    const [plain, shaky] = await Promise.all([derive61(host, plainSlice), derive61(host, shakySlice)]);
    const kPlain = obs(plain, 'K1');
    const kShaky = obs(shaky, 'K1');

    expect(kShaky.control_state!.mu).toBe(kPlain.control_state!.mu);
    expect(kShaky.control_state!.sigma2).toBeGreaterThan(kPlain.control_state!.sigma2);
    expect(kShaky.interval![1] - kShaky.interval![0]).toBeGreaterThan(kPlain.interval![1] - kPlain.interval![0]);
    expect(shaky.ranked_probes?.[0]?.lane).toBe('high_uncertainty');
  });

  it('feel_solid_verify NEVER inflates theta or probability and prioritizes 1 high-MI verification probe until a real pass arrives', async () => {
    const events = [
      mkEv('a1', ['K1'], { occurred_at: atDay(0), outcome: 'incorrect' }),
      mkEv('a2', ['K1'], { occurred_at: atDay(1), outcome: 'incorrect' }),
      mkEv('b1', ['K2'], { occurred_at: atDay(0), outcome: 'correct' }),
      mkEv('b2', ['K2'], { occurred_at: atDay(2), outcome: 'correct' }),
    ];
    const candidate_pool = [
      { ref: 'q-k2', concept_ids: ['K2'], item_novelty: 'transfer' as const, est_min: 2 },
      { ref: 'q-k1', concept_ids: ['K1'], item_novelty: 'transfer' as const, est_min: 2 },
    ];
    const plainSlice = mkSlice({ as_of_at: atDay(3), events, candidate_pool });
    const verifySlice = withRebuttals(plainSlice, [
      { id: 'reb-solid-1', rev: 1, data: { kind: 'feel_solid_verify', conceptId: 'K1', declaredAt: atDay(2.5) } },
    ]);

    const [plain, verified] = await Promise.all([derive61(host, plainSlice), derive61(host, verifySlice)]);
    const kPlain = obs(plain, 'K1');
    const kVerify = obs(verified, 'K1');

    expect(kVerify.control_state!.mu).toBe(kPlain.control_state!.mu);
    expect(kVerify.probability).toBe(kPlain.probability);
    expect(kVerify.control_state!.s_long).toBe(kPlain.control_state!.s_long);
    expect(verified.ranked_probes?.[0]?.ref).toBe('q-k1');
    expect(verified.ranked_probes?.[0]?.reason_code).toBe('verify-feel-solid');

    // Once a real independent pass arrives after declaredAt, verify intent clears naturally.
    const afterRealPass = withRebuttals(
      plainSlice,
      [{ id: 'reb-solid-1', rev: 1, data: { kind: 'feel_solid_verify', conceptId: 'K1', declaredAt: atDay(2.5) } }],
      { as_of_at: atDay(4), events: [...events, mkEv('a3', ['K1'], { occurred_at: atDay(3.5), outcome: 'correct' })] },
    );
    const passed = await derive61(host, afterRealPass);
    expect(passed.ranked_probes?.find(p => p.ref === 'q-k1')?.reason_code).not.toBe('verify-feel-solid');
  });

  it('auto-projects live learner.cognitiveRebuttal facts inside buildSelectionEvidenceSlice', () => {
    const snap = indexRecordFlowSnapshot([
      { id: 'c1', type: 'content.asset', rev: 1, author: 'learner', createdTick: '1', data: { kind: 'concept', title: '链式求导' } },
      { id: 'q1', type: 'content.asset', rev: 1, author: 'learner', createdTick: '1', data: { kind: 'question', title: '例题 1' } },
      {
        id: 'e1', type: 'content.knowledgeEdge', rev: 1, author: 'learner', createdTick: '2',
        data: { kind: 'targets_concept', from: { kind: 'question', sourceUse: { id: 'q1' } }, to: { kind: 'concept', sourceUse: { id: 'c1' } } },
      },
      {
        id: 'p1', type: 'activity.workbookPaper', rev: 1, author: 'learner', createdTick: '2',
        data: { questions: [{ id: 'i1', sourceQuestionRef: { id: 'q1', rev: 1 } }] },
      },
      {
        id: 'att1', type: 'activity.workbookAttempt', rev: 1, author: 'learner', createdTick: '3',
        data: { paperId: 'p1', submittedAt: atDay(1), helpLevel: 'independent', feedback: [{ questionId: 'i1', result: 'correct' }] },
      },
      {
        id: 'reb1', type: cognitiveRebuttalType, rev: 1, author: 'learner', createdTick: '4',
        data: { kind: 'lucky_guess', conceptId: 'c1', targetSubmissionId: 'att1', declaredAt: atDay(1.5) },
      },
    ], []);
    const built = buildSelectionEvidenceSlice({ clockWatermark: '4', asOfAt: atDay(2), exposureLocks: [], candidates: [], snap });
    expect(built.slice.events.find(e => e.ref === 'att1#i1')?.claim_ids).toContain('rebuttal:lucky_guess:reb1');
    const unmatched = projectCognitiveRebuttalsIntoEvents([], [
      { id: 'reb2', rev: 1, data: { kind: 'feel_shaky', conceptId: 'c1', declaredAt: atDay(1.6) } },
    ]);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]?.outcome).toBe('unknown');
  });

  it('scopes lucky_guess and execution_slip rebuttals to the targeted concept on multi-concept attempts', async () => {
    const multiEvent = mkEv('m1', ['A', 'B'], {
      occurred_at: atDay(1),
      criteria: [mkCrit('crit-a', ['A']), mkCrit('crit-b', ['B'])],
    });
    const plainSlice = mkSlice({ as_of_at: atDay(2), events: [multiEvent] });
    const guessSlice = withRebuttals(plainSlice, [{
      id: 'reb-a', rev: 1,
      data: { kind: 'lucky_guess', conceptId: 'A', targetSubmissionId: 'm1', declaredAt: atDay(1.2) },
    }]);
    expect(guessSlice.events[0]?.claim_ids).toContain(cognitiveRebuttalSignal('lucky_guess', 'reb-a', 'A'));
    const [plain, guessed] = await Promise.all([derive61(host, plainSlice), derive61(host, guessSlice)]);
    expect(obs(guessed, 'A').control_state!.mu).toBeLessThan(obs(plain, 'A').control_state!.mu);
    expect(obs(guessed, 'A').control_state!.sigma2).toBeGreaterThan(obs(plain, 'A').control_state!.sigma2 + 0.25);
    expect(obs(guessed, 'A').control_state!.s_long).toBeLessThan(obs(plain, 'A').control_state!.s_long);
    expect(Math.abs(obs(guessed, 'B').control_state!.sigma2 - obs(plain, 'B').control_state!.sigma2)).toBeLessThan(0.01);
    expect(obs(guessed, 'B').control_state!.s_long).toBeGreaterThan(obs(guessed, 'A').control_state!.s_long);
    const bOnly = withRebuttals(mkSlice({ as_of_at: atDay(2), events: [mkEv('m1', ['B'], { occurred_at: atDay(1) })] }), [{
      id: 'reb-a', rev: 1,
      data: { kind: 'lucky_guess', conceptId: 'A', targetSubmissionId: 'm1', declaredAt: atDay(1.2) },
    }]);
    expect(bOnly.events.find(e => e.ref === 'm1')?.claim_ids).toEqual([]);
    const sameAttemptItems = withRebuttals(mkSlice({
      as_of_at: atDay(2),
      events: [
        mkEv('["att-multi","q1"]', ['A'], {
          fact_ref: { id: 'att-multi', rev: 1 }, item_id: 'q1', occurred_at: atDay(1), outcome: 'incorrect',
        }),
        mkEv('["att-multi","q2"]', ['A'], {
          fact_ref: { id: 'att-multi', rev: 1 }, item_id: 'q2', occurred_at: atDay(1), outcome: 'incorrect',
        }),
      ],
    }), [{
      id: 'reb-q1', rev: 1,
      data: { kind: 'execution_slip', conceptId: 'A', targetSubmissionId: 'att-multi#q1', declaredAt: atDay(1.2) },
    }]);
    expect(sameAttemptItems.events.find(e => e.item_id === 'q1')?.claim_ids).toContain('rebuttal:execution_slip:reb-q1');
    expect(sameAttemptItems.events.find(e => e.item_id === 'q2')?.claim_ids).toEqual([]);
  });
});
