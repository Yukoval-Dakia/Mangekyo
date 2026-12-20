import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getMethodVersion, isCanonicalEvidenceSlice, isCognitionResult } from './schema.ts';
import { examTimeValueMethod, isExamPacingInput, isExamPacingResult, isExamTimeValueInput, isExamTimeValueResult } from './exam-pacing-schema.ts';
import {
  isInterventionLiftInput, isInterventionLiftOutcome, isInterventionLiftV2Input, isInterventionLiftV2Outcome,
} from './intervention-lift-schema.ts';
import {
  isMlSensoriumInput, isMlSensoriumResult, mlSensoriumDeriver, mlSensoriumMethod,
} from './ml-sensorium-schema.ts';
import {
  isLongHorizonMpcInput, isLongHorizonMpcResult, longHorizonMpcMethod,
} from './long-horizon-schema.ts';

export {
  isMlSensoriumInput, isMlSensoriumResult, mlSensoriumDeriver, mlSensoriumMethod,
  type MlSensoriumConfig, type MlSensoriumEntityKind, type MlSensoriumEntityMeta,
  type MlSensoriumEvent, type MlSensoriumGraphEdge, type MlSensoriumInput,
  type MlSensoriumMistakeVector, type MlSensoriumOrphanPage, type MlSensoriumResult,
  type MlSensoriumSourceFragment, type S1Changepoint, type S1Result, type S2CoerrorCluster,
  type S2Result, type S3ConflictPair, type S3MergeCandidate, type S3OrphanGravityHit,
  type S3Result,
} from './ml-sensorium-schema.ts';

export {
  isLongHorizonMpcInput, isLongHorizonMpcResult, longHorizonMpcMethod,
  type BanditActionKind, type BanditArmResult, type BanditCandidateInput,
  type BanditFeedback, type BanditObservationInput, type BanditTombstoneInput,
  type LongHorizonBanditResult, type LongHorizonCapacityResult, type LongHorizonMpcInput,
  type LongHorizonMpcResult, type LongHorizonPrepRadarResult, type LongHorizonTrajectoryResult,
  type MpcBeliefState, type MpcConceptInput, type MpcEdgeInput, type MpcEdgeKind,
  type MpcGoalInput, type MpcRollingDayInput, type MpcTriageTier, type PrepGapKind,
  type RiskRadiusRow, type TimeSlot, type TombstoneReason,
} from './long-horizon-schema.ts';

export type DeriveOutcome =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'unknown'; readonly reason: string };

export type DeriveResult =
  | { readonly kind: 'ok'; readonly outcome: DeriveOutcome; readonly replay?: ReplayReport }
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

type WorkerSlot = {
  readonly child: ChildProcess;
  active?: Pending | undefined;
  dead: boolean;
  lineParts: Buffer[];
  lineBytes: number;
};

const KNOWN_WORKER_ERRORS = new Set([
  'invalid request', 'invalid JSON', 'invalid intervention-lift@2 input', 'invalid exam pacing input',
  'invalid exam time-value input', 'invalid ml-sensorium input', 'invalid long-horizon mpc input',
  'invalid CanonicalEvidenceSlice@v1', 'invalid cognition output', 'unsupported deriver',
]);

function sanitizeWorkerError(error: string): string {
  if (KNOWN_WORKER_ERRORS.has(error)) return error;
  const typeName = error.split(':')[0]?.trim() ?? '';
  return /^[A-Za-z_][A-Za-z0-9_]{0,64}$/.test(typeName) ? typeName : 'worker error';
}

function acceptsOutcome(request: Pending, outcome: unknown): outcome is DeriveOutcome {
  const { methodVersion, frozenInput } = request;
  if (methodVersion === 'intervention-lift@1') return isInterventionLiftInput(frozenInput) && isInterventionLiftOutcome(outcome, frozenInput);
  if (methodVersion === 'intervention-lift@2') return isInterventionLiftV2Input(frozenInput) && isInterventionLiftV2Outcome(outcome, frozenInput);
  if (!outcome || typeof outcome !== 'object' || !('kind' in outcome) || outcome.kind !== 'value' || !('value' in outcome)) return false;
  if (methodVersion === 'plan/exam-pacing@1') return isExamPacingInput(frozenInput) && isExamPacingResult(outcome.value, frozenInput);
  if (methodVersion === examTimeValueMethod) return isExamTimeValueInput(frozenInput) && isExamTimeValueResult(outcome.value, frozenInput);
  if (methodVersion === mlSensoriumMethod) {
    return isMlSensoriumInput(frozenInput) && isMlSensoriumResult(outcome.value, frozenInput);
  }
  if (methodVersion === longHorizonMpcMethod) {
    return isLongHorizonMpcInput(frozenInput) && isLongHorizonMpcResult(outcome.value, frozenInput);
  }
  return isCognitionResult(outcome.value) && outcome.value.method_version === methodVersion;
}

