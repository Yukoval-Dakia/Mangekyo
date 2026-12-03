import { spawn } from 'node:child_process';
import { pythonLines } from './test/worker.ts';
import { afterAll, expect, it } from 'vitest';
import { createPythonDeriverHost } from './host.ts';
import { isCanonicalEvidenceSlice, isCognitionResult } from './schema.ts';
import sample from './samples/fixed-clock.json' with { type: 'json' };

const cognition = 'learner/cognition@1', legacy = 'learner/retention-forecast@1';
const success = (value: unknown) => ({ kind: 'ok', outcome: { kind: 'value', value } });
const host = createPythonDeriverHost();
afterAll(host.close);

it('replays fixed-clock slices through TS host and direct Python IPC, including info-gain@1/2', async () => {
  const nextDay = { ...sample, as_of_at: '2026-11-22T01:02:03.1Z' };
  const [initial, later, prior] = await Promise.all([host.derive(cognition, sample), host.derive(cognition, nextDay), host.derive(legacy, nextDay)]);
  expect(initial).toMatchObject(success({ state: 'known', method_version: 'cognition@1', r_now: 2 / 3, state_vector: [{ r_now: 2 / 3, stability_days: 3, evidence_refs: [{ ref: 'fixture-attempt', rev: 1 }] }] }));
  const decay = 2 ** (-1 / 7);
  for (const [res, version, r] of [[later, 'cognition@1', (2 / 3) * 2 ** (-1 / 3)], [prior, 'dimensioned-retention@1', (1 + decay) / (2 + decay)]] as const) {
    expect(res).toMatchObject(success({ method_version: version, r_now: expect.closeTo(r, 14) }));
  }
  expect(await host.derive(cognition, sample)).toEqual(initial);

  expect(await host.derive('plan/information-gain@1', { ...sample, events: [{ ...sample.events[0], confidence: 0.3 }], candidate_pool: [{ ref: 'variant', concept_ids: ['K'], item_novelty: 'transfer', est_min: 3 }] }))
    .toMatchObject({ kind: 'ok', outcome: { value: { ranked_candidates: [{ ref: 'variant', info_gain: expect.closeTo(0.044110417748400965, 14) }] } } });
  const v2 = await host.derive('plan/information-gain@2', {
    ...sample, events: [], candidate_pool: [
      { ref: 'q-a1', concept_ids: ['A'], item_novelty: 'isomorphic', est_min: 3 }, { ref: 'q-a2', concept_ids: ['A'], item_novelty: 'isomorphic', est_min: 3 },
      { ref: 'q-b1', concept_ids: ['B'], item_novelty: 'isomorphic', est_min: 3 }, { ref: 'q-blur', concept_ids: ['A', 'B', 'C', 'D'], item_novelty: 'isomorphic', est_min: 3 },
      { ref: 'q-crit', concept_ids: ['C', 'D'], item_novelty: 'isomorphic', est_min: 3, criteria: [{ kc_id: 'C', weight: 0.6, role: 'target', source: 'authored' }, { kc_id: 'D', weight: 0.4, role: 'target', source: 'authored' }] },
    ],
  });
  expect(v2).toMatchObject({ kind: 'ok', outcome: { value: { method_version: 'plan/information-gain@2' } } });
  if (v2.kind === 'ok' && v2.outcome.kind === 'value') {
    const rows = (v2.outcome.value as { ranked_candidates: { ref: string; identifiability: number; marginal_rank: number }[] }).ranked_candidates;
    expect([rows.slice(0, 3).map(r => r.ref).sort(), rows.find(r => r.ref === 'q-crit')?.identifiability, rows.find(r => r.ref === 'q-blur')?.identifiability, rows.map(r => r.marginal_rank)]).toEqual([['q-a1', 'q-b1', 'q-crit'], 1, 0.25, [1, 2, 3, 4, 5]]);
  }
  expect(await host.derive('plan/information-gain@2', { ...sample, constraints: { ...sample.constraints, budget_min: 3 }, candidate_pool: [{ ref: 'q-over', concept_ids: ['K'], item_novelty: 'transfer', representation: 'graph', est_min: 10 }, { ref: 'q-fit', concept_ids: ['K'], item_novelty: 'transfer', representation: 'graph', est_min: 3 }] }))
    .toMatchObject({ kind: 'ok', outcome: { value: { ranked_candidates: [{ ref: 'q-fit', marginal_rank: 1, reason_code: 'probe-unknown' }, { ref: 'q-over', marginal_rank: 2 }] } } });

  const invalid = { ...sample, as_of_at: '2026-02-29T00:00:00Z' }, invalidSlice = 'invalid CanonicalEvidenceSlice@v1';
  expect(await host.derive(cognition, invalid)).toEqual({ kind: 'failed', reason: invalidSlice });
  if (initial.kind !== 'ok') throw new Error('Missing initial result');
  expect(pythonLines(['worker.py'], [sample, invalid].map((input, i) => ({ id: String(i), deriver: cognition, input })))).toEqual([{ id: '0', value: initial.outcome }, { id: '1', error: invalidSlice }]);
  expect(await host.derive(cognition, { ...sample, events: sample.events.map(e => ({ ...e, help_level: 'hinted' })) })).toMatchObject(success({ state: 'unknown', uncertainty: { kind: 'unknown', reason: 'missing-independent-scored-evidence' } }));
});

