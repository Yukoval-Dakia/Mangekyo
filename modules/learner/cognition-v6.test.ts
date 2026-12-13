import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Tick } from '@mangekyo/kernel';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { WireSlice } from '../../executors/python-deriver/schema.ts';
import { defaultRetentionMethod, freezeCognition, type CognitionOutput, type RetentionInput } from './views/retention.ts';
import { buildRetentionForecastPayload } from './views/retention-slice.ts';
import { assertCognitionTristateInvariant, type CognitionHardGateResult } from './views/shadow-calibration-pk.ts';
import { atDay, fid, mkEv, mkSlice, rev } from './test/evidence.ts';

type V6Out = CognitionOutput & CognitionHardGateResult;

async function derive61(host: PythonDeriverHost, slice: WireSlice, priorBundle: 'shipped' | 'builtin' = 'builtin'): Promise<V6Out> {
  const res = await host.derive('learner/cognition@6.1', slice, { priorBundle });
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

describe('learner/cognition@6.1 bidirectional FIRe, FSRS-6 w20/CMRR, ln(RT) & freezeCognition', () => {
  let host: PythonDeriverHost;
  beforeAll(() => { host = createPythonDeriverHost(); host.warmup(); });
  afterAll(async () => { await host.close(); });

  it('bidirectional FIRe: upward failure penetration, speed/misconception blocking, and reference_peek attenuation', async () => {
    expect(defaultRetentionMethod).toBe('cognition@6.1');
    const cg={nodes:[{kc_id:'H',kli_profile:'procedural_fluency'as const},{kc_id:'P',kli_profile:'procedural_fluency'as const}],edges:[{from_kc_id:'H',to_kc_id:'P',kind:'encompasses',weight:0.8,verified:true,ref:{id:'e1',rev:1}}],}as unknown as NonNullable<WireSlice['concept_graph']>;
    const [baseH, penH, fastDown, slowBlocked, hcBlocked, cleanPass, peekPass, assisted] = await Promise.all([
      derive61(host, mkSlice({ as_of_at: atDay(4), concept_graph: cg, events: [mkEv('h1', ['H'], { occurred_at: atDay(0) }), mkEv('h2', ['H'], { occurred_at: atDay(2) })] })),
      derive61(host, mkSlice({ as_of_at: atDay(4), concept_graph: cg, events: [mkEv('h1', ['H'], { occurred_at: atDay(0) }), mkEv('h2', ['H'], { occurred_at: atDay(2) }), mkEv('pm', ['P'], { occurred_at: atDay(3), outcome: 'incorrect', error_stage: 'modeling' })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), concept_graph: cg, events: [mkEv('p1', ['P'], { occurred_at: atDay(0) }), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: 15_000 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), concept_graph: cg, events: [mkEv('p1', ['P'], { occurred_at: atDay(0) }), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: 120_000 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), concept_graph: cg, events: [mkEv('p1', ['P'], { occurred_at: atDay(0), outcome: 'incorrect', confidence: 0.9 }), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: 15_000 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), events: [mkEv('a1', ['K'], { occurred_at: atDay(0) }), mkEv('a2', ['K'], { occurred_at: atDay(3) })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), events: [mkEv('a1', ['K'], { occurred_at: atDay(0) }), mkEv('a2', ['K'], { occurred_at: atDay(3), method: 'reference_peek' })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), events: [mkEv('a1', ['K'], { occurred_at: atDay(0) }), mkEv('a2', ['K'], { occurred_at: atDay(3), help_level: 'hinted' })] })),
    ]);
    // (1) Upward failure penetration raises higher KC var and attenuates s_long
    expect(obs(penH, 'H').control_state!.var).toBeGreaterThan(obs(baseH, 'H').control_state!.var);
    expect(obs(penH, 'H').control_state!.s_long).toBeLessThan(obs(baseH, 'H').control_state!.s_long);
    // (2) Speed-gated blocking & misconception blocking prevent downward FIRe credit
    expect(obs(fastDown, 'P').control_state!.s_long).toBeGreaterThan(obs(slowBlocked, 'P').control_state!.s_long);
    expect(obs(hcBlocked, 'P').control_state!.s_long).toBeLessThan(obs(fastDown, 'P').control_state!.s_long);
    // (3) reference_peek attenuates s_long increment gently without penalizing mu vs single pass; hinted has zero contamination
    expect(obs(peekPass, 'K').control_state!.s_long).toBeLessThan(obs(cleanPass, 'K').control_state!.s_long);
    expect(obs(peekPass, 'K').control_state!.mu).toBeGreaterThan(obs(assisted, 'K').control_state!.mu);
    const singleOnly = await derive61(host, mkSlice({ as_of_at: atDay(5), events: [mkEv('a1', ['K'], { occurred_at: atDay(0) })] }));
    expect(obs(assisted, 'K').probability).toBe(obs(singleOnly, 'K').probability);
  });

  it('FSRS-6 discipline w20 decay, same-day stability guard, exam CMRR <= 0.95, continuous ln(RT), lucky-guess & fatigue stop', async () => {
    const cg = { nodes: [{ kc_id: 'DECL', kli_profile: 'memory_discrimination' as const }, { kc_id: 'PROC', kli_profile: 'procedural_fluency' as const }, { kc_id: 'PRIN', kli_profile: 'principle_intuition' as const }], edges: [] };
    const [kliOut, sameDay, spaced, examNear, fastRt, slowRt, fatigue] = await Promise.all([
      derive61(host, mkSlice({ as_of_at: atDay(20), concept_graph: cg, events: [mkEv('d', ['DECL']), mkEv('p', ['PROC']), mkEv('r', ['PRIN'])] })),
      derive61(host, mkSlice({ as_of_at: atDay(2), events: [mkEv('s0', ['SD'], { occurred_at: atDay(0) }), mkEv('s1', ['SD'], { occurred_at: atDay(0.05) }), mkEv('s2', ['SD'], { occurred_at: atDay(0.1) }), mkEv('s3', ['SD'], { occurred_at: atDay(0.15) })] })),
      derive61(host, mkSlice({ as_of_at: atDay(10), events: [mkEv('sp0', ['SP'], { occurred_at: atDay(0) }), mkEv('sp1', ['SP'], { occurred_at: atDay(3) }), mkEv('sp2', ['SP'], { occurred_at: atDay(8) })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), constraints: { budget_min: null, locks: [], deadlines: [], exam_horizon_days: 1 }, events: [mkEv('ex1', ['EX'], { occurred_at: atDay(0) })] })),
      derive61(host, mkSlice({ as_of_at: atDay(6), concept_graph: cg, events: [mkEv('v1', ['DECL'], { occurred_at: atDay(0), effective_duration_ms: 900 }), mkEv('v2', ['DECL'], { occurred_at: atDay(3), effective_duration_ms: 900 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(6), concept_graph: cg, events: [mkEv('v1', ['DECL'], { occurred_at: atDay(0), effective_duration_ms: 9500 }), mkEv('v2', ['DECL'], { occurred_at: atDay(3), effective_duration_ms: 9500 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(1.01), events: [
        mkEv('f1', ['FT'], { occurred_at: atDay(1.001), outcome: 'incorrect', effective_duration_ms: 600 }),
        mkEv('f2', ['FT'], { occurred_at: atDay(1.003), outcome: 'incorrect', effective_duration_ms: 700 }),
        mkEv('f3', ['FT'], { occurred_at: atDay(1.005), outcome: 'incorrect', effective_duration_ms: 500 }),
        mkEv('lg', ['LG'], { occurred_at: atDay(0.5), outcome: 'correct', confidence: 0.2 }),
      ] })),
    ]);
    // Declarative decays faster than procedural which decays faster than principle
    expect(obs(kliOut, 'DECL').r_now!).toBeLessThan(obs(kliOut, 'PROC').r_now!);
    expect(obs(kliOut, 'PROC').r_now!).toBeLessThan(obs(kliOut, 'PRIN').r_now!);
    // Same-day cramming capped tightly below spaced stability
    expect(obs(sameDay, 'SD').control_state!.s_long).toBeLessThan(obs(spaced, 'SP').control_state!.s_long);
    expect(obs(sameDay, 'SD').control_state!.s_long).toBeLessThan(4.0);
    // Exam CMRR hard ceiling <= 0.95 and lifts r_mrr vs no-exam
    expect(obs(examNear, 'EX').control_state!.r_mrr).toBeLessThanOrEqual(0.95);
    expect(obs(examNear, 'EX').control_state!.r_mrr).toBeGreaterThan(obs(spaced, 'SP').control_state!.r_mrr);
    // Continuous ln(RT) fluency modulates memory_discrimination s_long
    expect(obs(fastRt, 'DECL').control_state!.s_long).toBeGreaterThan(obs(slowRt, 'DECL').control_state!.s_long);
    // Fatigue early-stop + lucky-guess anomaly
    expect(fatigue.stopping_signal).toMatchObject({ stop_recommended: true, reason: 'fatigue_early_stop', fatigue_kind: 'rush' });
    expect(fastRt.stopping_signal?.fatigue_kind).toBeNull();
    expect(fatigue.anomalies?.some(a => a.type === 'lucky-guess-check')).toBe(true);
  });

  it('freezeCognition preserves envPolicy/controlState/priorBelief/anomalies/stoppingSignal & V2 retention slice populates graph/itemModel', async () => {
    const cg = { nodes: [{ kc_id: 'H', kli_profile: 'procedural_fluency' as const }, { kc_id: 'P', kli_profile: 'procedural_fluency' as const }], edges: [{ from_kc_id: 'H', to_kc_id: 'P', kind: 'encompasses', weight: 0.8, verified: true, ref: { id: 'e', rev: 1 } }] } as unknown as NonNullable<Parameters<typeof buildRetentionForecastPayload>[0]['conceptGraph']>;
    const built=buildRetentionForecastPayload({snapshotTick:'10'as Tick,cutoff:'10'as Tick,method:'cognition@6.1',targetDimensions:['H'],target:{activity:'frozen-workbook-item',paper:{id:fid('p1'),rev:rev(1)},itemId:'q1',condition:'same-item',gradingVersion:'1'},window:{requestedAt:atDay(2),through:atDay(9)},conceptGraph:cg,rows:[{observation:{submission:{id:fid('s1'),rev:rev(1)},submittedAt:atDay(1),admittedAt:'5'as Tick,result:'correct',exposure:{kind:'independent'}},helpLevel:'independent',novelty:'same',concepts:['H'],recordedAt:'5'as Tick,itemModel:{discrimination:1.5,difficulty:0.2,guess:0.05,slip:0.05,source:'calibrated'}}],});
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error('expected ok');
    expect(built.value.canonicalEvidence).toMatchObject({ schema_version: 'v2', concept_graph: { nodes: expect.any(Array), edges: expect.any(Array) } });
    expect(built.value.canonicalEvidence.events[0]?.item_model?.discrimination).toBe(1.5);
    const out = await derive61(host, built.value.canonicalEvidence as unknown as WireSlice);
    const retIn: RetentionInput = { target: built.value.target, window: built.value.window, observedThrough: '10' as Tick, observations: built.value.observations, canonicalEvidence: built.value.canonicalEvidence };
    const frozenH = freezeCognition(retIn, out);
    expect(frozenH.estimate.kind).toBe('probabilistic');
    if (frozenH.estimate.kind === 'probabilistic') {
      expect(frozenH.estimate.controlState?.s_long).toBeGreaterThan(0);
      expect(frozenH.estimate.envPolicy?.knowledge_form).toBe('faded_micro_drill');
      expect(frozenH.estimate.stoppingSignal?.reason).toBeTruthy();
      expect(frozenH.estimate.stoppingSignal?.fatigue_kind).toBeNull();
    }
    // Unobserved prerequisite P has prior_belief from FIRe: MUST remain kind: 'unknown' while preserving priorBelief metadata!
    const frozenP = freezeCognition({ ...retIn, target: { ...retIn.target, dimensions: { kcId: 'P' } } }, out);
    expect(frozenP.estimate.kind).toBe('unknown');
    if (frozenP.estimate.kind === 'unknown') {
      expect(frozenP.estimate.priorBelief?.priorReason).toBe('fire');
      expect(frozenP.estimate.envPolicy?.action).toBe('neutral_probe');
    }
    const pBelief = out.beliefs_v2?.find(b => b.kc_id === 'P');
    expect(pBelief?.state).toBe('prior_belief');
  });

  it('保留 cognition@6.1 的参数适配状态，旧输出和无效枚举保留缺省', async () => {
    const asOf = atDay(10);
    const events = Array.from({ length: 8 }, (_, i) =>
      mkEv(`s${i}`, ['K'], { occurred_at: atDay(i), item_novelty: 'same' }));
    for (const [count, status] of [[1, 'prior_locked'], [8, 'intercept_adapted']] as const) {
      const evidence = mkSlice({ as_of_at: asOf, events: events.slice(0, count) });
      const output = await derive61(host, evidence);
      expect(obs(output, 'K').parameter_fit).toMatchObject({ fit_status: status, effective_evidence: count });
      const input: RetentionInput = {
        target: {
          activity: 'frozen-workbook-item', paper: { id: fid('p'), rev: rev(1) }, itemId: 'q',
          condition: 'same-item', gradingVersion: '1', dimensions: { kcId: 'K' },
        },
        window: { requestedAt: asOf, through: asOf }, observedThrough: '100' as Tick, observations: [],
        canonicalEvidence: evidence as unknown as NonNullable<RetentionInput['canonicalEvidence']>,
      };
      expect(freezeCognition(input, output).estimate).toMatchObject({ kind: 'probabilistic', fitStatus: status });

      const legacyBelief = { kc_id: 'K', state: 'observed' } as const;
      const invalidBelief = { ...legacyBelief, parameter_fit: { fit_status: 'prior_locked ' } };
      for (const belief of [legacyBelief, invalidBelief]) {
        const untrusted = { ...output, beliefs_v2: [belief] } as CognitionOutput;
        const estimate = freezeCognition(input, untrusted).estimate;
        expect(estimate.kind).toBe('probabilistic');
        expect(estimate).not.toHaveProperty('fitStatus');
      }
    }
  });

  it('R2: blocks too-fast/lucky-guess FIRe & ln(RT) bonus, and detects encompasses cycles without false positives', async () => {
    const validCg={nodes:[{kc_id:'H',kli_profile:'memory_discrimination'as const},{kc_id:'P',kli_profile:'memory_discrimination'as const}],edges:[{from_kc_id:'P',to_kc_id:'H',kind:'prereq_of',weight:0.8,verified:true,ref:{id:'ep',rev:1}},{from_kc_id:'H',to_kc_id:'P',kind:'encompasses',weight:0.8,verified:true,ref:{id:'ee',rev:1}},],}as unknown as NonNullable<WireSlice['concept_graph']>;
    const cycCg={nodes:[{kc_id:'A',kli_profile:'procedural_fluency'as const},{kc_id:'B',kli_profile:'procedural_fluency'as const}],edges:[{from_kc_id:'A',to_kc_id:'B',kind:'encompasses',weight:0.8,verified:true,ref:{id:'c1',rev:1}},{from_kc_id:'B',to_kc_id:'A',kind:'encompasses',weight:0.8,verified:true,ref:{id:'c2',rev:1}},],}as unknown as NonNullable<WireSlice['concept_graph']>;
    const [fluent, tooFast, lucky, cyc] = await Promise.all([
      derive61(host, mkSlice({ as_of_at: atDay(5), concept_graph: validCg, events: [mkEv('p1', ['P'], { occurred_at: atDay(0) }), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: 900 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), concept_graph: validCg, events: [mkEv('p1', ['P'], { occurred_at: atDay(0) }), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: 200 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(5), concept_graph: validCg, events: [mkEv('p1', ['P'], { occurred_at: atDay(0) }), mkEv('h1', ['H'], { occurred_at: atDay(3), effective_duration_ms: 900, confidence: 0.2 })] })),
      derive61(host, mkSlice({ as_of_at: atDay(2), concept_graph: cycCg, events: [mkEv('a1', ['A'], { occurred_at: atDay(1) })] })),
    ]);
    // Valid prereq_of + encompasses pair has NO false cycle; encompasses A->B->A emits concept-graph-cycle
    expect(fluent.anomalies?.some(a => a.type === 'concept-graph-cycle')).toBeFalsy();
    expect(cyc.anomalies?.some(a => a.type === 'concept-graph-cycle')).toBe(true);
    // Too-fast (200ms) and lucky-guess (conf=0.2) block downward FIRe to P AND get no ln(RT) fluency bonus on H
    expect(obs(tooFast, 'P').control_state!.s_long).toBeLessThan(obs(fluent, 'P').control_state!.s_long);
    expect(obs(lucky, 'P').control_state!.s_long).toBeLessThan(obs(fluent, 'P').control_state!.s_long);
    expect(obs(tooFast, 'H').control_state!.s_long).toBeLessThan(obs(fluent, 'H').control_state!.s_long);
    expect(obs(lucky, 'H').control_state!.s_long).toBeLessThan(obs(fluent, 'H').control_state!.s_long);
  });
});
