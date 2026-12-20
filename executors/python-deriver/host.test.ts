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
  events: [{ ...sample.events[0], fact_ref: { id: 'fixture-attempt', rev: 1 }, attribution_status: 'single_kc_fallback' }],
  omissions: sample.omissions, constraints: sample.constraints, candidate_pool: sample.candidate_pool,
};
const logKeys = ['deriver', 'elapsedMs', 'maxInputBytes', 'payloadBytes', 'reason'];
const spawnPy = (py: string, args: readonly string[]) => spawn(py, [...args], { stdio: ['pipe', 'pipe', 'ignore'], env: {} });

const cognitionValue = (out: Awaited<ReturnType<typeof host.derive>>) => {
  if (out.kind !== 'ok' || out.outcome.kind !== 'value' || !isCognitionResult(out.outcome.value))
    throw new Error('Missing cognition result');
  return out.outcome.value;
};

it('replays fixed-clock slices through TS host and direct Python IPC on cognition@6.1', async () => {
  const nextDay = { ...sample, as_of_at: '2026-11-22T01:02:03.1Z' };
  const [initial, later] = await Promise.all([host.derive(cognition, sample), host.derive(cognition, nextDay)]);
  expect([initial, later]).toMatchObject([
    success({ state: 'known', method_version: 'cognition@6.1',
      state_vector: [{ state: 'known', evidence_refs: [{ ref: 'fixture-attempt', rev: 1 }] }] }),
    success({ state: 'known', method_version: 'cognition@6.1' }),
  ]);
  expect(cognitionValue(later).r_now!).toBeLessThan(cognitionValue(initial).r_now!);
  expect(await host.derive(cognition, sample)).toEqual(initial);

  const invalid = { ...sample, as_of_at: '2026-02-29T00:00:00Z' }, invalidSlice = 'invalid CanonicalEvidenceSlice@v1';
  const hinted = { ...sample, events: sample.events.map(e => ({ ...e, help_level: 'hinted' })) };
  expect([
    await host.derive(cognition, invalid),
    pythonLines(['worker.py'], [sample, invalid].map((input, i) => ({ id: String(i), deriver: cognition, input }))),
    await host.derive(cognition, hinted),
  ]).toMatchObject([
    { kind: 'failed', reason: invalidSlice },
    [{ id: '0', value: initial.kind === 'ok' ? initial.outcome : null }, { id: '1', error: invalidSlice }],
    success({ state: 'unknown', uncertainty: { kind: 'unknown', reason: 'missing-independent-scored-evidence' } }),
  ]);
});

it('isolates single-request timeouts without failing concurrent or queued requests', async ({ onTestFinished }) => {
  const hang = 'import sys\nfor _ in sys.stdin: pass';
  const makeHost = (maxWorkers: number) => {
    let starts = 0;
    const h = createPythonDeriverHost({ timeoutMs: 1_200, restartDelayMs: 0, maxWorkers,
      spawnProcess: (py, args) => spawnPy(py, ++starts === 1 ? ['-c', hang] : args) });
    onTestFinished(h.close);
    return { h, starts: () => starts };
  };
  const two = makeHost(2), one = makeHost(1);
  const [r1, r2, r3] = await Promise.all([0, 1, 2].map(() => two.h.derive(cognition, sample)));
  const [s1, s2] = await Promise.all([one.h.derive(cognition, sample), one.h.derive(cognition, sample)]);
  const okVal = { kind: 'ok', outcome: { kind: 'value' } };
  const timedOut = { kind: 'failed', reason: expect.stringContaining('timed out') };
  expect([r1, r2, r3, s1, s2, one.starts()]).toMatchObject([timedOut, okVal, okVal, timedOut, okVal, 2]);
});

it('accepts >256KB payloads by default and warns with redacted metadata on failure', async () => {
  expect(Buffer.byteLength(JSON.stringify(largeSlice))).toBeGreaterThan(256 * 1024);
  const ok = await host.derive(cognition, largeSlice);
  expect([ok, (cognitionValue(ok).beliefs_v2?.filter(b => b.state === 'observed').length ?? 0) > 0])
    .toMatchObject([success({ method_version: 'cognition@6.1' }), true]);

  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(line => { warnings.push(String(line)); });
  const limited = createPythonDeriverHost({ maxInputBytes: 1024 });
  try {
    expect(await limited.derive(cognition, largeSlice))
      .toEqual({ kind: 'failed', reason: 'deriver input exceeds the protocol limit' });
  } finally {
    await limited.close();
    warn.mockRestore();
  }
  const record = JSON.parse(warnings[0]!) as Record<string, unknown>;
  expect([warnings.length, Object.keys(record).sort(), record,
    Number(record.payloadBytes) > 256 * 1024, Number(record.elapsedMs) >= 0,
    /fixture-attempt|kc-0/.test(warnings[0]!)]).toMatchObject([
    1, logKeys, { deriver: cognition, maxInputBytes: 1024, reason: 'deriver input exceeds the protocol limit' },
    true, true, false,
  ]);
});

it('redacts worker error details and enforces the maxOutputBytes line limit', async ({ onTestFinished }) => {
  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(line => { warnings.push(String(line)); });
  const script = [
    'import sys, json', 'for line in sys.stdin:', '    req = json.loads(line)',
    '    out = {"id": req.get("id"), "error": "ValueError", "detail": "secret-kc-fact_ref"}',
    '    sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush()',
  ].join('\n');
  const noisy = createPythonDeriverHost({ restartDelayMs: 0, spawnProcess: py => spawnPy(py, ['-c', script]) });
  const output = createPythonDeriverHost({ maxOutputBytes: 64 });
  onTestFinished(noisy.close);
  onTestFinished(output.close);
  try {
    expect([
      await noisy.derive(cognition, sample), await noisy.derive('secret/unknown-deriver', sample),
      await output.derive(cognition, sample),
    ]).toEqual([
      { kind: 'failed', reason: 'python deriver error: ValueError' },
      { kind: 'failed', reason: 'unsupported deriver' },
      { kind: 'failed', reason: 'python deriver output exceeds the protocol limit' },
    ]);
    expect(warnings.map(line => JSON.parse(line) as Record<string, unknown>)).toMatchObject([
      { deriver: cognition, reason: 'python deriver error: ValueError' },
      { deriver: 'unsupported', reason: 'unsupported deriver' },
      { deriver: cognition, maxInputBytes: 8 * 1024 * 1024, reason: 'python deriver output exceeds the protocol limit' },
    ]);
    for (const line of warnings) {
      expect(Object.keys(JSON.parse(line) as Record<string, unknown>).sort()).toEqual(logKeys);
      expect(line).not.toMatch(/secret-kc-fact_ref|secret\/unknown-deriver/);
    }
  } finally { warn.mockRestore(); }
});