it('routes exam pacing, fast-slip time-value, and intervention Lift to one real worker', async () => {
  const [pacingOut, liftOut] = await Promise.all([
    host.derive('plan/exam-pacing@1', { attempts: [{ id: 'first', effective_duration_ms: 1000, score: { earned: 2, maximum: 2 } }, { id: 'second', effective_duration_ms: 2000, score: { earned: 1, maximum: 2 } }, { id: 'unmeasured', score: null }] }),
    host.derive('learner/intervention-lift@1', { playbookId: '00000000000000000000000001', version: 1, strategyId: 'diagram', asOf: '2026-11-21T00:00:00.000Z', interventions: [] }),
  ]);
  expect(pacingOut).toMatchObject(success({ strategy: { kind: 'observed', comparisons: [{ extra_duration_ms: 1000, score_rate_gap: 0.5 }] }, attempts: [{ id: 'first' }, { id: 'second' }, { kind: 'unknown', missing: ['effective_duration_ms', 'score'] }] }));
  expect(liftOut).toMatchObject({ kind: 'ok', outcome: { kind: 'unknown' } });
  expect(await host.derive('plan/exam-pacing@1', sample)).toMatchObject(success({ attempts: [], strategy: { kind: 'unknown' } }));

  const exam = (ref: string, duration: number, earned: number) => ({ ...sample.events[0], ref, concept_ids: [], outcome: 'unknown', help_level: 'unknown', effective_duration_ms: duration, exam_pacing: { paper_key: 'paper@2', scale_key: 'release@4', score: { earned, maximum: 10 } } });
  const events = [exam('recent', 2000, 6), exam('prior', 1000, 8), exam('withheld', 9000, 0)], slice = { ...sample, events, omissions: [{ ref: { id: 'withheld', rev: 1 }, reason: 'not available' }] };
  for (const ev of [{ ...events[0], exam_pacing: undefined }, { ...events[0], concept_ids: ['K'] }, { ...events[0], outcome: 'correct' }]) expect(isCanonicalEvidenceSlice({ ...slice, events: [ev] })).toBe(false);
  const pacing = await host.derive('plan/exam-pacing@1', slice);
  expect(pacing).toMatchObject(success({ attempts: expect.arrayContaining([expect.objectContaining({ id: 'recent', paper_key: 'paper@2' })]), strategy: { kind: 'observed', comparisons: [{ slower_attempt_id: 'recent', faster_attempt_id: 'prior', extra_duration_ms: 1000 }] } }));
  expect(JSON.stringify(pacing)).not.toContain('withheld');
  const { exam_pacing: _, ...neutral } = events[2]!;
  const hiddenItem = { ...neutral, exam_pacing_item: { attempt_ref: { id: 'recent', rev: 1 }, paper_key: 'paper@2', item_id: 'q2', position: 2, item_count: 2, skipped: true } };
  expect(await host.derive('plan/exam-pacing@1', { ...slice, events: [...events, hiddenItem] })).toEqual(pacing);
  const process = { ...hiddenItem, ref: 'timer', effective_duration_ms: 500 }, first = { ...process, exam_pacing_item: { ...process.exam_pacing_item, item_id: 'q1', position: 1 } };
  const timeValue = (ref: string) => host.derive('plan/exam-pacing@2', { attempt_ref: first.exam_pacing_item.attempt_ref, slice: { ...slice, events: [...events, first, { ...process, ref }] } });
  expect(await timeValue('second-timer')).toMatchObject(success({ kind: 'observed', total_duration_ms: 1000 }));
  expect(await timeValue('timer')).toEqual(success({ method_version: 'plan/exam-pacing@2', attempt_ref: first.exam_pacing_item.attempt_ref, kind: 'unknown' }));

  const at = '2026-11-21T10:00:00.000Z', attemptRef = { id: 'sub', rev: 1 };
  const attempt = { ref: 'sub', rev: 1, occurred_at: at, concept_ids: [], item_novelty: 'same', help_level: 'unknown', outcome: 'unknown', claim_ids: [], effective_duration_ms: 200_000, exam_pacing: { paper_key: 'paper@1', scale_key: 'release@1', score: { earned: 4, maximum: 6 } } };
  const item = (role: 'proc' | 'est' | 'formal', item_id: string, position: number, f: Record<string, unknown>) => ({
    ref: `${role}-${item_id}`, rev: 1, occurred_at: at, concept_ids: [], item_novelty: 'same', help_level: 'unknown', outcome: 'unknown', claim_ids: [],
    ...(role === 'proc' ? { effective_duration_ms: f.duration } : {}), ...(f.stage ? { error_stage: f.stage } : {}),
    exam_pacing_item: { attempt_ref: attemptRef, paper_key: 'paper@1', item_id, position, item_count: 3, ...(role === 'est' ? { estimated_duration_ms: f.estimate } : {}), ...(role === 'formal' ? { scale_key: 'release@1', score: f.score } : {}) },
  });
  const deriveSlip = async (stageA?: string, stageB?: string) => (await host.derive('plan/exam-pacing@2', {
    attempt_ref: attemptRef, slice: { ...sample, as_of_at: at, events: [
      attempt, item('proc', 'q1', 1, { duration: 5_000 }), item('proc', 'q2', 2, { duration: 4_000 }), item('proc', 'q3', 3, { duration: 95_000 }),
      item('est', 'q1', 1, { estimate: 10_000 }), item('est', 'q2', 2, { estimate: 10_000 }), item('est', 'q3', 3, { estimate: 80_000 }),
      item('formal', 'q1', 1, { score: { earned: 0, maximum: 2 }, stage: stageA }), item('formal', 'q2', 2, { score: { earned: 0, maximum: 2 }, stage: stageB }), item('formal', 'q3', 3, { score: { earned: 2, maximum: 2 } }),
    ] },
  }) as { outcome?: { value?: { items?: { state: string }[] } } }).outcome?.value?.items?.map(r => r.state);
  for (const [a, b, exp] of [['reading', 'modeling', ['fast-slip', 'unknown', 'steady']], ['execution', 'strategy', ['fast-slip', 'unknown', 'steady']], ['expression', undefined, ['unknown', 'unknown', 'steady']], [undefined, undefined, ['unknown', 'unknown', 'steady']]] as const) {
    expect(await deriveSlip(a, b)).toEqual([...exp]);
  }
});

