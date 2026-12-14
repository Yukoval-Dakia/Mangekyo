import { spawn } from 'node:child_process';
import { pythonLines } from './test/worker.ts';
import { afterAll, expect, it } from 'vitest';
import { createPythonDeriverHost } from './host.ts';
import { isCognitionResult } from './schema.ts';
import sample from './samples/fixed-clock.json' with { type: 'json' };

const cognition = 'learner/cognition@6.1';
const success = (value: unknown) => ({ kind: 'ok', outcome: { kind: 'value', value } });
const host = createPythonDeriverHost();
afterAll(host.close);

it('replays fixed-clock slices through TS host and direct Python IPC on cognition@6.1', async () => {
  const nextDay = { ...sample, as_of_at: '2026-11-22T01:02:03.1Z' };
  const [initial, later] = await Promise.all([host.derive(cognition, sample), host.derive(cognition, nextDay)]);
  expect(initial).toMatchObject(
    success({
      state: 'known',
      method_version: 'cognition@6.1',
      state_vector: [{ state: 'known', evidence_refs: [{ ref: 'fixture-attempt', rev: 1 }] }],
    }),
  );
  expect(later).toMatchObject(success({ state: 'known', method_version: 'cognition@6.1' }));
  if (initial.kind !== 'ok' || initial.outcome.kind !== 'value' || !isCognitionResult(initial.outcome.value))
    throw new Error('Missing initial result');
  if (later.kind !== 'ok' || later.outcome.kind !== 'value' || !isCognitionResult(later.outcome.value))
    throw new Error('Missing later result');
  expect(later.outcome.value.r_now!).toBeLessThan(initial.outcome.value.r_now!);
  expect(await host.derive(cognition, sample)).toEqual(initial);

  const invalid = { ...sample, as_of_at: '2026-02-29T00:00:00Z' }, invalidSlice = 'invalid CanonicalEvidenceSlice@v1';
  expect(await host.derive(cognition, invalid)).toEqual({ kind: 'failed', reason: invalidSlice });
  expect(
    pythonLines(
      ['worker.py'],
      [sample, invalid].map((input, i) => ({ id: String(i), deriver: cognition, input })),
    ),
  ).toEqual([
    { id: '0', value: initial.outcome },
    { id: '1', error: invalidSlice },
  ]);
  expect(
    await host.derive(cognition, { ...sample, events: sample.events.map(e => ({ ...e, help_level: 'hinted' })) }),
  ).toMatchObject(success({ state: 'unknown', uncertainty: { kind: 'unknown', reason: 'missing-independent-scored-evidence' } }));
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