function validateInput(methodVersion: string, input: unknown): string | undefined {
  if (methodVersion === 'intervention-lift@1') return isInterventionLiftInput(input) ? undefined : 'invalid intervention Lift input';
  if (methodVersion === 'intervention-lift@2') return isInterventionLiftV2Input(input) ? undefined : 'invalid intervention-lift@2 input';
  if (methodVersion === 'plan/exam-pacing@1') return isExamPacingInput(input) ? undefined : 'invalid exam pacing input';
  if (methodVersion === examTimeValueMethod) return isExamTimeValueInput(input) ? undefined : 'invalid exam time-value input';
  if (methodVersion === mlSensoriumMethod) {
    return isMlSensoriumInput(input) ? undefined : 'invalid ml-sensorium input';
  }
  if (methodVersion === longHorizonMpcMethod) {
    return isLongHorizonMpcInput(input) ? undefined : 'invalid long-horizon mpc input';
  }
  return isCanonicalEvidenceSlice(input) ? undefined : 'invalid CanonicalEvidenceSlice@v1';
}

type ReplayReport = { readonly state?: string; readonly reused: number; readonly replayed: number };
export type PythonDeriveOptions = {
  readonly priorBundle?: 'shipped' | 'builtin';
  readonly replay?: { readonly base: string; readonly publish: boolean };
};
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
  readonly maxOutputBytes?: number;
  readonly maxWorkers?: number;
  readonly spawnProcess?: (command: string, args: readonly string[]) => ChildProcess;
};

/**
 * Isolated worker-slot Python deriver host: each worker runs one request at a time so
 * a single timed-out or crashed request recycles ONLY its own slot, never failing peers.
 */
const DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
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
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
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
    slot.lineParts = [];
    slot.lineBytes = 0;
    slot.child.stdout?.removeAllListeners('data');
    slot.child.stdout?.destroy();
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
      settle(request, { kind: 'failed', reason: 'python deriver error: ' + sanitizeWorkerError(response.error) });
    } else if ('value' in response && !('error' in response) && acceptsOutcome(request, response.value)) {
      const report = 'replay' in response ? response.replay as Partial<ReplayReport> | null : null;
      const replay = report && Number.isSafeInteger(report.reused) && Number.isSafeInteger(report.replayed)
        && (report.state === undefined || typeof report.state === 'string') ? report as ReplayReport : undefined;
      settle(request, { kind: 'ok', outcome: response.value, ...(replay && { replay }) });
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
    const output = child.stdout;
    const slot: WorkerSlot = { child, dead: false, lineParts: [], lineBytes: 0 };
    workers.add(slot);
    output.on('data', (chunk: Buffer | string) => {
      if (slot.dead) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < buffer.length && !slot.dead) {
        const newline = buffer.indexOf(0x0a, start);
        const end = newline < 0 ? buffer.length : newline;
        const segment = buffer.subarray(start, end);
        if (slot.lineBytes + segment.length > maxOutputBytes) {
          teardownSlot(slot, 'python deriver output exceeds the protocol limit');
          return;
        }
        if (segment.length) {
          slot.lineParts.push(segment);
          slot.lineBytes += segment.length;
        }
        if (newline < 0) break;
        let lineBuffer = slot.lineParts.length === 1
          ? slot.lineParts[0]! : Buffer.concat(slot.lineParts, slot.lineBytes);
        if (lineBuffer.length && lineBuffer[lineBuffer.length - 1] === 0x0d) {
          lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1);
        }
        const line = lineBuffer.toString('utf8');
        slot.lineParts = [];
        slot.lineBytes = 0;
        start = newline + 1;
        onLine(slot, line);
      }
    });
    output.on('error', () => teardownSlot(slot, 'python deriver worker output failed'));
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
    const methodVersion = deriver === mlSensoriumDeriver
      ? mlSensoriumMethod
      : deriver === longHorizonMpcMethod
        ? longHorizonMpcMethod
        : getMethodVersion(deriver);
    const warningDeriver = methodVersion ? deriver : 'unsupported';
    let payloadBytes = 0;
    const fail = (reason: string): DeriveResult => {
      logDeriverFailure(warningDeriver, payloadBytes, maxInputBytes, reason, Date.now() - startedAt);
      return { kind: 'failed', reason };
    };
    if (closed) return fail('python deriver host is closed');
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
      const { priorBundle, replay } = deriveOptions ?? {};
      payload = JSON.stringify({ id, deriver, input, priorBundle, replay });
      payloadBytes = Buffer.byteLength(payload);
      if (replay && payloadBytes > maxInputBytes) {
        // A checkpoint is optional. Never displace a valid full input.
        payload = JSON.stringify({ id, deriver, input, priorBundle });
        payloadBytes = Buffer.byteLength(payload);
      }
      if (payloadBytes > maxInputBytes) return fail('deriver input exceeds the protocol limit');
      if (methodVersion !== 'cognition@6' && methodVersion !== 'cognition@6.1') frozenInput = JSON.parse(payload).input;
    } catch {
      return fail('deriver input is not JSON serializable');
    }
    return new Promise<DeriveResult>(resolve => {
      const request: Pending = {
        id, deriver: warningDeriver, payload, payloadBytes, startedAt, resolve, methodVersion, frozenInput,
      };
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
      slot.lineParts = [];
      slot.lineBytes = 0;
      slot.child.stdout?.removeAllListeners('data');
      slot.child.stdout?.destroy();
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