it('prioritizes shortest matching variant and weights error_stage losses for graded methods only', async () => {
  const event = sample.events[0]!, error = { ...event, ref: 'wrong', rev: 2, outcome: 'incorrect', confidence: 0.8, error_stage: 'execution' };
  const candidate = { concept_ids: ['K'], item_novelty: 'isomorphic', est_min: 2 };
  const input = { ...sample, events: [event, error, { ...error, ref: 'later', occurred_at: '2026-11-22T00:00:00Z' }], candidate_pool: [{ ...candidate, ref: 'long', est_min: 4 }, { ...candidate, ref: 'short' }, { ...candidate, ref: 'different-context', context: 'other', est_min: 1 }] };
  expect(await host.derive(cognition, input)).toMatchObject({ kind: 'ok', outcome: { value: { method_version: 'cognition@1', state_vector: [{ mastery_prob: 0.5 }], anomalies: [{ refs: ['wrong'] }] } } });
  const filtered = await host.derive('learner/cognition@2', { ...input, omissions: [{ ref: { id: 'wrong', rev: 2 }, reason: 'withheld' }] });
  expect(filtered).toMatchObject({ kind: 'ok', outcome: { value: { anomalies: [], state_vector: [{ mastery_prob: 2 / 3 }] } } });
  expect(JSON.stringify(filtered)).not.toContain('wrong');
  const graded = await host.derive('learner/cognition@2', input);
  expect(graded).toMatchObject({ kind: 'ok', outcome: { value: { state_vector: [{ mastery_prob: 2 / 3.5 }], ranked_candidates: [{ ref: 'short', reason_code: 'probe-high-confidence-error', evidence_refs: [{ ref: 'wrong', rev: 2 }] }, { ref: 'long' }, { ref: 'different-context', reason_code: 'probe-unknown' }], anomalies: [{ refs: ['wrong'], evidence_refs: [{ ref: 'wrong', rev: 2 }], error_stage: 'execution' }] } } });
  if (graded.kind !== 'ok' || graded.outcome.kind !== 'value' || !isCognitionResult(graded.outcome.value)) throw new Error('Missing graded result');
  expect(await host.derive('learner/cognition@3', input)).toEqual(success({ ...graded.outcome.value, method_version: 'cognition@3' }));
  expect(await host.derive('learner/cognition@2', { ...input, events: [{ ...event, help_level: 'hint_l1' }, { ...error, help_level: 'hint_l2' }] })).toMatchObject(success({ state: 'unknown' }));

  const errEv = (ref: string, error_stage?: string, confidence = 0.8, concept_ids = ['K']) => ({ ...event, ref, concept_ids, outcome: 'incorrect', confidence, ...(error_stage ? { error_stage } : {}) });
  const stageIn = { ...sample, events: [event, errEv('execution-slip', 'execution'), { ...event, concept_ids: ['K2'] }, errEv('modeling-miss', 'modeling', 0.8, ['K2']), errEv('unclassified'), errEv('quiet-slip', 'execution', 0.4, ['K3'])] };
  expect(await host.derive('learner/cognition@3', stageIn)).toMatchObject(success({
    state_vector: [{ concept_id: 'K', mastery_prob: 2 / 4.5 }, { concept_id: 'K2', mastery_prob: 0.5 }, { concept_id: 'K3', mastery_prob: 1 / 2.5 }],
    anomalies: [{ refs: ['unclassified'] }, { refs: ['execution-slip'], error_stage: 'execution' }, { refs: ['modeling-miss'], error_stage: 'modeling' }],
  }));
  const legOut = await host.derive('learner/cognition@1', stageIn);
  expect(legOut).toMatchObject(success({ anomalies: [{ refs: ['execution-slip', 'modeling-miss', 'unclassified'] }] }));
  expect(JSON.stringify(legOut)).not.toContain('error_stage');
});

