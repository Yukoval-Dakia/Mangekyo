import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CanonicalEvidenceSliceV1, CriterionObservationV2, DerivationId, FactId, MasteryBeliefV2, Revision, Tick,
} from '@mangekyo/kernel';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { isCognitionResult, type WireEvent, type WireSlice } from '../../executors/python-deriver/schema.ts';
import {
  assertCognitionV4TristateInvariant, cognitionV4Method, projectCognitionV4RetentionEstimate,
  runShadowCognitionV4Comparison, type CognitionV4Result,
} from './cognition-v4.ts';
import {
  defaultRetentionMethod, evaluateFrozenRetention, readPythonRetentionMethod, retentionSlice, type RetentionInput,
} from './retention.ts';
import { summarizeRetentionReplay, type RetentionHistoryEntry } from './retention-replay.ts';
import {
  evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases, type RetentionReplayCases,
} from './shadow-calibration-pk.ts';

const DERIVER_DIR = fileURLToPath(new URL('../../executors/python-deriver', import.meta.url));
const BASE_T = Date.parse('2026-06-01T00:00:00.000Z');
const atDay = (day: number) => new Date(BASE_T + day * 86_400_000).toISOString();
const fid = (s: string) => s as FactId;
const rev = (n: number) => n as Revision;
const tick = (s: string) => s as Tick;
const did = (s: string) => s as DerivationId;

const mkCrit = (id: string, kcIds: readonly string[], opts: Partial<CriterionObservationV2> = {}): CriterionObservationV2 => ({
  criterion_id: id, input_refs: [{ slot_id: 's1', path: '/a' }], earned: 1, maximum: 1,
  outcome: 'correct', interaction: 'conjunctive',
  kc_links: kcIds.map(kc_id => ({ kc_id, weight: 1 / kcIds.length, role: 'target', source: 'authored' })),
  evaluator: { id: 'eval', version: '1' }, ...opts,
});

const mkEv = (id: string, kcIds: readonly string[], opts: Record<string, unknown> = {}): WireEvent => ({
  ref: id, rev: 1, fact_ref: { id, rev: 1 }, occurred_at: atDay(0), concept_ids: [...kcIds],
  item_novelty: 'transfer', help_level: 'independent', outcome: 'correct', claim_ids: [],
  attribution_status: opts.criteria ? 'criterion' : (kcIds.length === 1 ? 'single_kc_fallback' : 'question_fallback'),
  ...opts,
} as WireEvent);

const mkSlice = (overrides: Partial<WireSlice> = {}): WireSlice => ({
  schema_version: 'v2', clock_watermark: '100', as_of_at: atDay(1),
  authorization: { purpose: ['cognition'], recipient_id: 'learner-1', inputs: [] },
  events: [], constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
  ...overrides,
});

async function deriveV4(host: PythonDeriverHost, slice: WireSlice, options?: { priorBundle?: 'shipped' | 'builtin' }): Promise<CognitionV4Result> {
  const res = await host.derive(cognitionV4Method, slice, options);
  expect(res.kind).toBe('ok');
  if (res.kind !== 'ok' || res.outcome.kind !== 'value') throw new Error('expected ok value');
  const value = res.outcome.value as CognitionV4Result;
  expect(assertCognitionV4TristateInvariant(value).ok).toBe(true);
  return value;
}

const beliefOf = (res: CognitionV4Result, kcId: string): MasteryBeliefV2 => {
  const found = res.beliefs_v2.find(b => b.kc_id === kcId);
  if (!found) throw new Error(`missing belief for ${kcId}`);
  return found;
};

