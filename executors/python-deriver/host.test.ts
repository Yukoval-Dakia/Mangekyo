import { spawn } from 'node:child_process';
import { pythonLines } from './test/worker.ts';
import { afterAll, expect, it, vi } from 'vitest';
import { createPythonDeriverHost } from './host.ts';
import { isCognitionResult } from './schema.ts';
import sample from './samples/fixed-clock.json' with { type: 'json' };

const cognition = 'learner/cognition@6.1';
const success = (value: unknown) => ({ kind: 'ok', outcome: { kind: 'value', value } });
const host = createPythonDeriverHost();
afterAll(host.close);
const largeSlice = {
  schema_version: 'v2', clock_watermark: sample.clock_watermark, as_of_at: sample.as_of_at,
  authorization: { purpose: ['cognition'], recipient_id: 'test', inputs: [] },
  concept_graph: {
    nodes: Array.from({ length: 5000 }, (_, i) => ({ kc_id: `kc-${i}`, kli_profile: 'procedural_fluency' })),
    edges: [],
  },
  events: [{
    ...sample.events[0], fact_ref: { id: 'fixture-attempt', rev: 1 }, attribution_status: 'single_kc_fallback',
  }],
  omissions: sample.omissions, constraints: sample.constraints, candidate_pool: sample.candidate_pool,
};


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

it('accepts >256KB payloads by default and warns with redacted metadata on failure', async () => {
  expect(Buffer.byteLength(JSON.stringify(largeSlice))).toBeGreaterThan(256 * 1024);
  const ok = await host.derive(cognition, largeSlice);
  expect(ok).toMatchObject(success({ method_version: 'cognition@6.1' }));
  if (ok.kind !== 'ok' || ok.outcome.kind !== 'value' || !isCognitionResult(ok.outcome.value))
    throw new Error('Missing large result');
  expect(ok.outcome.value.beliefs_v2?.filter(b => b.state === 'observed').length).toBeGreaterThan(0);

  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(line => { warnings.push(String(line)); });
  const limited = createPythonDeriverHost({ maxInputBytes: 1024 });
  try {
    const failed = await limited.derive(cognition, largeSlice);
    expect(failed).toEqual({ kind: 'failed', reason: 'deriver input exceeds the protocol limit' });
  } finally {
    await limited.close();
    warn.mockRestore();
  }
  expect(warnings).toHaveLength(1);
  const record = JSON.parse(warnings[0]!) as Record<string, unknown>;
  expect(Object.keys(record).sort()).toEqual(['deriver', 'elapsedMs', 'maxInputBytes', 'payloadBytes', 'reason']);
  expect(record).toMatchObject({
    deriver: cognition, maxInputBytes: 1024, reason: 'deriver input exceeds the protocol limit',
  });
  expect(record.payloadBytes).toBeGreaterThan(256 * 1024);
  expect(record.elapsedMs).toBeGreaterThanOrEqual(0);
  expect(warnings[0]).not.toContain('fixture-attempt');
  expect(warnings[0]).not.toContain('kc-0');
});

it('redacts worker error details and enforces the maxOutputBytes line limit', async ({ onTestFinished }) => {
  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(line => { warnings.push(String(line)); });
  const script = [
    'import sys, json',
    'for line in sys.stdin:',
    '    req = json.loads(line)',
    '    out = {"id": req.get("id"), "error": "ValueError", "detail": "secret-kc-fact_ref"}',
    '    sys.stdout.write(json.dumps(out) + "\\n")',
    '    sys.stdout.flush()',
  ].join('\n');
  const noisy = createPythonDeriverHost({
    restartDelayMs: 0,
    spawnProcess: (py, args) => spawn(py, ['-c', script], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }),
  });
  onTestFinished(noisy.close);
  const output = createPythonDeriverHost({ maxOutputBytes: 64 });
  onTestFinished(output.close);
  try {
    expect(await noisy.derive(cognition, sample)).toEqual({
      kind: 'failed', reason: 'python deriver error: ValueError',
    });
    expect(await noisy.derive('secret/unknown-deriver', sample)).toEqual({
      kind: 'failed', reason: 'unsupported deriver',
    });
    expect(await output.derive(cognition, sample)).toEqual({
      kind: 'failed', reason: 'python deriver output exceeds the protocol limit',
    });
    const logs = warnings.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toMatchObject({ deriver: cognition, reason: 'python deriver error: ValueError' });
    expect(logs[1]).toMatchObject({ deriver: 'unsupported', reason: 'unsupported deriver' });
    expect(logs[2]).toMatchObject({
      deriver: cognition, maxInputBytes: 8 * 1024 * 1024,
      reason: 'python deriver output exceeds the protocol limit',
    });
    for (const line of warnings) {
      expect(Object.keys(JSON.parse(line) as Record<string, unknown>).sort())
        .toEqual(['deriver', 'elapsedMs', 'maxInputBytes', 'payloadBytes', 'reason']);
      expect(line).not.toContain('secret-kc-fact_ref');
      expect(line).not.toContain('secret/unknown-deriver');
    }
  } finally {
    warn.mockRestore();
  }
});