it('starts worker from warmup without respawning on derive', async ({ onTestFinished }) => {
  let starts = 0;
  const h = createPythonDeriverHost({ spawnProcess: (py, args) => (++starts, spawn(py, args, { stdio: ['pipe', 'pipe', 'ignore'], env: {} })) });
  onTestFinished(h.close);
  h.warmup();
  expect(starts).toBe(1);
  expect(await h.derive(cognition, sample)).toMatchObject({ kind: 'ok', outcome: { kind: 'value' } });
  expect(starts).toBe(1);
});

it.for([{ reason: 'timed out', script: 'import sys\nfor _ in sys.stdin: pass' }, { reason: 'exited', script: 'import sys\nsys.stdin.readline()\nsys.exit(1)' }])(
  'returns failed when the worker $reason and starts a fresh process', async ({ script, reason }, { onTestFinished }) => {
    let starts = 0;
    const h = createPythonDeriverHost({ timeoutMs: 1000, restartDelayMs: 0, spawnProcess: (py, args) => spawn(py, ++starts === 1 ? ['-c', script] : [...args], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }) });
    onTestFinished(h.close);
    expect(await h.derive(cognition, sample)).toEqual({ kind: 'failed', reason: expect.stringContaining(reason) });
    expect(await h.derive(cognition, sample)).toMatchObject({ kind: 'ok', outcome: { kind: 'value' } });
    expect(starts).toBe(2);
  });

