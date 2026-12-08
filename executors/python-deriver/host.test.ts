import { spawn } from 'node:child_process';
import { pythonLines } from './test/worker.ts';
import { afterAll, expect, it } from 'vitest';
import { createPythonDeriverHost } from './host.ts';
import { isCanonicalEvidenceSlice, isCognitionResult } from './schema.ts';
import sample from './samples/fixed-clock.json' with { type: 'json' };

const cognition = 'learner/cognition@6.1';
const success = (value: unknown) => ({ kind: 'ok', outcome: { kind: 'value', value } });
const host = createPythonDeriverHost();
afterAll(host.close);

it('replays fixed-clock slices through TS host and direct Python IPC on cognition@6.1', async () => {
  const nextDay = { ...sample, as_of_at: '2026-11-22T01:02:03.1Z' };
  const [initial, later] = await Promise.all([host.derive(cognition, sample), host.derive(cognition, nextDay)]);
  expect(initial).toMatchObject(success({ state: 'known', method_version: 'cognition@6.1', state_vector: [{ state: 'known', evidence_refs: [{ ref: 'fixture-attempt', rev: 1 }] }] }));
  expect(later).toMatchObject(success({ state: 'known', method_version: 'cognition@6.1' }));
  if (initial.kind !== 'ok' || initial.outcome.kind !== 'value' || !isCognitionResult(initial.outcome.value)) throw new Error('Missing initial result');
  if (later.kind !== 'ok' || later.outcome.kind !== 'value' || !isCognitionResult(later.outcome.value)) throw new Error('Missing later result');
  expect(later.outcome.value.r_now!).toBeLessThan(initial.outcome.value.r_now!);
  expect(await host.derive(cognition, sample)).toEqual(initial);

  const invalid = { ...sample, as_of_at: '2026-02-29T00:00:00Z' }, invalidSlice = 'invalid CanonicalEvidenceSlice@v1';
  expect(await host.derive(cognition, invalid)).toEqual({ kind: 'failed', reason: invalidSlice });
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

it('filters omissions and emits error_stage anomalies on cognition@6.1', async () => {
  const event = sample.events[0]!, error = { ...event, ref: 'wrong', rev: 2, outcome: 'incorrect', confidence: 0.8, error_stage: 'execution' };
  const input = { ...sample, events: [event, error, { ...error, ref: 'later', occurred_at: '2026-11-22T00:00:00Z' }] };
  const filtered = await host.derive(cognition, { ...input, omissions: [{ ref: { id: 'wrong', rev: 2 }, reason: 'withheld' }] });
  expect(filtered).toMatchObject({ kind: 'ok', outcome: { value: { method_version: 'cognition@6.1', anomalies: [] } } });
  expect(JSON.stringify(filtered)).not.toContain('wrong');
  expect(await host.derive(cognition, input)).toMatchObject({ kind: 'ok', outcome: { value: { anomalies: [{ refs: ['wrong'], evidence_refs: [{ ref: 'wrong', rev: 2 }], error_stage: 'execution' }] } } });
});

it('stops issuing counterexamples once the active high-confidence error clears (A4-19)', async () => {
  // One high-confidence miss followed by nine independent passes: the env policy must track the
  // ACTIVE misconception set (cleared after two independent passes), not the all-time error history.
  const base = sample.events[0]!;
  const events = [
    { ...base, ref: 'hc-miss', rev: 1, occurred_at: '2026-11-01T00:00:00Z', outcome: 'incorrect', confidence: 0.9, error_stage: 'modeling' },
    ...Array.from({ length: 9 }, (_, i) => ({
      ...base, ref: `pass-${i}`, rev: 1, occurred_at: `2026-11-${String(3 + i).padStart(2, '0')}T00:00:00Z`, outcome: 'correct' as const,
    })),
  ];
  const result = await host.derive(cognition, { ...sample, as_of_at: '2026-11-20T00:00:00Z', events });
  if (result.kind !== 'ok' || result.outcome.kind !== 'value' || !isCognitionResult(result.outcome.value)) throw new Error('derive failed');
  const belief = result.outcome.value.beliefs_v2?.find(b => b.state === 'observed');
  expect(belief).toBeDefined();
  // The historical anomaly remains visible for review/audit...
  expect(result.outcome.value.anomalies.some(a => a.type === 'high-confidence-error')).toBe(true);
  // ...but the intervention policy no longer targets a misconception the learner has disproven.
  const policy = (belief as { env_policy?: { micro_response?: string; action?: string } }).env_policy;
  expect(policy?.micro_response).not.toBe('counterexample');
  expect(policy?.action).not.toBe('counterexample');
  // Contrast: before the two-pass clearance the counterexample intervention is correct.
  const early = await host.derive(cognition, {
    ...sample, as_of_at: '2026-11-04T00:00:00Z',
    events: [events[0]!, events[1]!],
  });
  if (early.kind !== 'ok' || early.outcome.kind !== 'value' || !isCognitionResult(early.outcome.value)) throw new Error('derive failed');
  const earlyPolicy = (early.outcome.value.beliefs_v2?.find(b => b.state === 'observed') as { env_policy?: { micro_response?: string } } | undefined)?.env_policy;
  expect(earlyPolicy?.micro_response).toBe('counterexample');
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

it('derives learner/cognition@6 through TS host IPC tracking dynamic skill acquisition and zero assisted contamination', async () => {
  const mkEv = (ref: string, occurred_at: string, outcome: 'correct' | 'incorrect', help_level = 'independent') => ({
    ...sample.events[0]!, ref, rev: 1, concept_ids: ['K_DYN'], occurred_at, outcome, help_level,
  });
  // Realistic learning trajectory: 3 beginner failures followed by 4 independent passes
  const base={...sample,as_of_at:'2026-11-28T00:00:00Z',concept_graph:{nodes:[{kc_id:'K_DYN',kli_profile:'procedural_fluency'}],edges:[]},events:[mkEv('d1','2026-11-18T00:00:00Z','incorrect'),mkEv('d2','2026-11-19T00:00:00Z','incorrect'),mkEv('d3','2026-11-20T00:00:00Z','incorrect'),mkEv('d4','2026-11-24T00:00:00Z','correct'),mkEv('d5','2026-11-25T00:00:00Z','correct'),mkEv('d6','2026-11-26T00:00:00Z','correct'),mkEv('d7','2026-11-27T12:00:00Z','correct'),],};
  const r6 = await host.derive('learner/cognition@6', base);
  const r61 = await host.derive('learner/cognition@6.1', base);
  const r6Assist = await host.derive('learner/cognition@6.1', { ...base, events: [...base.events, mkEv('d8-h', '2026-11-27T18:00:00Z', 'incorrect', 'hinted')] });
  if (r6.kind !== 'ok' || r6.outcome.kind !== 'value' || !isCognitionResult(r6.outcome.value)) throw new Error('v6 failed: ' + JSON.stringify(r6));
  if (r61.kind !== 'ok' || r61.outcome.kind !== 'value' || !isCognitionResult(r61.outcome.value)) throw new Error('v6.1 failed');
  if (r6Assist.kind !== 'ok' || r6Assist.outcome.kind !== 'value' || !isCognitionResult(r6Assist.outcome.value)) throw new Error('v6 assist failed');
  const b6 = r6.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  const b61 = r61.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  const b6a = r6Assist.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  if (b6?.state !== 'observed' || b61?.state !== 'observed' || b6a?.state !== 'observed') throw new Error('expected observed');
  expect(r6.outcome.value.method_version).toBe('cognition@6');
  expect(b61.probability).toBeGreaterThan(0.7); // Dynamic EKF tracks mastery growth after 4 passes!
  expect(b6a.probability).toBe(b61.probability); // Zero assisted contamination!
  const retired = await host.derive(['learner/cognition', '4'].join('@'), base);
  expect(retired).toEqual({ kind: 'failed', reason: expect.stringContaining('unsupported deriver') });
});

it('fixes all 6 cognition@6.1 math bugs and emits closed-loop control state, probes, stopping, and anomalies', async () => {
  const mk = (ref: string, occurred_at: string, concept_ids: string[], outcome: 'correct' | 'incorrect', extra: Record<string, unknown> = {}) => ({
    ...sample.events[0]!, ref, rev: 1, concept_ids, occurred_at, outcome, help_level: 'independent', ...extra,
  });
  const derive61 = async (slice: unknown, ver = 'learner/cognition@6.1') => {
    const res = await host.derive(ver, slice);
    if (res.kind !== 'ok' || res.outcome.kind !== 'value' || !isCognitionResult(res.outcome.value))
      throw new Error(`derive failed (${ver}): ${JSON.stringify(res)}`);
    return res.outcome.value;
  };
  const obsBelief = (res: Awaited<ReturnType<typeof derive61>>, kc: string) => {
    const b = res.beliefs_v2?.find(x => x.kc_id === kc);
    if (!b || b.state !== 'observed' || !b.control_state) throw new Error(`missing observed belief ${kc}`);
    return b;
  };

  // (a) Interference direction: recent confusable neighbor (0.1d) => higher i_enc, lower r_now, earlier crossing_at than forgotten neighbor (60d)
  const confGraph={nodes:[{kc_id:'K_T',kli_profile:'procedural_fluency'},{kc_id:'K_NB',kli_profile:'procedural_fluency'}],edges:[{from_kc_id:'K_T',to_kc_id:'K_NB',kind:'confuses_with',weight:0.9,verified:true,ref:{id:'e1',rev:1}}],};
  const recentNb = await derive61({ ...sample, as_of_at: '2026-11-25T00:00:00Z', concept_graph: confGraph, events: [
    mk('t1', '2026-11-23T00:00:00Z', ['K_T'], 'correct'), mk('n1', '2026-11-24T21:36:00Z', ['K_NB'], 'correct'),
  ] });
  const oldNb = await derive61({ ...sample, as_of_at: '2026-11-25T00:00:00Z', concept_graph: confGraph, events: [
    mk('t1', '2026-11-23T00:00:00Z', ['K_T'], 'correct'), mk('n1', '2026-09-26T00:00:00Z', ['K_NB'], 'correct'),
  ] });
  const btRecent = obsBelief(recentNb, 'K_T'), btOld = obsBelief(oldNb, 'K_T');
  expect(btRecent.control_state!.i_enc).toBeGreaterThan(btOld.control_state!.i_enc);
  expect(btRecent.r_now).toBeLessThan(btOld.r_now);
  expect(Date.parse(btRecent.control_state!.crossing_at!)).toBeLessThan(Date.parse(btOld.control_state!.crossing_at!));

  // (b) EKF_LEARN_FAIL=0 (misses never raise mu) + multi-KC rank-1 Woodbury preserves variance vs single-KC
  const failEvs = Array.from({ length: 6 }, (_, i) => mk(`f${i}`, `2026-11-1${i + 1}T00:00:00Z`, ['K_F'], 'incorrect', { error_stage: 'modeling', confidence: 0.9 }));
  const rFail4 = await derive61({ ...sample, as_of_at: '2026-11-18T00:00:00Z', events: failEvs.slice(0, 4) });
  const rFail6 = await derive61({ ...sample, as_of_at: '2026-11-18T00:00:00Z', events: failEvs });
  expect(obsBelief(rFail6, 'K_F').control_state!.mu).toBeLessThanOrEqual(obsBelief(rFail4, 'K_F').control_state!.mu);
  const singleKc = await derive61({ ...sample, as_of_at: '2026-11-22T00:00:00Z', events: [mk('s1', '2026-11-21T00:00:00Z', ['K_A'], 'correct')] });
  const multiKc = await derive61({
    ...sample, as_of_at: '2026-11-22T00:00:00Z',
    events: [mk('m1', '2026-11-21T00:00:00Z', ['K_A', 'K_B'], 'correct', {
      fact_ref: { id: 'm1', rev: 1 }, attribution_status: 'criterion',
      criteria: [{
        criterion_id: 'c-multi', input_refs: [{ slot_id: 's', path: 'p' }], earned: 1, maximum: 1, outcome: 'correct', interaction: 'compensatory',
        kc_links: [
          { kc_id: 'K_A', weight: 0.5, role: 'target', source: 'authored' },
          { kc_id: 'K_B', weight: 0.5, role: 'target', source: 'authored' },
        ],
        evaluator: { id: 'ev', version: '1' },
      }],
    })],
  });
  expect(obsBelief(multiKc, 'K_A').control_state!.var).toBeGreaterThan(obsBelief(singleKc, 'K_A').control_state!.var);

  // (c)+(d)+(f) Interval containment, honest fit_status (prior_locked <8, intercept_adapted >=8), control_state, probes, stopping, anomalies on @6 & @6.1
  const eightEvs = Array.from({ length: 8 }, (_, i) => mk(`e${i}`, `2026-11-1${i + 1}T00:00:00Z`, ['K_M'], i < 2 ? 'incorrect' : 'correct', i === 0 ? { confidence: 0.9, error_stage: 'execution' } : {}));
  const slice8={...sample,as_of_at:'2026-11-22T00:00:00Z',constraints:{...sample.constraints,exam_horizon_days:5},candidate_pool:[{ref:'p-known',concept_ids:['K_M'],item_novelty:'isomorphic',est_min:2},{ref:'p-unk',concept_ids:['K_NEW'],item_novelty:'isomorphic',est_min:1},],events:eightEvs,};
  for (const ver of ['learner/cognition@6', 'learner/cognition@6.1']) {
    const r = await derive61(slice8, ver);
    const bm = obsBelief(r, 'K_M');
    expect(bm.interval[0]).toBeLessThanOrEqual(bm.probability);
    expect(bm.probability).toBeLessThanOrEqual(bm.interval[1]);
    expect(bm.parameter_fit?.fit_status).toBe('intercept_adapted');
    expect(typeof r.stu_mu).toBe('number');
    expect(r.ranked_probes?.length).toBe(2);
    expect(r.ranked_candidates.length).toBe(2);
    expect(r.stopping_signal?.reason).toBeTruthy();
    expect(r.anomalies.some(a => a.type === 'high-confidence-error' && a.error_stage === 'execution')).toBe(true);
    expect(bm.control_state!.exam_urgency).toBeTypeOf('number');
  }
  expect(obsBelief(singleKc, 'K_A').parameter_fit?.fit_status).toBe('prior_locked');

  // (e) Zero 7-day cliff continuity (6.999d vs 7.001d) & unified r_now across beliefs_v2 and state_vector
  const evBase = [mk('c1', '2026-11-01T00:00:00Z', ['K_C'], 'correct')];
  const rBefore = await derive61({ ...sample, as_of_at: '2026-11-07T23:58:33.600Z', events: evBase });
  const rAfter = await derive61({ ...sample, as_of_at: '2026-11-08T00:01:26.400Z', events: evBase });
  const bBefore = obsBelief(rBefore, 'K_C'), bAfter = obsBelief(rAfter, 'K_C');
  expect(Math.abs(bBefore.r_now - bAfter.r_now)).toBeLessThan(1e-3);
  expect(rBefore.state_vector[0]?.state === 'known' ? rBefore.state_vector[0].r_now : null).toBe(bBefore.r_now);
  expect(rBefore.r_now).toBe(bBefore.r_now);
});

it('isolates single-request timeouts without failing concurrent or queued requests', async ({ onTestFinished }) => {
  let starts = 0;
  const hang = 'import sys\nfor _ in sys.stdin: pass';
  const isolated = createPythonDeriverHost({
    timeoutMs: 1_200,
    restartDelayMs: 0,
    maxWorkers: 2,
    spawnProcess: (py, args) => spawn(py, ++starts === 1 ? ['-c', hang] : [...args], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }),
  });
  onTestFinished(isolated.close);
  const [r1, r2, r3] = await Promise.all([
    isolated.derive(cognition, sample),
    isolated.derive(cognition, sample),
    isolated.derive(cognition, sample),
  ]);
  expect(r1).toEqual({ kind: 'failed', reason: expect.stringContaining('timed out') });
  expect(r2).toMatchObject({ kind: 'ok', outcome: { kind: 'value' } });
  expect(r3).toMatchObject({ kind: 'ok', outcome: { kind: 'value' } });

  let singleStarts = 0;
  const singleSlot = createPythonDeriverHost({
    timeoutMs: 1_200,
    restartDelayMs: 0,
    maxWorkers: 1,
    spawnProcess: (py, args) => spawn(py, ++singleStarts === 1 ? ['-c', hang] : [...args], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }),
  });
  onTestFinished(singleSlot.close);
  const [s1, s2] = await Promise.all([
    singleSlot.derive(cognition, sample),
    singleSlot.derive(cognition, sample),
  ]);
  expect(s1).toEqual({ kind: 'failed', reason: expect.stringContaining('timed out') });
  expect(s2).toMatchObject({ kind: 'ok', outcome: { kind: 'value' } });
  expect(singleStarts).toBe(2);
});

it('surfaces structured Python exception type and truncated detail without swallowing errors', async () => {
  const probe = [
    'import json, sys',
    'sys.path.insert(0, ".")',
    'import cognition_v6, worker',
    'def boom(*_a, **_kw): raise RuntimeError("synthetic\\nboom " + "x" * 300)',
    'cognition_v6.derive = boom',
    'for line in sys.stdin:',
    '    print(json.dumps(worker.handle(json.loads(line))))',
  ].join('\n');
  const [reply] = pythonLines(['-c', probe], [{ id: 'err-1', deriver: cognition, input: sample }]) as [
    { id: string; error: string; detail: string },
  ];
  expect(reply.id).toBe('err-1');
  expect(reply.error).toBe('RuntimeError');
  expect(reply.detail).toMatch(/^synthetic boom x+$/);
  expect(reply.detail.length).toBeLessThanOrEqual(200);
});
