import { schedule_agent_job } from './schedule-agent-job.ts';
import {
  createCommandReadContext,
  listEffectRows,
  listWorkRows,
  type CommandHooks,
  type DbTransaction,
  type FactId,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { memoryAssertion, memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { standingDirective, standingDirectiveType } from '@mangekyo/module-companion/views/standing-directive';
import cognitiveRebuttal from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import type { FacultyWakeEventKind, LanePreemptionController } from '@mangekyo/temporal';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { stableId } from '../core/identity.ts';
import { readSavedWorkbookAssessment, readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { currentResearchSettings, researchReader, whenAvailable } from '../knowledge/research-settings.ts';
import { unwrapLedgerRecord, upsertLedgerEffect } from './thin-brain-ledger.ts';

export const facultyWakeSlot = 'companion.facultyWake';
export const worklistWakeSlot = 'companion.researchWake';
export const COALESCED_WAKE_PREFIX = 'coalesced:';
export const WAKE_DEBOUNCE_MS = 15_000;
export const WAKE_MIN_INTERVAL_MS = 60_000;
export const FACULTY_WAKE_THROTTLE_OWNER = stableId('faculty-wake-throttle');
export const FACULTY_WAKE_THROTTLE_LABEL = 'faculty-wake-throttle-v1';

export const facultyEvents = {
  connector: 'connector.delta',
  attempt: 'workbook.attempt',
  assessed: 'on_attempt_assessed',
  material: 'intake.authorized',
  rebuttal: 'cognition.rebuttal',
  directive: 'directive.changed',
  memory: 'memory.assertion',
  classroom: 'classroom.updated',
  settings: 'settings',
} as const;
export type FacultyAttemptEventKind = typeof facultyEvents.attempt | typeof facultyEvents.assessed;

export type WakeThrottleInput = Readonly<{
  nowMs: number;
  carePaused: boolean;
  foregroundActive: boolean;
  lastEnqueuedAtMs?: number;
  lastDispatchedAtMs?: number;
  debounceMs?: number;
  minIntervalMs?: number;
  urgent?: boolean;
}>;

export type WakeThrottleDecision =
  | Readonly<{ allow: true }>
  | Readonly<{
      allow: false;
      reason: 'care_paused' | 'foreground_preempted' | 'debounced' | 'throttled';
      retryAfterMs?: number;
    }>;

export function evaluateWakeThrottle(input: WakeThrottleInput): WakeThrottleDecision {
  const debounceMs = input.debounceMs ?? WAKE_DEBOUNCE_MS;
  const minIntervalMs = input.minIntervalMs ?? WAKE_MIN_INTERVAL_MS;
  if (input.carePaused) return { allow: false, reason: 'care_paused' };
  if (input.foregroundActive) {
    return { allow: false, reason: 'foreground_preempted', retryAfterMs: debounceMs };
  }
  if (input.lastEnqueuedAtMs !== undefined) {
    const elapsed = input.nowMs - input.lastEnqueuedAtMs;
    if (elapsed >= 0 && elapsed < debounceMs) {
      return { allow: false, reason: 'debounced', retryAfterMs: debounceMs - elapsed };
    }
  }
  if (!input.urgent && input.lastDispatchedAtMs !== undefined) {
    const elapsed = input.nowMs - input.lastDispatchedAtMs;
    if (elapsed >= 0 && elapsed < minIntervalMs) {
      return { allow: false, reason: 'throttled', retryAfterMs: minIntervalMs - elapsed };
    }
  }
  return { allow: true };
}

export function enqueueFacultyWake(
  tx: DbTransaction, tick: Tick, event: (typeof facultyEvents)[keyof typeof facultyEvents], id: FactId, deferred = false,
) {
  return schedule_agent_job.wake(tx, tick, {
    slotType: facultyWakeSlot,
    slotKey: `${deferred ? COALESCED_WAKE_PREFIX : ''}${event}:${id}`,
    deriver: 'studio/faculty-wake-v1',
  });
}

export async function readFacultyAttempt(
  tx: ReadTransaction,
  id: FactId,
  kind: FacultyAttemptEventKind = facultyEvents.attempt,
) {
  const fact = await whenAvailable(() => researchReader(tx).fact(id, { mode: 'following' }));
  if (fact?.type !== workbookAttemptType || !fact.purpose.includes(researchPurpose)) return;
  const attempt = workbookAttempt(fact.value);
  const { paper } = attempt;
  let feedback = attempt.feedback;
  let pendingBank: Set<string> | undefined;
  if (kind === facultyEvents.assessed) {
    if (!paper.assessmentRelease || !paper.questions.some(q => q.kind === 'bank')) return;
    let formalResult;
    const direct = await readWorkbookAssessment(tx, paper.assessmentRelease, fact.ref).catch(() => undefined);
    if (direct && 'result' in direct && direct.result) {
      formalResult = direct.result;
    } else {
      const paperFact = await whenAvailable(() =>
        createCommandReadContext(tx, storagePurpose).fact(paper.assessmentRelease!.releaseRef.id, {
          mode: 'following',
        }),
      );
      const saved = paperFact
        ? await readSavedWorkbookAssessment(tx, paper.assessmentRelease.releaseRef, fact, paperFact).catch(
            () => undefined,
          )
        : undefined;
      formalResult = saved?.result;
    }
    if (!formalResult) return;
    pendingBank = new Set(
      attempt.feedback.filter(item => item.result === 'pending').map(item => item.questionId),
    );
    feedback = workbookAttemptView(fact.ref.id, attempt, [], formalResult).feedback;
  }
  const wrong = new Set(
    feedback
      .filter(
        item =>
          (item.result === 'incorrect' || item.result === 'partial') &&
          (!pendingBank || pendingBank.has(item.questionId)),
      )
      .map(item => item.questionId),
  );
  const mistakes = paper.questions.filter(q => wrong.has(q.id)).map(q => q.prompt);
  return {
    kind,
    summary: [paper.title, ...paper.questions.map(q => q.prompt)].join(' '),
    ...(mistakes.length && { mistakes: [paper.title, ...mistakes].join(' ') }),
  };
}

const factWakeKinds: ReadonlyMap<string, FacultyWakeEventKind> = new Map([
  [workbookAttemptType, facultyEvents.attempt],
  [captureSourceType, facultyEvents.connector],
  [intakeFactType, facultyEvents.material],
  [cognitiveRebuttal.type, facultyEvents.rebuttal],
  [standingDirectiveType, facultyEvents.directive],
  [memoryAssertionType, facultyEvents.memory],
  [classroomType, facultyEvents.classroom],
] as const);

const FACULTY_WAKE_EVENT_KINDS: ReadonlySet<string> = new Set([
  ...factWakeKinds.values(),
  facultyEvents.assessed,
]);

export function isFacultyWakeEventKind(value: string): value is FacultyWakeEventKind {
  return FACULTY_WAKE_EVENT_KINDS.has(value);
}


const URGENT_WAKE_KINDS: ReadonlySet<FacultyWakeEventKind> = new Set([
  facultyEvents.directive,
  facultyEvents.rebuttal,
]);

export type WakeThrottleRecord = Readonly<{
  lastEnqueuedAtMs: number;
  lastDispatchedAtMs?: number;
  lastKind: string;
}>;

export async function readWakeThrottleRecord(tx: ReadTransaction): Promise<WakeThrottleRecord | undefined> {
  const [row] = await listEffectRows(tx, {
    ownerId: FACULTY_WAKE_THROTTLE_OWNER,
    label: FACULTY_WAKE_THROTTLE_LABEL,
    stepKey: 'learner',
    limit: 1,
  });
  return unwrapLedgerRecord<WakeThrottleRecord>(row?.result) ?? undefined;
}

export function coalescedWakeRetryAfterMs(
  kind: FacultyWakeEventKind,
  record: WakeThrottleRecord | undefined,
  nowMs: number,
): number {
  const verdict = evaluateWakeThrottle({
    nowMs,
    carePaused: false,
    foregroundActive: false,
    ...record,
    urgent: URGENT_WAKE_KINDS.has(kind),
  });
  return verdict.allow ? 0 : (verdict.retryAfterMs ?? 0);
}

export async function markWakeDispatched(
  tx: DbTransaction,
  tick: Tick,
  kind: string,
  atMs: number,
): Promise<void> {
  const prior = await readWakeThrottleRecord(tx);
  await upsertLedgerEffect(tx, tick, FACULTY_WAKE_THROTTLE_OWNER, FACULTY_WAKE_THROTTLE_LABEL, 'learner', {
    lastEnqueuedAtMs: prior?.lastEnqueuedAtMs ?? atMs,
    lastDispatchedAtMs: atMs,
    lastKind: kind,
  });
}

export type FacultyWakeHookOptions = Readonly<{
  preemption?: LanePreemptionController;
  isForegroundActive?: () => boolean;
  now?: () => number;
  debounceMs?: number;
  minIntervalMs?: number;
  enforceCooldown?: boolean;
}>;

export function createFacultyWakeHook(
  options: FacultyWakeHookOptions = {},
): NonNullable<CommandHooks['onFactsChanged']> {
  const now = options.now ?? Date.now;
  const enforceCooldown = options.enforceCooldown ?? true;
  const foregroundActive = () =>
    Boolean(options.preemption?.isInteractiveActive() || options.isForegroundActive?.());

  return async (tx, tick, changes) => {
    if (!changes.some(change => factWakeKinds.has(change.factType))) return;
    const nowMs = now();
    const carePaused = (await readCarePauseStatus(tx, nowMs)).active;
    if (carePaused || !(await currentResearchSettings(tx))?.enabled) return;

    // Pending work may coalesce repeats of one target, never all targets of a kind.
    const pending = new Set((await listWorkRows(tx, {
      states: ['pending', 'ready', 'waiting'], slotTypes: [facultyWakeSlot], limit: 32,
    })).map(row => row.slotKey.replace(COALESCED_WAKE_PREFIX, '')));
    const initial = enforceCooldown ? await readWakeThrottleRecord(tx) : undefined;
    let throttleRec = initial;
    for (const change of changes) {
      const kind = factWakeKinds.get(change.factType);
      if (!kind || (change.kind !== 'create' && change.kind !== 'revise' && change.kind !== 'set_purpose')) {
        continue;
      }
      if (kind === facultyEvents.material && change.kind === 'revise') continue;
      const key = `${kind}:${change.ref.id}`;
      if (pending.has(key) || !(await readFacultyWakeEvent(tx, kind, change.ref.id))) continue;
      const coalesce = enforceCooldown ? !evaluateWakeThrottle({
        nowMs, carePaused, foregroundActive: foregroundActive(), urgent: URGENT_WAKE_KINDS.has(kind),
        ...throttleRec,
        debounceMs: options.debounceMs ?? WAKE_DEBOUNCE_MS,
        minIntervalMs: options.minIntervalMs ?? WAKE_MIN_INTERVAL_MS,
      }).allow : foregroundActive();
      await enqueueFacultyWake(tx, tick, kind, change.ref.id, coalesce);
      pending.add(key);
      if (enforceCooldown) {
        throttleRec = {
          ...throttleRec, lastEnqueuedAtMs: nowMs, lastKind: kind,
          ...(coalesce ? {} : { lastDispatchedAtMs: nowMs }),
        };
      }
    }

    if (throttleRec && throttleRec !== initial) {
      await upsertLedgerEffect(
        tx,
        tick,
        FACULTY_WAKE_THROTTLE_OWNER,
        FACULTY_WAKE_THROTTLE_LABEL,
        'learner',
        throttleRec,
      );
    }
  };
}

export const enqueueFacultyFactWakes: NonNullable<CommandHooks['onFactsChanged']> =
  createFacultyWakeHook({ enforceCooldown: false });

export async function readFacultyWakeEvent(tx: ReadTransaction, kind: string, id: FactId) {
  const held = await listMemoryHolds(tx);
  if (held.has(id)) return;
  if (kind === facultyEvents.attempt || kind === facultyEvents.assessed) {
    const event = await readFacultyAttempt(tx, id, kind);
    return event && { ...event, kind };
  }
  const fact = await whenAvailable(() => researchReader(tx).fact(id, { mode: 'following' }));
  if (!fact) return;
  if (kind === facultyEvents.connector && fact.type === captureSourceType && isExternalSourceData(fact.value)) {
    const envelope = sourceEnvelope(fact.value);
    return { kind, summary: [envelope.connectorId, envelope.unit.title].filter(Boolean).join(' ') };
  }
  if (
    kind === facultyEvents.material &&
    fact.type === intakeFactType &&
    !held.has(intakeDocument(fact.value).materialId)
  ) {
    return { kind, summary: '' };
  }
  if (kind === facultyEvents.rebuttal && fact.type === cognitiveRebuttal.type) {
    const rebuttal = cognitiveRebuttal.schema.parse(fact.value);
    if (held.has(rebuttal.conceptId) || (rebuttal.targetSubmissionId && held.has(rebuttal.targetSubmissionId))) {
      return;
    }
    return { kind, summary: '' };
  }
  if (kind === facultyEvents.directive && fact.type === standingDirectiveType) {
    const parsed = standingDirective(fact.value);
    return { kind, summary: parsed.status === 'active' ? parsed.text.slice(0, 160) : parsed.status };
  }
  if (kind === facultyEvents.memory && fact.type === memoryAssertionType) {
    try {
      const parsed = memoryAssertion(fact.value);
      if (
        parsed.links.some(link => held.has(link.id)) ||
        parsed.evidence.some(ev => held.has(ev.id))
      ) {
        return;
      }
      return { kind, summary: parsed.text.slice(0, 160) };
    } catch {
      return undefined;
    }
  }
  if (kind === facultyEvents.classroom && fact.type === classroomType) {
    const room = classroomFact(fact.value);
    if (room.status === 'archived') return;
    if (
      held.has(room.sessionId) ||
      (room.currentObject?.id && held.has(room.currentObject.id)) ||
      room.conceptIds?.some(cid => held.has(cid))
    ) {
      return undefined;
    }
    return { kind, summary: `${room.status}:${room.topic}`.slice(0, 160) };
  }
  return undefined;
}
