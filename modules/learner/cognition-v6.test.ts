import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Tick } from '@mangekyo/kernel';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { WireSlice } from '../../executors/python-deriver/schema.ts';
import { defaultRetentionMethod, freezeCognition, type CognitionOutput, type RetentionInput } from './views/retention.ts';
import { buildRetentionForecastPayload } from './views/retention-slice.ts';
import { assertCognitionTristateInvariant, type CognitionHardGateResult } from './views/shadow-calibration-pk.ts';
import { atDay, fid, mkCrit, mkEv, mkSlice, rev } from './test/evidence.ts';

type V6Out = CognitionOutput & CognitionHardGateResult;

async function derive61(host: PythonDeriverHost, slice: WireSlice, priorBundle: 'shipped' | 'builtin' = 'builtin'): Promise<V6Out> {
  const res = await host.derive('learner/cognition@6.1', slice, { priorBundle });
  expect(res).toMatchObject({ kind: 'ok' });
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

describe('learner/cognition@6.1 bidirectional FIRe, FSRS-6 w20/CMRR, ln(RT) & freezeCognition', () => {
  let host: PythonDeriverHost;
  beforeAll(() => {
    host = createPythonDeriverHost();
    host.warmup();
  });
  afterAll(async () => { await host.close(); });

  const derive = (input: Partial<WireSlice>) => derive61(host, mkSlice(input));
  const edge = (from_kc_id: string, to_kc_id: string, kind: 'prereq_of' | 'encompasses', id: string) => ({
    from_kc_id, to_kc_id, kind, weight: 0.8, verified: true, ref: { id, rev: 1 },
  });
  const directedGraph = (
    ids: string[], kli_profile: 'memory_discrimination' | 'procedural_fluency', edges: ReturnType<typeof edge>[],
  ) => ({ nodes: ids.map(kc_id => ({ kc_id, kli_profile })), edges }) as unknown as NonNullable<WireSlice['concept_graph']>;
  const proceduralGraph = (id: string) => directedGraph(['H', 'P'], 'procedural_fluency', [edge('H', 'P', 'encompasses', id)]);
  const deriveAt = (day: number, events: ReturnType<typeof mkEv>[], extra: Partial<WireSlice> = {}) =>
    derive({ as_of_at: atDay(day), events, ...extra });
  const itemTarget = (paper: string, itemId: string, dimensions?: { kcId: string }) => ({
    activity: 'frozen-workbook-item' as const, paper: { id: fid(paper), rev: rev(1) },
    itemId, condition: 'same-item' as const, gradingVersion: '1', ...(dimensions ? { dimensions } : {}),
  });

  it('MAN-641 全图检查点只恢复同版同序前缀，FIRe、多概念、受助与反驳逐字段等价', async () => {
    const method = 'learner/cognition@6.1';
    const earlier = mkEv('higher', ['H'], { effective_duration_ms: 15_000 });
    const missed = mkEv('miss', ['P'], { occurred_at: atDay(2), outcome: 'incorrect', confidence: 0.9 });
    const prefix = mkSlice({ as_of_at: atDay(3), concept_graph: proceduralGraph('verified'), events: [earlier, missed] });
    const initial = await host.derive(method, prefix, { replay: { base: '', publish: true } });
    if (initial.kind !== 'ok' || !initial.replay?.state) throw new Error('missing checkpoint');
    const base = initial.replay.state;
    const extra = [
      mkEv('help', ['H'], { occurred_at: atDay(4), help_level: 'hinted' }),
      mkEv('rebuttal', ['P'], { occurred_at: atDay(4), outcome: 'unknown', claim_ids: ['rebuttal:feel_shaky:observation:P'] }),
      mkEv('together', ['H', 'P'], { occurred_at: atDay(5), criteria: [mkCrit('c', ['H', 'P'])] }),
    ];
    const next = { ...prefix, as_of_at: atDay(8), events: [...prefix.events, ...extra] };
    const compare = async (input: WireSlice, reused: number, deriver = method, state = base) => {
      const actual = await host.derive(deriver, input, { replay: { base: state, publish: false } });
      expect(actual).toMatchObject({ kind: 'ok', replay: { reused } });
      if (actual.kind === 'ok') expect(await host.derive(deriver, input)).toEqual({ kind: 'ok', outcome: actual.outcome });
    };
    const corrected = mkEv('miss', ['P'], { occurred_at: atDay(2), outcome: 'correct', confidence: 0.9 });
    for (const [input, reused, deriver, state] of [
      [next, 2], [{ ...next, concept_graph: proceduralGraph('replacement') }, 0],
      [{ ...next, events: [earlier, corrected, ...extra] }, 0],
      [{ ...next, events: [...next.events, mkEv('late', ['H'], { occurred_at: atDay(1) })] }, 0],
      [next, 0, 'learner/cognition@6'], [next, 0, method, base.slice(0, -1)],
    ] as const) await compare(input, reused, deriver, state);
  });

  it('bidirectional FIRe: upward failure penetration, speed/misconception blocking, and reference_peek attenuation', async () => {
    expect(defaultRetentionMethod).toBe('cognition@6.1');
    const graph = proceduralGraph('e1');
    const higher = [mkEv('h1', ['H']), mkEv('h2', ['H'], { occurred_at: atDay(2) })];
    const missed = mkEv('pm', ['P'], { occurred_at: atDay(3), outcome: 'incorrect', error_stage: 'modeling' });
    const transfer = (duration: number, prior = {}) => deriveAt(5, [
      mkEv('p1', ['P'], prior), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: duration }),
    ], { concept_graph: graph });
    const retest = (help = {}) => deriveAt(5, [mkEv('a1', ['K']), mkEv('a2', ['K'], { occurred_at: atDay(3), ...help })]);
    const [baseH, penH, fastDown, slowBlocked, hcBlocked, cleanPass, peekPass, assisted, singleOnly] =
      await Promise.all([
      deriveAt(4, higher, { concept_graph: graph }), deriveAt(4, [...higher, missed], { concept_graph: graph }),
      transfer(15_000), transfer(120_000), transfer(15_000, { outcome: 'incorrect', confidence: 0.9 }),
      retest(), retest({ method: 'reference_peek' }), retest({ help_level: 'hinted' }),
      deriveAt(5, [mkEv('a1', ['K'], { occurred_at: atDay(0) })]),
    ]);
    expect([
      obs(penH, 'H').control_state!.var > obs(baseH, 'H').control_state!.var,
      obs(penH, 'H').control_state!.s_long < obs(baseH, 'H').control_state!.s_long,
      obs(fastDown, 'P').control_state!.s_long > obs(slowBlocked, 'P').control_state!.s_long,
      obs(hcBlocked, 'P').control_state!.s_long < obs(fastDown, 'P').control_state!.s_long,
      obs(peekPass, 'K').control_state!.s_long < obs(cleanPass, 'K').control_state!.s_long,
      obs(peekPass, 'K').control_state!.mu > obs(assisted, 'K').control_state!.mu,
      obs(assisted, 'K').probability === obs(singleOnly, 'K').probability,
    ]).toEqual(Array(7).fill(true));
  });

  it('FSRS-6 decay, same-day stability, exam CMRR, response time and fatigue bounds', async () => {
    const cg = { nodes: [
      { kc_id: 'DECL', kli_profile: 'memory_discrimination' as const },
      { kc_id: 'PROC', kli_profile: 'procedural_fluency' as const },
      { kc_id: 'PRIN', kli_profile: 'principle_intuition' as const },
    ], edges: [] };
    const recalls = (kc: string, days: number[], duration?: number) => days.map((day, i) => mkEv(kc + i, [kc], {
      occurred_at: atDay(day), ...(duration !== undefined && { effective_duration_ms: duration }),
    }));
    const timed = (ms: number) => deriveAt(6, recalls('DECL', [0, 3], ms), { concept_graph: cg });
    const [kliOut, sameDay, spaced, examNear, fastRt, slowRt, fatigue] = await Promise.all([
      deriveAt(20, cg.nodes.map(n => mkEv(n.kc_id, [n.kc_id])), { concept_graph: cg }),
      deriveAt(2, recalls('SD', [0, 0.05, 0.1, 0.15])), deriveAt(10, recalls('SP', [0, 3, 8])),
      deriveAt(5, [mkEv('ex1', ['EX'])],
        { constraints: { budget_min: null, locks: [], deadlines: [], exam_horizon_days: 1 } }),
      timed(900), timed(9500),
      deriveAt(1.01, [
        mkEv('f1', ['FT'], { occurred_at: atDay(1.001), outcome: 'incorrect', effective_duration_ms: 600 }),
        mkEv('f2', ['FT'], { occurred_at: atDay(1.003), outcome: 'incorrect', effective_duration_ms: 700 }),
        mkEv('f3', ['FT'], { occurred_at: atDay(1.005), outcome: 'incorrect', effective_duration_ms: 500 }),
        mkEv('lg', ['LG'], { occurred_at: atDay(0.5), outcome: 'correct', confidence: 0.2 }),
      ]),
    ]);
    expect([
      obs(kliOut, 'DECL').r_now! < obs(kliOut, 'PROC').r_now!,
      obs(kliOut, 'PROC').r_now! < obs(kliOut, 'PRIN').r_now!,
      obs(sameDay, 'SD').control_state!.s_long < obs(spaced, 'SP').control_state!.s_long,
      obs(sameDay, 'SD').control_state!.s_long < 4.0,
      obs(examNear, 'EX').control_state!.r_mrr <= 0.95,
      obs(examNear, 'EX').control_state!.r_mrr > obs(spaced, 'SP').control_state!.r_mrr,
      obs(fastRt, 'DECL').control_state!.s_long > obs(slowRt, 'DECL').control_state!.s_long,
      fastRt.stopping_signal?.fatigue_kind === null,
      Boolean(fatigue.anomalies?.some(a => a.type === 'lucky-guess-check')),
    ]).toEqual(Array(9).fill(true));
    expect(fatigue.stopping_signal).toMatchObject({ stop_recommended: true, reason: 'fatigue_early_stop', fatigue_kind: 'rush' });
  });

  it('freezes observed control state while preserving an unobserved prerequisite as prior belief', async () => {
    const cg = proceduralGraph('e') as unknown as NonNullable<Parameters<typeof buildRetentionForecastPayload>[0]['conceptGraph']>;
    const built = buildRetentionForecastPayload({
      snapshotTick: '10' as Tick, cutoff: '10' as Tick, method: 'cognition@6.1', targetDimensions: ['H'],
      target: itemTarget('p1', 'q1'), window: { requestedAt: atDay(2), through: atDay(9) }, conceptGraph: cg,
      rows: [{ observation: { submission: { id: fid('s1'), rev: rev(1) }, submittedAt: atDay(1),
        admittedAt: '5' as Tick, result: 'correct', exposure: { kind: 'independent' } },
        helpLevel: 'independent', novelty: 'same', concepts: ['H'], recordedAt: '5' as Tick,
        itemModel: { discrimination: 1.5, difficulty: 0.2, guess: 0.05, slip: 0.05, source: 'calibrated' } }],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error('expected ok');
    expect(built.value.canonicalEvidence).toMatchObject({
      schema_version: 'v2', concept_graph: { nodes: expect.any(Array), edges: expect.any(Array) },
      events: [{ item_model: { discrimination: 1.5 } }],
    });
    const out = await derive61(host, built.value.canonicalEvidence as unknown as WireSlice);
    const retIn: RetentionInput = {
      target: built.value.target, window: built.value.window, observedThrough: '10' as Tick,
      observations: built.value.observations, canonicalEvidence: built.value.canonicalEvidence,
    };
    const frozenH = freezeCognition(retIn, out);
    expect(frozenH.estimate).toMatchObject({ kind: 'probabilistic', envPolicy: { knowledge_form: 'faded_micro_drill' },
      stoppingSignal: { reason: expect.any(String), fatigue_kind: null } });
    if (frozenH.estimate.kind === 'probabilistic') {
      expect([frozenH.estimate.controlState!.s_long > 0, Boolean(frozenH.estimate.stoppingSignal?.reason)])
        .toEqual([true, true]);
    }
    const frozenP = freezeCognition({ ...retIn, target: { ...retIn.target, dimensions: { kcId: 'P' } } }, out);
    expect([frozenP.estimate, out.beliefs_v2?.find(b => b.kc_id === 'P')?.state]).toMatchObject([
      { kind: 'unknown', priorBelief: { priorReason: 'fire' }, envPolicy: { action: 'neutral_probe' } }, 'prior_belief',
    ]);
  });

  it('保留 cognition@6.1 的参数适配状态，旧输出和无效枚举保留缺省', async () => {
    const asOf = atDay(10);
    const events = Array.from({ length: 8 }, (_, i) =>
      mkEv(`s${i}`, ['K'], { occurred_at: atDay(i), item_novelty: 'same' }));
    for (const [count, status] of [[1, 'prior_locked'], [8, 'intercept_adapted']] as const) {
      const evidence = mkSlice({ as_of_at: asOf, events: events.slice(0, count) });
      const output = await derive61(host, evidence);
      const input: RetentionInput = {
        target: itemTarget('p', 'q', { kcId: 'K' }), window: { requestedAt: asOf, through: asOf },
        observedThrough: '100' as Tick, observations: [],
        canonicalEvidence: evidence as unknown as NonNullable<RetentionInput['canonicalEvidence']>,
      };
      expect([obs(output, 'K').parameter_fit, freezeCognition(input, output).estimate])
        .toMatchObject([{ fit_status: status, effective_evidence: count }, { kind: 'probabilistic', fitStatus: status }]);
      const legacyBelief = { kc_id: 'K', state: 'observed' } as const;
      for (const belief of [legacyBelief, { ...legacyBelief, parameter_fit: { fit_status: 'prior_locked ' } }]) {
        const estimate = freezeCognition(input, { ...output, beliefs_v2: [belief] } as CognitionOutput).estimate;
        expect([estimate.kind, 'fitStatus' in estimate]).toEqual(['probabilistic', false]);
      }
    }
  });

  it('R2: blocks too-fast/lucky-guess FIRe & ln(RT) bonus, and detects encompasses cycles without false positives', async () => {
    const validCg = directedGraph(['H', 'P'], 'memory_discrimination',
      [edge('P', 'H', 'prereq_of', 'ep'), edge('H', 'P', 'encompasses', 'ee')]);
    const cycCg = directedGraph(['A', 'B'], 'procedural_fluency',
      [edge('A', 'B', 'encompasses', 'c1'), edge('B', 'A', 'encompasses', 'c2')]);
    const attempt = (effective_duration_ms: number, confidence?: number) => deriveAt(5, [
      mkEv('p1', ['P']),
      mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms, ...(confidence !== undefined && { confidence }) }),
    ], { concept_graph: validCg });
    const [fluent, tooFast, lucky, cyc] = await Promise.all([
      attempt(900), attempt(200), attempt(900, 0.2),
      deriveAt(2, [mkEv('a1', ['A'], { occurred_at: atDay(1) })], { concept_graph: cycCg }),
    ]);
    expect([
      Boolean(fluent.anomalies?.some(a => a.type === 'concept-graph-cycle')),
      Boolean(cyc.anomalies?.some(a => a.type === 'concept-graph-cycle')),
    ]).toEqual([false, true]);
    for (const kc of ['P', 'H']) for (const blocked of [tooFast, lucky])
      expect(obs(blocked, kc).control_state!.s_long).toBeLessThan(obs(fluent, kc).control_state!.s_long);
  });
});