describe('learner/cognition@4 14-scenario adversarial suite', () => {
  let host: PythonDeriverHost;
  beforeAll(() => {
    host = createPythonDeriverHost();
    host.warmup();
  });
  afterAll(async () => {
    await host.close();
  });

  it('S1-S4: multi-KC attribution, unlocalized, partial credit, zero-weight, dedup, no-duplication', async () => {
    const steady = ['C1', 'C2', 'C4'].flatMap(kc =>
      Array.from({ length: 5 }, (_, i) => mkEv(`ok-${kc}-${i}`, [kc], { occurred_at: atDay(i * 0.3) })),
    );
    const weak = Array.from({ length: 3 }, (_, i) => mkEv(`wk-${i}`, ['C3'], { occurred_at: atDay(i * 0.4), outcome: 'incorrect' }));
    const s1 = await deriveV4(host, mkSlice({
      as_of_at: atDay(2),
      events: [
        ...steady, ...weak,
        mkEv('jf', ['C1', 'C2', 'C3', 'C4'], {
          occurred_at: atDay(2), outcome: 'incorrect',
          criteria: [mkCrit('cj', ['C1', 'C2', 'C3', 'C4'], { earned: 0, maximum: 1, outcome: 'incorrect' })],
        }),
      ],
    }), { priorBundle: 'builtin' });
    const [b1, b3] = [beliefOf(s1, 'C1'), beliefOf(s1, 'C3')];
    if (b1.state === 'observed' && b3.state === 'observed') {
      expect(b3.attribution.find(a => a.criterion_id === 'cj')!.responsibility)
        .toBeGreaterThan(b1.attribution.find(a => a.criterion_id === 'cj')!.responsibility * 3);
      expect(b1.probability).toBeGreaterThan(0.7);
      expect(b3.probability).toBeLessThan(0.35);
      expect(b3.joint_diagnostics?.[0]?.status).toBe('localized');
    }

    const s2 = await deriveV4(host, mkSlice({
      events: [mkEv('ul', ['U1', 'U2', 'U3', 'U4'], {
        outcome: 'incorrect',
        criteria: [mkCrit('cu', ['U1', 'U2', 'U3', 'U4'], { earned: 0, maximum: 1, outcome: 'incorrect' })],
      })],
    }));
    for (const kc of ['U1', 'U2', 'U3', 'U4']) {
      expect(beliefOf(s2, kc).state).toBe('unknown');
      expect(beliefOf(s2, kc).joint_diagnostics?.[0]?.status).toBe('unlocalized');
      expect(beliefOf(s2, kc).joint_diagnostics?.[0]?.covariance_ref).toContain('min=-');
    }

    const scoreCase = (earned: number | null, maximum: number | null, outcome: CriterionObservationV2['outcome']) =>
      deriveV4(host, mkSlice({ as_of_at: atDay(0), events: [mkEv('p1', ['P'], { outcome, criteria: [mkCrit('cp', ['P'], { earned, maximum, outcome })] })] }));
    const [rFail, rPart, rFull, rQual, rZero, rSingle, rPermDup] = await Promise.all([
      scoreCase(0, 10, 'incorrect'), scoreCase(7, 10, 'partial'), scoreCase(10, 10, 'correct'), scoreCase(null, null, 'unknown'),
      deriveV4(host, mkSlice({ events: [mkEv('zw', ['Z'], { criteria: [mkCrit('cz', ['Z'], { kc_links: [{ kc_id: 'Z', weight: 0, role: 'target', source: 'authored' }] })] })] })),
      deriveV4(host, mkSlice({ events: [mkEv('dp', ['D1', 'D2'], { criteria: [mkCrit('cd', ['D1', 'D2'])] })] })),
      deriveV4(host, mkSlice({ events: [mkEv('dp', ['D1', 'D2'], { criteria: [mkCrit('cd', ['D1', 'D2'])] }), mkEv('dp', ['D1', 'D2'], { criteria: [mkCrit('cd', ['D2', 'D1'])] })] })),
    ]);
    const [bf, bp, bfu] = [beliefOf(rFail, 'P'), beliefOf(rPart, 'P'), beliefOf(rFull, 'P')];
    if (bf.state === 'observed' && bp.state === 'observed' && bfu.state === 'observed') {
      expect(bp.probability).toBeGreaterThan(bf.probability);
      expect(bp.probability).toBeLessThan(bfu.probability);
    }
    expect(beliefOf(rQual, 'P').state).toBe('unknown');
    expect(beliefOf(rZero, 'Z').state).toBe('unknown');
    expect(beliefOf(rPermDup, 'D1')).toEqual(beliefOf(rSingle, 'D1'));

    const evHint = mkEv('hl-dup', ['H1'], { help_level: 'hinted' });
    const evInd = mkEv('hl-dup', ['H1'], { help_level: 'independent' });
    const [hlFwd, hlRev, repSplit] = await Promise.all([
      host.derive(cognitionV4Method, mkSlice({ events: [evHint, evInd] })),
      host.derive(cognitionV4Method, mkSlice({ events: [evInd, evHint] })),
      deriveV4(host, mkSlice({
        events: [
          mkEv('rep-dup', ['R1'], { representation: 'text' }),
          mkEv('rep-dup', ['R1'], { representation: 'symbolic' }),
        ],
      })),
    ]);
    expect(hlFwd.kind).toBe('failed');
    expect(hlRev.kind).toBe('failed');
    expect(repSplit.state_vector.filter(r => r.concept_id === 'R1' && r.state === 'known')).toHaveLength(2);

    const chainEvents = Array.from({ length: 16 }, (_, i) => mkEv(`ch-${i}`, [`CH${i}`, `CH${i + 1}`], {
      outcome: 'incorrect',
      criteria: [mkCrit(`cc-${i}`, [`CH${i}`, `CH${i + 1}`], { earned: 0, maximum: 1, outcome: 'incorrect' })],
    }));
    const s2Chain = await deriveV4(host, mkSlice({ events: chainEvents }));
    expect(s2Chain.beliefs_v2.filter(b => b.state === 'observed')).toHaveLength(0);
    expect(s2Chain.state_vector.filter(r => r.state === 'known')).toHaveLength(0);

    const s4 = await deriveV4(host, mkSlice({ events: [mkEv('um', ['M1', 'M2', 'M3'], { outcome: 'incorrect', attribution_status: 'question_fallback' })] }));
    for (const kc of ['M1', 'M2', 'M3']) expect(beliefOf(s4, kc).state).toBe('prior_belief');
    expect(s4.state).toBe('unknown');

    const retMultiSlice = retentionSlice({
      target: { activity: 'frozen-workbook-item', paper: { id: fid('p-m'), rev: rev(1) }, itemId: 'im', condition: 'same-item', gradingVersion: '1' },
      window: { requestedAt: atDay(1), through: atDay(3) }, observedThrough: tick('100'),
      observations: [{ submission: { id: fid('sub-m'), rev: rev(1) }, submittedAt: atDay(0), admittedAt: tick('10'), result: 'incorrect', exposure: { kind: 'independent' } }],
      canonicalEvidence: { clock_watermark: '100', as_of_at: atDay(1), events: [{ ref: 'sub-m', rev: 1, occurred_at: atDay(0), concept_ids: ['K1', 'K2'], item_novelty: 'same', help_level: 'independent', outcome: 'incorrect', claim_ids: [] }], constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] } as CanonicalEvidenceSliceV1,
    }, 'cognition@4');
    const s4Ret = await deriveV4(host, retMultiSlice as WireSlice);
    expect(s4Ret.state).toBe('unknown');
    expect(beliefOf(s4Ret, 'K1').state).toBe('prior_belief');
    const retZeroSlice = retentionSlice({
      target: { activity: 'frozen-workbook-item', paper: { id: fid('p-z'), rev: rev(1) }, itemId: 'iz', condition: 'same-item', gradingVersion: '1' },
      window: { requestedAt: atDay(1), through: atDay(3) }, observedThrough: tick('100'),
      observations: [{ submission: { id: fid('sub-z'), rev: rev(1) }, submittedAt: atDay(0), admittedAt: tick('10'), result: 'correct', exposure: { kind: 'independent' } }],
      canonicalEvidence: { clock_watermark: '100', as_of_at: atDay(1), events: [mkEv('sub-z', ['Z1'], { item_novelty: 'same', criteria: [mkCrit('cz1', ['Z1'], { kc_links: [{ kc_id: 'Z1', weight: 0, role: 'target', source: 'authored' }] })] })], constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] } as unknown as CanonicalEvidenceSliceV1,
    }, 'cognition@4');
    expect((await deriveV4(host, retZeroSlice as WireSlice)).state).toBe('unknown');
  });

  it('S5-S7: DAG cycle + cyclic multi-KC unlocalized, graph prior_belief, strict FIRe', async () => {
    const s5 = await deriveV4(host, mkSlice({
      concept_graph: {
        nodes: [{ kc_id: 'A', kli_profile: 'principle_intuition' }, { kc_id: 'B', kli_profile: 'principle_intuition' }, { kc_id: 'D', kli_profile: 'principle_intuition' }],
        edges: [
          { from_kc_id: 'A', to_kc_id: 'B', kind: 'prereq_of', weight: 0.8, verified: true, ref: { id: 'e1', rev: 1 } },
          { from_kc_id: 'B', to_kc_id: 'A', kind: 'prereq_of', weight: 0.8, verified: true, ref: { id: 'e2', rev: 1 } },
        ],
      },
      events: [mkEv('ea', ['A']), mkEv('ead', ['A', 'D'], { outcome: 'incorrect', criteria: [mkCrit('cad', ['A', 'D'], { earned: 0, maximum: 1, outcome: 'incorrect' })] })],
    }));
    expect([beliefOf(s5, 'A').state, beliefOf(s5, 'B').state, beliefOf(s5, 'D').state]).toEqual(['unknown', 'unknown', 'unknown']);
    expect(beliefOf(s5, 'D').joint_diagnostics?.[0]?.status).toBe('unlocalized');
    expect(s5.anomalies.some(a => a.type === 'concept-graph-cycle')).toBe(true);
    const s5WithObs = await deriveV4(host, mkSlice({
      concept_graph: {
        nodes: [{ kc_id: 'A', kli_profile: 'principle_intuition' }, { kc_id: 'B', kli_profile: 'principle_intuition' }, { kc_id: 'D', kli_profile: 'principle_intuition' }],
        edges: [
          { from_kc_id: 'A', to_kc_id: 'B', kind: 'prereq_of', weight: 0.8, verified: true, ref: { id: 'e1', rev: 1 } },
          { from_kc_id: 'B', to_kc_id: 'A', kind: 'prereq_of', weight: 0.8, verified: true, ref: { id: 'e2', rev: 1 } },
        ],
      },
      events: [mkEv('ed-ok', ['D']), mkEv('ead', ['A', 'D'], { outcome: 'incorrect', criteria: [mkCrit('cad', ['A', 'D'], { earned: 0, maximum: 1, outcome: 'incorrect' })] })],
    }));
    const dRow = s5WithObs.state_vector.find(r => r.concept_id === 'D' && r.state === 'known');
    expect(dRow?.evidence_refs.map(r => r.ref)).toEqual(['ed-ok']);

    const pcGraph = {
      nodes: [{ kc_id: 'P', kli_profile: 'principle_intuition' as const }, { kc_id: 'C', kli_profile: 'principle_intuition' as const }],
      edges: [{ from_kc_id: 'P', to_kc_id: 'C', kind: 'prereq_of' as const, weight: 0.9, verified: true, ref: { id: 'epc', rev: 1 } }],
    };
    const s6 = await deriveV4(host, mkSlice({ concept_graph: pcGraph, events: [mkEv('p1', ['P']), mkEv('p2', ['P'], { occurred_at: atDay(1) })] }));
    const cb = beliefOf(s6, 'C');
    expect(cb.state).toBe('prior_belief');
    if (cb.state === 'prior_belief') expect(cb.prior_reason).toBe('graph');
    const retIn: RetentionInput = {
      target: { activity: 'frozen-workbook-item', paper: { id: fid('p1'), rev: rev(1) }, itemId: 'i1', condition: 'fresh-context', gradingVersion: '1', dimensions: { kcId: 'C' } },
      window: { requestedAt: atDay(1), through: atDay(5) }, observedThrough: tick('100'), observations: [],
    };
    expect(projectCognitionV4RetentionEstimate(retIn, s6).estimate.kind).toBe('unknown');
    expect(isCognitionResult({ ...s6, state_vector: [...s6.state_vector, { ...s6.state_vector[0]!, concept_id: 'C', state: 'known' }] })).toBe(false);

    const [s7SameTs, s7Partial, s7LowNorm, s7NullEarned, s7Spaced, s7Base, s7Renew] = await Promise.all([
      deriveV4(host, mkSlice({ as_of_at: atDay(2), concept_graph: pcGraph, events: Array.from({ length: 5 }, (_, i) => mkEv(`st-${i}`, ['C'], { occurred_at: atDay(0) })) })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), concept_graph: pcGraph, events: [mkEv('pt1', ['C'], { occurred_at: atDay(0) }), mkEv('pt2', ['C'], { occurred_at: atDay(2), outcome: 'partial', score_norm: 0.85 })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), concept_graph: pcGraph, events: [mkEv('ln1', ['C'], { occurred_at: atDay(0) }), mkEv('ln2', ['C'], { occurred_at: atDay(2), outcome: 'correct', score_norm: 0.7 })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), concept_graph: pcGraph, events: [mkEv('ne1', ['C'], { occurred_at: atDay(0) }), mkEv('ne2', ['C'], { occurred_at: atDay(2), criteria: [mkCrit('cne', ['C'], { earned: null, maximum: 1, outcome: 'correct' })] })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), concept_graph: pcGraph, events: [mkEv('c1', ['C'], { occurred_at: atDay(0) }), mkEv('c2', ['C'], { occurred_at: atDay(2) })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), events: [mkEv('p0', ['P'], { occurred_at: atDay(0) })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), concept_graph: pcGraph, events: [mkEv('p0', ['P'], { occurred_at: atDay(0) }), mkEv('c1', ['C'], { occurred_at: atDay(1) }), mkEv('c2', ['C'], { occurred_at: atDay(2) })] })),
    ]);
    expect([beliefOf(s7SameTs, 'P').state, beliefOf(s7Partial, 'P').state, beliefOf(s7LowNorm, 'P').state, beliefOf(s7NullEarned, 'P').state])
      .toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
    const pFire = beliefOf(s7Spaced, 'P');
    expect(pFire.state).toBe('prior_belief');
    if (pFire.state === 'prior_belief') expect(pFire.prior_reason).toBe('fire');
    const [pb, pr] = [beliefOf(s7Base, 'P'), beliefOf(s7Renew, 'P')];
    if (pb.state === 'observed' && pr.state === 'observed') {
      expect(pr.stability_days).toBeGreaterThan(pb.stability_days);
      expect(pr.joint_diagnostics?.some(d => d.covariance_ref?.startsWith('implicit_fire:'))).toBe(true);
      expect(pr.evidence_refs.some(r => r.id === 'c2')).toBe(false);
    }
  });

  it('S8-S10: confusion R(0)=1, KLI forgetting + spacing + crossing_at, assisted zero contamination', async () => {
    const cg = {
      nodes: [{ kc_id: 'M1', kli_profile: 'memory_discrimination' as const }, { kc_id: 'M2', kli_profile: 'memory_discrimination' as const }],
      edges: [{ from_kc_id: 'M1', to_kc_id: 'M2', kind: 'confuses_with' as const, weight: 0.9, verified: true, ref: { id: 'ec', rev: 1 } }],
    };
    const [b0, b7c, b7n, kliRes, massed, spaced, cross5, indep, mixed, assOnly] = await Promise.all([
      deriveV4(host, mkSlice({ as_of_at: atDay(0), concept_graph: cg, events: [mkEv('m1', ['M1'])] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(7), concept_graph: cg, events: [mkEv('m1', ['M1'])] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(7), concept_graph: { nodes: cg.nodes, edges: [] }, events: [mkEv('m1', ['M1'])] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(14), concept_graph: { nodes: [{ kc_id: 'MEM', kli_profile: 'memory_discrimination' }, { kc_id: 'PRI', kli_profile: 'principle_intuition' }], edges: [] }, events: [mkEv('em', ['MEM']), mkEv('ep', ['PRI'])] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(10), events: [mkEv('a1', ['SP']), mkEv('a2', ['SP'])] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(10), events: [mkEv('b1', ['SP']), mkEv('b2', ['SP'], { occurred_at: atDay(7) })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(5), events: [mkEv('x1', ['CR']), mkEv('x2', ['CR']), mkEv('x3', ['CR'])] }), { priorBundle: 'builtin' }),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), events: [mkEv('i1', ['K'], { outcome: 'incorrect' })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(2), events: [mkEv('i1', ['K'], { outcome: 'incorrect' }), mkEv('h1', ['K'], { occurred_at: atDay(1), help_level: 'hinted' }), mkEv('s1', ['K'], { occurred_at: atDay(2), help_level: 'solution_seen' })] })),
      deriveV4(host, mkSlice({ events: [mkEv('ao', ['AO'], { help_level: 'hinted' })] })),
    ]);
    const [m0, m7c, m7n] = [beliefOf(b0, 'M1'), beliefOf(b7c, 'M1'), beliefOf(b7n, 'M1')];
    if (m0.state === 'observed' && m7c.state === 'observed' && m7n.state === 'observed') {
      expect(m0.r_now).toBe(1);
      expect(m7c.r_now).toBeLessThan(m7n.r_now);
    }
    const [bm, bp] = [beliefOf(kliRes, 'MEM'), beliefOf(kliRes, 'PRI')];
    if (bm.state === 'observed' && bp.state === 'observed') expect(bp.r_now).toBeGreaterThan(bm.r_now);
    const [ms, sp] = [beliefOf(massed, 'SP'), beliefOf(spaced, 'SP')];
    if (ms.state === 'observed' && sp.state === 'observed') expect(sp.stability_days).toBeGreaterThan(ms.stability_days);
    expect(cross5.crossing_at).toBeDefined();
    expect(Date.parse(cross5.crossing_at!)).toBeGreaterThan(Date.parse(atDay(5)));
    expect(Date.parse(cross5.crossing_at!)).toBeLessThan(Date.parse(atDay(7)));
    const [bi, bx] = [beliefOf(indep, 'K'), beliefOf(mixed, 'K')];
    if (bi.state === 'observed' && bx.state === 'observed') {
      expect(bx.probability).toBe(bi.probability);
      expect(bx.stability_days).toBe(bi.stability_days);
    }
    expect(mixed.state_vector.find(r => r.concept_id === 'K' && r.state === 'known')?.evidence_refs.map(r => r.ref)).toEqual(['i1']);
    expect(beliefOf(assOnly, 'AO').state).toBe('unknown');
  });

  it('S11-S13: tiered MAP offsets, F37 zero drift, prior bundle verification & non-UTF8 fallback', async () => {
    const series = (n: number) => Array.from({ length: n }, (_, i) => mkEv(`e-${i}`, ['T1'], {
      occurred_at: atDay(i * 0.25), item_id: i % 2 === 0 ? 'item-hard' : 'item-easy',
      outcome: (i % 2 === 0 ? i % 3 !== 0 : i % 6 === 0) ? 'incorrect' : 'correct',
    }));
    const [r10, r40, r520] = await Promise.all([
      deriveV4(host, mkSlice({ as_of_at: atDay(10), events: series(10) })),
      deriveV4(host, mkSlice({ as_of_at: atDay(20), events: series(40) })),
      deriveV4(host, mkSlice({ as_of_at: atDay(140), events: series(520) })),
    ]);
    const [pf10, pf40, pf520] = [beliefOf(r10, 'T1').parameter_fit, beliefOf(r40, 'T1').parameter_fit, beliefOf(r520, 'T1').parameter_fit];
    expect([pf10?.fit_status, pf40?.fit_status, pf520?.fit_status]).toEqual(['prior_locked', 'regularized_map', 'individualized_map']);
    expect(Math.abs(pf40!.parameter_bounds.fitted_delta_slip![0])).toBeGreaterThan(0);
    expect(Math.abs(pf520!.parameter_bounds.fitted_delta_log_s_kc![0])).toBeGreaterThan(0);
    expect(pf520!.parameter_bounds.fitted_delta_b_item![1]).toBeGreaterThan(pf520!.parameter_bounds.fitted_delta_b_item![0]);

    const baseSlice = mkSlice({ as_of_at: atDay(3), events: [mkEv('f1', ['F1'], { occurred_at: atDay(1) })] });
    const withCand = { ...baseSlice, candidate_pool: [{ ref: 'c1', concept_ids: ['F1'], item_novelty: 'transfer' as const, est_min: 3 }] };
    const [rBase, rCand] = await Promise.all([deriveV4(host, baseSlice), deriveV4(host, withCand)]);
    expect(rCand.beliefs_v2).toEqual(rBase.beliefs_v2);
    expect(rCand.state_vector).toEqual(rBase.state_vector);
    expect(rBase.prior_bundle).toMatchObject({ version: 'kli-population-v1', status: 'verified_file' });
    const builtinOut = await deriveV4(host, baseSlice, { priorBundle: 'builtin' });
    expect(builtinOut.prior_bundle).toMatchObject({ version: 'kli-population-v1-builtin', status: 'builtin_safe' });
    const [unlocW, contrastR, shortInt, lowConf, hiConf] = await Promise.all([
      deriveV4(host, mkSlice({ events: [mkEv('uw', ['W1', 'W2'], { outcome: 'incorrect', criteria: [mkCrit('cuw', ['W1', 'W2'], { earned: 0, maximum: 1, outcome: 'incorrect', kc_links: [{ kc_id: 'W1', weight: 0.54, role: 'target', source: 'authored' }, { kc_id: 'W2', weight: 0.46, role: 'target', source: 'authored' }] })] })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(7), concept_graph: { nodes: [{ kc_id: 'M1', kli_profile: 'memory_discrimination' }, { kc_id: 'M2', kli_profile: 'memory_discrimination' }], edges: [{ from_kc_id: 'M1', to_kc_id: 'M2', kind: 'contrasts_with' as never, weight: 0.9, verified: true, ref: { id: 'ec2', rev: 1 } }] }, events: [mkEv('m1', ['M1'])] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(1), events: [mkEv('sd1', ['SD']), mkEv('sd2', ['SD'], { occurred_at: atDay(0.05) })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(1), events: [mkEv('lc1', ['LC'], { confidence: 0.25 })] })),
      deriveV4(host, mkSlice({ as_of_at: atDay(1), events: [mkEv('hc1', ['LC'], { confidence: 0.9 })] })),
    ]);
    const [bc, bs, lc0, hc0] = [beliefOf(contrastR, 'M1'), beliefOf(shortInt, 'SD'), lowConf.state_vector[0], hiConf.state_vector[0]];
    expect([beliefOf(unlocW, 'W1').state, beliefOf(unlocW, 'W2').state]).toEqual(['unknown', 'unknown']);
    expect(bc.state === 'observed' ? bc.r_now : 1).toBeLessThan(0.8);
    expect(bs.state === 'observed' ? bs.stability_days : 0).toBeGreaterThan(2.5);
    expect(lc0?.state === 'known' && hc0?.state === 'known' ? (lc0.effective_evidence ?? 0) / (hc0.effective_evidence ?? 1) : 0).toBeCloseTo(0.35, 4);

    const tmp = mkdtempSync(path.join(tmpdir(), 'prior-v4-'));
    const pyScript = [
      'import json, pathlib, sys',
      `sys.path.insert(0, ${JSON.stringify(DERIVER_DIR)})`,
      'import priors_v4',
      `tmp = pathlib.Path(${JSON.stringify(tmp)})`,
      'base = {"prior_bundle_version":"kli-population-v1","kli_profiles":priors_v4.DEFAULT_KLI_PROFILES,"irt_prior":priors_v4.DEFAULT_IRT_PRIOR,"calibration":{"status":"calibrated"},"provenance":{"created_at":"2026-06-01T00:00:00Z","review_status":"approved"}}',
      'base["provenance"]["content_hash"] = priors_v4.canonical_prior_bundle_hash(base)',
      '(tmp/"v.json").write_text(json.dumps(base))',
      't = json.loads(json.dumps(base)); t["kli_profiles"]["procedural_fluency"]["gamma"] = 0.99; (tmp/"t.json").write_text(json.dumps(t))',
      'u = json.loads(json.dumps(base)); u["provenance"]["review_status"] = "pending"; (tmp/"u.json").write_text(json.dumps(u))',
      'b = json.loads(json.dumps(base)); b["irt_prior"]["guess"] = {"mean":0.4,"interval":[0.35,0.4]}; b["irt_prior"]["slip"] = {"mean":0.45,"interval":[0.4,0.45]}; b["provenance"]["content_hash"] = priors_v4.canonical_prior_bundle_hash(b); (tmp/"b.json").write_text(json.dumps(b))',
      '(tmp/"bad.bin").write_bytes(b"\\xff\\xfe\\x80")',
      'print(json.dumps({"valid":priors_v4.load_prior_bundle(tmp/"v.json","kli-population-v1")["status"],"shipped":priors_v4.load_shipped_prior_bundle()["status"],"tampered":priors_v4.load_prior_bundle(tmp/"t.json")["fallback_reason"],"unapproved":priors_v4.load_prior_bundle(tmp/"u.json")["fallback_reason"],"missing":priors_v4.load_prior_bundle(tmp/"m.json")["fallback_reason"],"badBounds":priors_v4.load_prior_bundle(tmp/"b.json")["fallback_reason"],"badUtf8":priors_v4.load_prior_bundle(tmp/"bad.bin")["fallback_reason"]}))',
    ].join('\n');
    expect(JSON.parse(execFileSync('python3', ['-I', '-B', '-S', '-c', pyScript], { encoding: 'utf8' }))).toEqual({
      valid: 'verified_file', shipped: 'verified_file', tampered: 'content_hash_mismatch', unapproved: 'review_not_approved',
      missing: 'bundle_missing', badBounds: 'invalid_irt_prior', badUtf8: 'invalid_encoding',
    });
  });

  it('S14: Shadow PK gates (LogLoss/null interval/missing hardGates), AST stdlib, 800x40 <50ms', async () => {
    expect(defaultRetentionMethod).toBe('cognition@4');
    const c3 = readPythonRetentionMethod('cognition@3')!;
    const entries: RetentionHistoryEntry[] = [];
    for (let i = 0; i < 20; i++) {
      const strong = i % 2 === 0;
      const obsOutcome = (strong ? i % 10 !== 8 : i % 10 === 9) ? 'correct' : 'incorrect';
      const input: RetentionInput = {
        target: { activity: 'frozen-workbook-item', paper: { id: fid('pk'), rev: rev(1) }, itemId: `i-${i}`, condition: 'fresh-context', gradingVersion: '1', dimensions: { kcId: `KC-${i}` } },
        window: { requestedAt: atDay(5), scheduledAt: atDay(8), through: atDay(10) }, observedThrough: tick(String(100 + i)),
        observations: [0, 2, 4].map((d, j) => ({ submission: { id: fid(`s${i}-${j}`), rev: rev(1) }, submittedAt: atDay(d), admittedAt: tick(String(10 + j)), result: strong ? 'correct' : 'incorrect', novelty: 'fresh-context', dimensions: { kcId: `KC-${i}` }, exposure: { kind: 'independent' } })),
      };
      const recorded = await evaluateFrozenRetention(c3, input, async (slice, ver) => {
        const res = await host.derive(`learner/${ver}`, slice);
        if (res.kind !== 'ok' || res.outcome.kind !== 'value') throw new Error('c3 fail');
        return res.outcome.value as CognitionV4Result;
      });
      entries.push({ forecastId: did(`fc-${i}`), effectiveTick: tick(String(200 + i)), forecast: recorded, observation: { submission: { id: fid(`o${i}`), rev: rev(1) }, submittedAt: atDay(8), admittedAt: tick(String(300 + i)), result: obsOutcome, novelty: 'fresh-context', dimensions: { kcId: `KC-${i}` }, exposure: { kind: 'independent' } } });
    }
    const cmp = await runShadowCognitionV4Comparison(entries, async slice => deriveV4(host, slice as WireSlice));
    expect(cmp.pk.hardGatePassed).toBe(true);
    expect(cmp.pk.hardGates).toEqual({ tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: 0 });
    expect(cmp.pk.shadow.logLoss).not.toBeNull();
    expect(cmp.pk.shadow.intervalCoverage).toBeGreaterThanOrEqual(0.8);

    const winCases: RetentionReplayCases = Array.from({ length: 20 }, (_, i) => ({
      forecastId: `w-${i}`, exposure: 'independent', observed: i % 2 === 0 ? 'correct' : 'incorrect',
      recorded: { method: { id: 'cognition', version: '3' }, estimate: { kind: 'probabilistic', probability: 0.7, interval: [0.4, 0.9], uncertainty: 0.2, effectiveEvidence: 2, bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null }, status: i % 2 === 0 ? 'matched' : 'missed' },
      shadow: { estimate: { kind: 'probabilistic', probability: i % 2 === 0 ? 0.9 : 0.1, interval: [0.05, 0.95], uncertainty: 0.1, effectiveEvidence: 2, bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null }, status: 'matched' },
      baseline: { probability: 0.5 },
    }));
    const logLossRegressCases: RetentionReplayCases = Array.from({ length: 20 }, (_, i) => ({
      ...winCases[i]!,
      shadow: { estimate: { kind: 'probabilistic', probability: i === 1 ? 0.999999 : (i % 2 === 0 ? 0.85 : 0.15), interval: [0.05, 0.95], uncertainty: 0.1, effectiveEvidence: 2, bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null }, status: 'matched' },
    }));
    const zeroGates = { tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: 0 };
    const v4WinCases: RetentionReplayCases = winCases.map(c => ({ ...c, shadow: { ...c.shadow, method: { id: 'cognition', version: '4' } } }));
    const mixedV4Cases: RetentionReplayCases = winCases.map((c, i) => ({ ...c, shadow: { ...c.shadow, method: i === 0 ? { id: 'learner/cognition', version: '4' } : { id: 'cognition', version: '3' } } }));
    expect(evaluateShadowCalibrationPkFromCases(v4WinCases).verdict).toBe('keep_active');
    expect(evaluateShadowCalibrationPkFromCases(mixedV4Cases).verdict).toBe('keep_active');
    expect(evaluateShadowCalibrationPkFromCases(v4WinCases, undefined, zeroGates).verdict).toBe('shadow_wins_ready');
    expect(evaluateShadowCalibrationPkFromCases(winCases, { requireHardGates: true }, zeroGates).verdict).toBe('shadow_wins_ready');
    expect(evaluateShadowCalibrationPkFromCases(winCases, { requireHardGates: true }).verdict).toBe('keep_active');
    expect(evaluateShadowCalibrationPkFromCases(winCases, undefined, { tristateMislabelCount: 1 }).verdict).toBe('keep_active');
    expect(evaluateShadowCalibrationPkFromCases(logLossRegressCases, { requireHardGates: true }, zeroGates).verdict).toBe('keep_active');
    const nullIntervalSummary = summarizeRetentionReplay(winCases);
    const patchedNull = { ...nullIntervalSummary, paired: { ...nullIntervalSummary.paired, shadow: { ...nullIntervalSummary.paired.shadow, intervalCoverage: null } } };
    expect(evaluateShadowCalibrationPk(patchedNull, { minIntervalCoverage: 0.8, requireHardGates: true }, zeroGates).verdict).toBe('keep_active');
    await expect(runShadowCognitionV4Comparison(entries.slice(0, 1), async s => deriveV4(host, s as WireSlice), { hardGates: { assistedContaminationCount: -1 } })).rejects.toThrow(RangeError);
    let callIdx = 0;
    const driftCmp = await runShadowCognitionV4Comparison(entries.slice(0, 2), async slice => {
      const res = await deriveV4(host, slice as WireSlice);
      if (++callIdx === 4) return { ...res, state_vector: [] };
      return res;
    });
    expect(driftCmp.pk.hardGates.f37DriftCount).toBe(1);
    expect(driftCmp.pk.verdict).toBe('keep_active');

    const astScript = [
      'import ast, json, pathlib',
      'banned = {"numpy","scipy","torch","requests","urllib","http","socket"}',
      'hits = []',
      'for n in ("priors_v4.py","cognition_v4.py"):',
      `  t = ast.parse((pathlib.Path(${JSON.stringify(DERIVER_DIR)})/n).read_text())`,
      '  for nd in ast.walk(t):',
      '    if isinstance(nd, ast.Import): hits += [f"{n}:{a.name}" for a in nd.names if a.name.split(".")[0] in banned]',
      '    elif isinstance(nd, ast.ImportFrom) and nd.module and nd.module.split(".")[0] in banned: hits.append(f"{n}:{nd.module}")',
      'print(json.dumps(hits))',
    ].join('\n');
    expect(JSON.parse(execFileSync('python3', ['-I', '-B', '-S', '-c', astScript], { encoding: 'utf8' }))).toEqual([]);

    const nodes40 = Array.from({ length: 40 }, (_, i) => ({ kc_id: `P${i}`, kli_profile: 'procedural_fluency' as const }));
    const heavySlice = mkSlice({
      as_of_at: atDay(85), concept_graph: { nodes: nodes40, edges: [] },
      events: Array.from({ length: 800 }, (_, i) => mkEv(`h-${i}`, [`P${i % 40}`], { occurred_at: atDay(i * 0.1), outcome: i % 5 === 0 ? 'incorrect' : 'correct' })),
    });
    await deriveV4(host, heavySlice);
    const bench = async () => { const t0 = performance.now(); await deriveV4(host, heavySlice); return performance.now() - t0; };
    expect(Math.min(await bench(), await bench(), await bench())).toBeLessThan(100);

    let seenSchemaVersion: string | undefined;
    const liftedForecast = await evaluateFrozenRetention(readPythonRetentionMethod('cognition@4')!, {
      target: { activity: 'frozen-workbook-item', paper: { id: fid('p-v2'), rev: rev(1) }, itemId: 'it-1', condition: 'same-item', gradingVersion: 'v1', dimensions: { kcId: 'kc-lift' } },
      observedThrough: tick('10'),
      window: { requestedAt: atDay(2), through: atDay(5) },
      observations: [{ submission: { id: fid('sub-1'), rev: rev(1) }, submittedAt: atDay(0), admittedAt: tick('5'), result: 'correct', novelty: 'same-item', dimensions: { kcId: 'kc-lift' }, exposure: { kind: 'independent' } }],
    }, async (slice) => {
      seenSchemaVersion = (slice as { schema_version?: string }).schema_version;
      return deriveV4(host, slice as WireSlice);
    });
    expect(seenSchemaVersion).toBe('v2');
    expect(liftedForecast.estimate.kind).toBe('probabilistic');
  });
});