it('derives learner/cognition@5 through TS host IPC with S0(y), FIRe decoupling, and zero assisted contamination', async () => {
  const mkEv = (ref: string, kc: string, occurred_at: string, outcome: 'correct' | 'incorrect', help_level = 'independent') => ({
    ...sample.events[0]!, ref, rev: 1, concept_ids: [kc], occurred_at, outcome, help_level,
  });
  const graph = {
    nodes: [{ kc_id: 'A', kli_profile: 'procedural_fluency' }, { kc_id: 'B', kli_profile: 'procedural_fluency' }, { kc_id: 'C', kli_profile: 'procedural_fluency' }],
    edges: [
      { from_kc_id: 'B', to_kc_id: 'A', kind: 'encompasses', weight: 0.7, verified: true, ref: { id: 'e1', rev: 1 } },
      { from_kc_id: 'C', to_kc_id: 'B', kind: 'prereq_of', weight: 0.8, verified: true, ref: { id: 'e2', rev: 1 } },
    ],
  };
  const base = { ...sample, as_of_at: '2026-11-28T00:00:00Z', concept_graph: graph, events: [
    mkEv('e-a', 'A', '2026-11-20T00:00:00Z', 'correct'), mkEv('e-c', 'C', '2026-11-20T00:00:00Z', 'incorrect'),
    mkEv('e-b', 'B', '2026-11-26T00:00:00Z', 'correct'),
  ] };
  const r1 = await host.derive('learner/cognition@5', base);
  const r2 = await host.derive('learner/cognition@5', { ...base, events: [...base.events, mkEv('e-h', 'C', '2026-11-27T00:00:00Z', 'correct', 'solution_seen')] });
  if (r1.kind !== 'ok' || r1.outcome.kind !== 'value' || !isCognitionResult(r1.outcome.value)) throw new Error('cognition@5 failed: ' + JSON.stringify(r1));
  if (r2.kind !== 'ok' || r2.outcome.kind !== 'value' || !isCognitionResult(r2.outcome.value)) throw new Error('cognition@5 assisted failed');
  const bMap = new Map(r1.outcome.value.beliefs_v2!.map(b => [b.kc_id, b]));
  const [bA, bC, bC2] = [bMap.get('A'), bMap.get('C'), r2.outcome.value.beliefs_v2?.find(b => b.kc_id === 'C')];
  if (bA?.state !== 'observed' || bC?.state !== 'observed' || bC2?.state !== 'observed') throw new Error('expected observed beliefs');
  expect(r1.outcome.value.method_version).toBe('cognition@5');
  expect(bA.stability_days).toBeGreaterThan(2.5);
  expect(bC.stability_days).toBeLessThan(1.0);
  expect(JSON.stringify(bA.joint_diagnostics ?? [])).toContain('implicit_fire_v5:B');
  expect(JSON.stringify(bC.joint_diagnostics ?? [])).not.toContain('implicit_fire_v5');
  expect(bC2.probability).toBe(bC.probability);
});

it('derives learner/cognition@6 through TS host IPC tracking dynamic skill acquisition and zero assisted contamination', async () => {
  const mkEv = (ref: string, occurred_at: string, outcome: 'correct' | 'incorrect', help_level = 'independent') => ({
    ...sample.events[0]!, ref, rev: 1, concept_ids: ['K_DYN'], occurred_at, outcome, help_level,
  });
  // Realistic learning trajectory: 3 beginner failures followed by 4 independent passes
  const base = {
    ...sample, as_of_at: '2026-11-28T00:00:00Z',
    concept_graph: { nodes: [{ kc_id: 'K_DYN', kli_profile: 'procedural_fluency' }], edges: [] },
    events: [
      mkEv('d1', '2026-11-18T00:00:00Z', 'incorrect'), mkEv('d2', '2026-11-19T00:00:00Z', 'incorrect'),
      mkEv('d3', '2026-11-20T00:00:00Z', 'incorrect'), mkEv('d4', '2026-11-24T00:00:00Z', 'correct'),
      mkEv('d5', '2026-11-25T00:00:00Z', 'correct'), mkEv('d6', '2026-11-26T00:00:00Z', 'correct'),
      mkEv('d7', '2026-11-27T12:00:00Z', 'correct'),
    ],
  };
  const r5 = await host.derive('learner/cognition@5', base);
  const r6 = await host.derive('learner/cognition@6', base);
  const r6Assist = await host.derive('learner/cognition@6', { ...base, events: [...base.events, mkEv('d8-h', '2026-11-27T18:00:00Z', 'incorrect', 'hinted')] });
  if (r5.kind !== 'ok' || r5.outcome.kind !== 'value' || !isCognitionResult(r5.outcome.value)) throw new Error('v5 failed');
  if (r6.kind !== 'ok' || r6.outcome.kind !== 'value' || !isCognitionResult(r6.outcome.value)) throw new Error('v6 failed: ' + JSON.stringify(r6));
  if (r6Assist.kind !== 'ok' || r6Assist.outcome.kind !== 'value' || !isCognitionResult(r6Assist.outcome.value)) throw new Error('v6 assist failed');
  const b5 = r5.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  const b6 = r6.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  const b6a = r6Assist.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  if (b5?.state !== 'observed' || b6?.state !== 'observed' || b6a?.state !== 'observed') throw new Error('expected observed');
  expect(r6.outcome.value.method_version).toBe('cognition@6');
  expect(b6.probability).toBeGreaterThan(b5.probability); // Dynamic EKF tracks mastery growth instead of averaging old failures!
  expect(b6a.probability).toBe(b6.probability); // Zero assisted contamination!
});
