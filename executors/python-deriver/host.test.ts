import { spawn } from 'node:child_process';
import { pythonLines } from './test/worker.ts';
import { afterAll, expect, it } from 'vitest';
import { createPythonDeriverHost } from './host.ts';
import { isCanonicalEvidenceSlice, isCognitionResult } from './schema.ts';
import sample from './samples/fixed-clock.json' with { type: 'json' };

const cognition = 'learner/cognition@4';
const success = (value: unknown) => ({ kind: 'ok', outcome: { kind: 'value', value } });
const host = createPythonDeriverHost();
afterAll(host.close);

it('replays fixed-clock slices through TS host and direct Python IPC on cognition@4', async () => {
  const nextDay = { ...sample, as_of_at: '2026-11-22T01:02:03.1Z' };
  const [initial, later] = await Promise.all([host.derive(cognition, sample), host.derive(cognition, nextDay)]);
  expect(initial).toMatchObject(success({ state: 'known', method_version: 'cognition@4', state_vector: [{ state: 'known', evidence_refs: [{ ref: 'fixture-attempt', rev: 1 }] }] }));
  expect(later).toMatchObject(success({ state: 'known', method_version: 'cognition@4' }));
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

it('filters omissions and emits error_stage anomalies on cognition@4', async () => {
  const event = sample.events[0]!, error = { ...event, ref: 'wrong', rev: 2, outcome: 'incorrect', confidence: 0.8, error_stage: 'execution' };
  const input = { ...sample, events: [event, error, { ...error, ref: 'later', occurred_at: '2026-11-22T00:00:00Z' }] };
  const filtered = await host.derive(cognition, { ...input, omissions: [{ ref: { id: 'wrong', rev: 2 }, reason: 'withheld' }] });
  expect(filtered).toMatchObject({ kind: 'ok', outcome: { value: { method_version: 'cognition@4', anomalies: [] } } });
  expect(JSON.stringify(filtered)).not.toContain('wrong');
  expect(await host.derive(cognition, input)).toMatchObject({ kind: 'ok', outcome: { value: { anomalies: [{ refs: ['wrong'], evidence_refs: [{ ref: 'wrong', rev: 2 }], error_stage: 'execution' }] } } });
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
  const r4 = await host.derive('learner/cognition@4', base);
  const r6 = await host.derive('learner/cognition@6', base);
  const r6Assist = await host.derive('learner/cognition@6', { ...base, events: [...base.events, mkEv('d8-h', '2026-11-27T18:00:00Z', 'incorrect', 'hinted')] });
  if (r4.kind !== 'ok' || r4.outcome.kind !== 'value' || !isCognitionResult(r4.outcome.value)) throw new Error('v4 failed');
  if (r6.kind !== 'ok' || r6.outcome.kind !== 'value' || !isCognitionResult(r6.outcome.value)) throw new Error('v6 failed: ' + JSON.stringify(r6));
  if (r6Assist.kind !== 'ok' || r6Assist.outcome.kind !== 'value' || !isCognitionResult(r6Assist.outcome.value)) throw new Error('v6 assist failed');
  const b4 = r4.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  const b6 = r6.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  const b6a = r6Assist.outcome.value.beliefs_v2?.find(b => b.kc_id === 'K_DYN');
  if (b4?.state !== 'observed' || b6?.state !== 'observed' || b6a?.state !== 'observed') throw new Error('expected observed');
  expect(r6.outcome.value.method_version).toBe('cognition@6');
  expect(b6.probability).toBeGreaterThan(b4.probability); // Dynamic EKF tracks mastery growth instead of static ability!
  expect(b6a.probability).toBe(b6.probability); // Zero assisted contamination!
});
