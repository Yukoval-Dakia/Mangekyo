import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getMethodVersion, isCanonicalEvidenceSlice, isCognitionResult } from './schema.ts';
import { examTimeValueMethod, isExamPacingInput, isExamPacingResult, isExamTimeValueInput, isExamTimeValueResult } from './exam-pacing-schema.ts';
import { isInterventionLiftInput, isInterventionLiftOutcome, isInterventionLiftV2Input, isInterventionLiftV2Outcome } from './intervention-lift-schema.ts';

export type DeriveOutcome =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'unknown'; readonly reason: string };

export type DeriveResult =
  | { readonly kind: 'ok'; readonly outcome: DeriveOutcome }
  | { readonly kind: 'failed'; readonly reason: string };

type Pending = {
  readonly id: string;
  readonly deriver: string;
  readonly payload: string;
  readonly payloadBytes: number;
  readonly startedAt: number;
  readonly resolve: (result: DeriveResult) => void;
  readonly methodVersion: string;
  readonly frozenInput?: unknown;
  timer?: NodeJS.Timeout;
  settled?: boolean;
};

type WorkerSlot = { readonly child: ChildProcess; readonly reader: Interface; active?: Pending | undefined; dead: boolean };

function acceptsOutcome(request: Pending, outcome: unknown): outcome is DeriveOutcome {
  const { methodVersion, frozenInput } = request;
  if (methodVersion === 'intervention-lift@1') return isInterventionLiftInput(frozenInput) && isInterventionLiftOutcome(outcome, frozenInput);
  if (methodVersion === 'intervention-lift@2') return isInterventionLiftV2Input(frozenInput) && isInterventionLiftV2Outcome(outcome, frozenInput);
  if (!outcome || typeof outcome !== 'object' || !('kind' in outcome) || outcome.kind !== 'value' || !('value' in outcome)) return false;
  if (methodVersion === 'plan/exam-pacing@1') return isExamPacingInput(frozenInput) && isExamPacingResult(outcome.value, frozenInput);
  if (methodVersion === examTimeValueMethod) return isExamTimeValueInput(frozenInput) && isExamTimeValueResult(outcome.value, frozenInput);
  return isCognitionResult(outcome.value) && outcome.value.method_version === methodVersion;
}

function validateInput(methodVersion: string, input: unknown): string | undefined {
  if (methodVersion === 'intervention-lift@1') return isInterventionLiftInput(input) ? undefined : 'invalid intervention Lift input';
  if (methodVersion === 'intervention-lift@2') return isInterventionLiftV2Input(input) ? undefined : 'invalid intervention-lift@2 input';
  if (methodVersion === 'plan/exam-pacing@1') return isExamPacingInput(input) ? undefined : 'invalid exam pacing input';
  if (methodVersion === examTimeValueMethod) return isExamTimeValueInput(input) ? undefined : 'invalid exam time-value input';
  return isCanonicalEvidenceSlice(input) ? undefined : 'invalid CanonicalEvidenceSlice@v1';
}

export type PythonDeriveOptions = { readonly priorBundle?: 'shipped' | 'builtin' };
export type PythonDeriverHost = {
  readonly derive: (deriver: string, input: unknown, options?: PythonDeriveOptions) => Promise<DeriveResult>;
  readonly warmup: () => void;
  readonly close: () => Promise<void>;
};
export type PythonDeriverOptions = {
  readonly python?: string;
  readonly workerPath?: string;
  readonly timeoutMs?: number;
  readonly restartDelayMs?: number;
  readonly maxInputBytes?: number;
  readonly maxWorkers?: number;
  readonly spawnProcess?: (command: string, args: readonly string[]) => ChildProcess;
};

/**
 * Isolated worker-slot Python deriver host: each worker runs one request at a time so
 * a single timed-out or crashed request recycles ONLY its own slot, never failing peers.
 */
const DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024;
const WARNING_FIELD_LIMIT = 400;

function logDeriverFailure(
  deriver: string, payloadBytes: number, maxInputBytes: number, reason: string, elapsedMs: number,
) {
  const sanitizedReason = reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, WARNING_FIELD_LIMIT);
  console.warn(JSON.stringify({ deriver, payloadBytes, maxInputBytes, reason: sanitizedReason, elapsedMs: Math.max(0, elapsedMs) }));
}

export function createPythonDeriverHost(options: PythonDeriverOptions = {}): PythonDeriverHost {
  const python = options.python ?? process.env.MANGEKYO_PYTHON ?? 'python3';
  const workerPath = options.workerPath ?? fileURLToPath(new URL('./worker.py', import.meta.url));
  const timeoutMs = options.timeoutMs ?? 30_000;
  const restartDelayMs = options.restartDelayMs ?? 250;
  const maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  const maxWorkers = Math.max(1, Math.min(8, Math.floor(options.maxWorkers ?? 2)));
  const spawnProcess = options.spawnProcess ?? ((command: string, args: readonly string[]) =>
    spawn(command, [...args], { stdio: ['pipe', 'pipe', 'ignore'], env: {} }));

  const workers = new Set<WorkerSlot>();
  const waitQueue: Pending[] = [];
  let nextId = 0n;
  let closed = false;
  let restartTimer: NodeJS.Timeout | undefined;

  const settle = (request: Pending, result: DeriveResult) => {
    if (request.settled) return;
    request.settled = true;
    if (request.timer) clearTimeout(request.timer);
    if (result.kind === 'failed') {
      logDeriverFailure(request.deriver, request.payloadBytes, maxInputBytes, result.reason, Date.now() - request.startedAt);
    }
    request.resolve(result);
  };

  function teardownSlot(slot: WorkerSlot, reason: string, scheduleDrain = true) {
    if (slot.dead) return;
    slot.dead = true;
    workers.delete(slot);
    slot.reader.close();
    slot.child.kill('SIGKILL');
    const active = slot.active;
    slot.active = undefined;
    if (active) settle(active, { kind: 'failed', reason });
    if (closed || !scheduleDrain || waitQueue.length === 0) return;
    if (restartDelayMs > 0 && workers.size === 0) {
      if (restartTimer === undefined) {
        restartTimer = setTimeout(() => {
          restartTimer = undefined;
          drainQueue();
        }, restartDelayMs);
        restartTimer.unref();
      }
    } else {
      drainQueue();
    }
  }

  function onLine(slot: WorkerSlot, line: string) {
    if (slot.dead) return;
    let response: unknown;
    try {
      response = JSON.parse(line);
    } catch {
      teardownSlot(slot, 'python deriver returned malformed JSON');
      return;
    }
    if (!response || typeof response !== 'object' || Array.isArray(response)
      || !('id' in response) || typeof response.id !== 'string') {
      teardownSlot(slot, 'python deriver returned a malformed response');
      return;
    }
    const request = slot.active;
    if (!request || request.id !== response.id) return;
    slot.active = undefined;
    if ('error' in response && typeof response.error === 'string' && !('value' in response)) {
      const detail = 'detail' in response && typeof response.detail === 'string' && response.detail
        ? `${response.error}: ${response.detail}`
        : response.error;
      settle(request, { kind: 'failed', reason: 'python deriver error: ' + detail.slice(0, 400) });
    } else if ('value' in response && !('error' in response) && acceptsOutcome(request, response.value)) {
      settle(request, { kind: 'ok', outcome: response.value });
    } else {
      settle(request, { kind: 'failed', reason: 'python deriver returned a malformed outcome' });
    }
    drainQueue();
  }

  function spawnSlot(): WorkerSlot {
    const child = spawnProcess(python, ['-I', '-B', '-S', '-X', 'utf8', workerPath]);
    if (!child.stdin || !child.stdout) {
      child.kill('SIGKILL');
      throw new Error('python deriver requires piped stdin and stdout');
    }
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const slot: WorkerSlot = { child, reader, dead: false };
    workers.add(slot);
    reader.on('line', line => onLine(slot, line));
    child.once('error', () => teardownSlot(slot, 'python deriver worker failed to start'));
    child.once('close', () => teardownSlot(slot, 'python deriver worker exited'));
    child.stdin.on('error', () => teardownSlot(slot, 'python deriver worker write failed'));
    child.stderr?.resume();
    return slot;
  }

  function assignToSlot(slot: WorkerSlot, request: Pending) {
    slot.active = request;
    if (request.timer) clearTimeout(request.timer);
    request.timer = setTimeout(() => {
      if (slot.active === request) teardownSlot(slot, `python deriver timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    request.timer.unref();
    slot.child.stdin!.write(request.payload + '\n', error => {
      if (error) teardownSlot(slot, 'python deriver worker write failed');
    });
  }

  function drainQueue() {
    while (!closed && waitQueue.length > 0) {
      let slot = [...workers].find(candidate => !candidate.dead && !candidate.active);
      if (!slot) {
        if (workers.size >= maxWorkers || restartTimer) return;
        try { slot = spawnSlot(); }
        catch {
          settle(waitQueue.shift()!, { kind: 'failed', reason: 'python deriver worker is unavailable' });
          continue;
        }
      }
      const next = waitQueue.shift()!;
      if (!next.settled) assignToSlot(slot, next);
    }
  }

  function warmup() {
    if (!closed && !restartTimer && workers.size === 0) {
      try { spawnSlot(); } catch { /* Startup errors report on derive after validation. */ }
    }
  }

  async function derive(deriver: string, input: unknown, deriveOptions?: PythonDeriveOptions): Promise<DeriveResult> {
    const startedAt = Date.now();
    let payloadBytes = 0;
    const fail = (reason: string): DeriveResult => {
      logDeriverFailure(deriver, payloadBytes, maxInputBytes, reason, Date.now() - startedAt);
      return { kind: 'failed', reason };
    };
    if (closed) return fail('python deriver host is closed');
    const methodVersion = getMethodVersion(deriver);
    if (!methodVersion) return fail('unsupported deriver');
    if (deriveOptions?.priorBundle !== undefined && (
      (deriveOptions.priorBundle !== 'shipped' && deriveOptions.priorBundle !== 'builtin')
      || (methodVersion !== 'cognition@6' && methodVersion !== 'cognition@6.1')
    )) {
      return fail('priorBundle option is only supported for cognition@6 and cognition@6.1');
    }
    let payload: string;
    let frozenInput: unknown;
    const id = `req-${++nextId}`;
    try {
      const invalid = validateInput(methodVersion, input);
      if (invalid) return fail(invalid);
      payload = JSON.stringify(
        deriveOptions?.priorBundle !== undefined ? { id, deriver, input, priorBundle: deriveOptions.priorBundle } : { id, deriver, input },
      );
      payloadBytes = Buffer.byteLength(payload);
      if (payloadBytes > maxInputBytes) return fail('deriver input exceeds the protocol limit');
      if (methodVersion !== 'cognition@6' && methodVersion !== 'cognition@6.1') frozenInput = JSON.parse(payload).input;
    } catch {
      return fail('deriver input is not JSON serializable');
    }
    return new Promise<DeriveResult>(resolve => {
      const request: Pending = { id, deriver, payload, payloadBytes, startedAt, resolve, methodVersion, frozenInput };
      request.timer = setTimeout(() => {
        const idx = waitQueue.indexOf(request);
        if (idx >= 0) waitQueue.splice(idx, 1);
        settle(request, { kind: 'failed', reason: `python deriver timed out after ${timeoutMs} ms` });
      }, Math.max(timeoutMs * 2, timeoutMs + restartDelayMs + 500));
      request.timer.unref();
      waitQueue.push(request);
      drainQueue();
    });
  }

  async function close() {
    closed = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    for (const queued of waitQueue.splice(0)) {
      settle(queued, { kind: 'failed', reason: 'python deriver host is closed' });
    }
    const current = [...workers];
    workers.clear();
    await Promise.all(current.map(slot => new Promise<void>(resolve => {
      slot.dead = true;
      slot.reader.close();
      if (slot.active) {
        const active = slot.active;
        slot.active = undefined;
        settle(active, { kind: 'failed', reason: 'python deriver host is closed' });
      }
      if (slot.child.exitCode !== null || slot.child.signalCode !== null) {
        resolve();
        return;
      }
      slot.child.once('close', () => resolve());
      slot.child.kill('SIGKILL');
    })));
  }

  return { derive, warmup, close };
}
