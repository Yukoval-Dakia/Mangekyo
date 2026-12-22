import { createHash } from 'node:crypto';
import {
  listEffectRows,
  newUlid,
  readAuthChangedTick,
  readObjectCatalog,
  type DbTransaction,
  type JsonObject,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { standingDirectiveType } from '@mangekyo/module-companion/views/standing-directive';
import goalFact from '@mangekyo/module-plan/facts/goal';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { stableId } from '../core/identity.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { readCampaignDigest, unwrapLedgerRecord, upsertLedgerEffect } from './thin-brain-ledger.ts';
import { RESEARCH_PURPOSE, isPlainRecord } from './worker-primitives.ts';

export const ORCHESTRATOR_SESSION_LEDGER_LABEL = 'orchestrator-rotating-session-v1';
export const ORCHESTRATOR_SESSION_LEDGER_OWNER = stableId('orchestrator-rotating-session');
export const ORCHESTRATOR_SESSION_STEP_KEY = 'current';

export const MAX_SESSION_WAKES = 12;
export const MAX_SESSION_AGE_MS = 6 * 3600_000;
export const IDLE_ROTATE_TTL_MS = 45 * 60_000;
export const CONTEXT_ROTATE_RATIO = 0.6;
export const HYPOTHESIS_MAX_GEN_AGE = 2;

export const MAX_HANDOFF_HYPOTHESES = 3;
export const MAX_HANDOFF_OPEN_THREADS = 4;
export const MAX_HANDOFF_DO_NOT_REPEAT = 6;
export const MAX_RECENT_ROTATIONS = 8;
export const DEFAULT_CONTEXT_WINDOW_LIMIT = 32_000;

export type OrchestratorSessionStatus = 'active' | 'idle' | 'rotated' | 'paused';

export type HardResetReason =
  | 'auth_changed'
  | 'care_pause'
  | 'goal_or_directive_changed'
  | 'model_changed';

export type NormalRotationReason =
  | 'wake_cap'
  | 'age_expired'
  | 'idle_expired'
  | 'context_ceiling';

export type RotationReason = HardResetReason | NormalRotationReason;

export type OrchestratorEventDelta = Readonly<{
  atMs: number;
  kind: string;
  summary: string;
}>;

export type OrchestratorHypothesis = Readonly<{
  id: string;
  text: string;
  bornGen: number;
  verifyBy: string;
}>;

export type OrchestratorHandoffBrief = Readonly<{
  activeHypotheses: readonly OrchestratorHypothesis[];
  openThreads: readonly string[];
  sessionRhythm?: string;
  doNotRepeat: readonly string[];
}>;

export type OrchestratorRotationRecord = Readonly<{
  fromGen: number;
  toGen: number;
  reason: RotationReason;
  atMs: number;
  hardReset: boolean;
}>;

export type OrchestratorSessionRecord = Readonly<{
  generation: number;
  sessionId: string;
  status: OrchestratorSessionStatus;
  startedAtMs: number;
  lastWakeAtMs: number;
  wakeCount: number;
  estimatedTokens: number;
  contextWindowLimit: number;
  authChangedTick: number;
  providerKey: string;
  goalDigest: string;
  directiveDigest: string;
  immutablePrefix: string;
  eventDeltas: readonly OrchestratorEventDelta[];
  handoffBrief?: OrchestratorHandoffBrief;
  recentRotations: readonly OrchestratorRotationRecord[];
}>;

export type SessionEvaluationContext = Readonly<{
  nowMs: number;
  authChangedTick: number;
  carePaused: boolean;
  providerKey: string;
  goalDigest: string;
  directiveDigest: string;
  contextWindowLimit?: number;
}>;

export type SessionRotationDecision =
  | Readonly<{ rotate: false }>
  | Readonly<{ rotate: true; reason: RotationReason; hardReset: boolean }>;

export type SessionHandoffDistiller = (
  session: OrchestratorSessionRecord,
  nextGen: number,
  signal?: AbortSignal,
) => Promise<OrchestratorHandoffBrief | null | undefined>;

export type OrchestratorSessionUpdates = Readonly<{
  addHypotheses?: readonly Readonly<{ id: string; text: string; verifyBy: string }>[];
  openThreads?: readonly string[];
  doNotRepeat?: readonly string[];
  sessionRhythm?: string;
}>;

export type OrchestratorSessionHypothesisView = Readonly<{
  id: string;
  text: string;
  bornGen: number;
  remainingGens: number;
}>;

export type OrchestratorSessionActivityView = Readonly<{
  generation: number;
  status: OrchestratorSessionStatus;
  wakeCount: number;
  maxWakes: number;
  startedAtMs: number;
  lastWakeAtMs: number;
  maxAgeMs: number;
  idleTtlMs: number;
  contextPercent: number;
  contextCeilingPercent: number;
  activeHypotheses: readonly OrchestratorSessionHypothesisView[];
  openThreads: readonly string[];
  recentRotations: readonly OrchestratorRotationRecord[];
}>;

const cleanLine = (raw: string, maxChars: number): string =>
  raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxChars);

const dedupCleanStrings = (
  values: readonly string[],
  maxItems: number,
  maxChars: number,
): readonly string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const text = cleanLine(raw, maxChars);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
};

const shortDigest = (parts: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

export function parseAuthTickNumber(tick: Tick | number): number {
  const n = typeof tick === 'number' ? tick : Number(tick);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 3));
}

export function gcHypotheses(
  hypotheses: readonly OrchestratorHypothesis[],
  nextGen: number,
): readonly OrchestratorHypothesis[] {
  const out: OrchestratorHypothesis[] = [];
  const seenIds = new Set<string>();
  const seenTexts = new Set<string>();
  for (const h of hypotheses) {
    if (!h || typeof h.id !== 'string' || typeof h.text !== 'string') continue;
    if (!Number.isSafeInteger(h.bornGen) || h.bornGen < 1 || h.bornGen > nextGen) continue;
    if (nextGen - h.bornGen >= HYPOTHESIS_MAX_GEN_AGE) continue;
    const id = cleanLine(h.id, 64);
    const text = cleanLine(h.text, 160);
    const verifyBy = cleanLine(typeof h.verifyBy === 'string' ? h.verifyBy : '', 120);
    if (!id || !text || seenIds.has(id) || seenTexts.has(text)) continue;
    seenIds.add(id);
    seenTexts.add(text);
    out.push({ id, text, bornGen: h.bornGen, verifyBy });
    if (out.length >= MAX_HANDOFF_HYPOTHESES) break;
  }
  return out;
}

export function sanitizeHandoffBrief(
  raw: OrchestratorHandoffBrief | undefined,
  nextGen: number,
): OrchestratorHandoffBrief {
  const activeHypotheses = gcHypotheses(raw?.activeHypotheses ?? [], nextGen);
  const openThreads = dedupCleanStrings(raw?.openThreads ?? [], MAX_HANDOFF_OPEN_THREADS, 120);
  const doNotRepeat = dedupCleanStrings(raw?.doNotRepeat ?? [], MAX_HANDOFF_DO_NOT_REPEAT, 120);
  const rhythm = typeof raw?.sessionRhythm === 'string' ? cleanLine(raw.sessionRhythm, 120) : '';
  return {
    activeHypotheses,
    openThreads,
    ...(rhythm ? { sessionRhythm: rhythm } : {}),
    doNotRepeat,
  };
}

export function deterministicDistillHandoff(
  session: OrchestratorSessionRecord,
  nextGen: number,
): OrchestratorHandoffBrief {
  const prior = session.handoffBrief;
  const deltaThreads = [...session.eventDeltas]
    .reverse()
    .map(d => cleanLine(`${d.kind}: ${d.summary}`, 120))
    .filter(Boolean);
  const repeatedBlockers = session.eventDeltas
    .filter(d => d.kind === 'no_progress' || d.kind === 'dismissed' || d.kind === 'blocked')
    .map(d => d.summary);
  const rhythm = `上代（第 ${session.generation} 代）唤醒 ${session.wakeCount} 次`;
  return sanitizeHandoffBrief(
    {
      activeHypotheses: prior?.activeHypotheses ?? [],
      openThreads: [...deltaThreads, ...(prior?.openThreads ?? [])],
      sessionRhythm: prior?.sessionRhythm || rhythm,
      doNotRepeat: [...(prior?.doNotRepeat ?? []), ...repeatedBlockers],
    },
    nextGen,
  );
}

export function buildImmutablePrefix(input: Readonly<{
  generation: number;
  baselineSnapshot: string;
  handoffBrief?: OrchestratorHandoffBrief;
}>): string {
  const baseline = cleanLine(input.baselineSnapshot, 1_200) || 'empty-baseline';
  const lines = [`<session-baseline generation="${input.generation}">${baseline}</session-baseline>`];
  if (input.handoffBrief) {
    lines.push(`<handoff-brief>${JSON.stringify(input.handoffBrief)}</handoff-brief>`);
  }
  return lines.join('\n');
}

export function formatEventDeltaTag(delta: OrchestratorEventDelta): string {
  const kind = cleanLine(delta.kind, 48) || 'event';
  const summary = cleanLine(delta.summary, 240);
  return `<event-delta at="${delta.atMs}" kind="${kind}">${summary}</event-delta>`;
}

export function formatSessionWorkingPrompt(session: OrchestratorSessionRecord): string {
  if (!session.eventDeltas.length) return session.immutablePrefix;
  const deltaTags = session.eventDeltas.map(formatEventDeltaTag).join('\n');
  return `${session.immutablePrefix}\n${deltaTags}`;
}

export function evaluateSessionRotation(
  session: OrchestratorSessionRecord,
  ctx: SessionEvaluationContext,
): SessionRotationDecision {
  // Security & privacy hard resets always take precedence over normal rotations.
  if (ctx.carePaused) {
    return { rotate: true, reason: 'care_pause', hardReset: true };
  }
  if (ctx.authChangedTick !== session.authChangedTick) {
    return { rotate: true, reason: 'auth_changed', hardReset: true };
  }
  if (ctx.goalDigest !== session.goalDigest || ctx.directiveDigest !== session.directiveDigest) {
    return { rotate: true, reason: 'goal_or_directive_changed', hardReset: true };
  }
  if (ctx.providerKey !== session.providerKey) {
    return { rotate: true, reason: 'model_changed', hardReset: true };
  }

  // Normal lease-bounded rotations (Distill-Before-Rotate).
  if (session.wakeCount >= MAX_SESSION_WAKES) {
    return { rotate: true, reason: 'wake_cap', hardReset: false };
  }
  if (ctx.nowMs - session.startedAtMs >= MAX_SESSION_AGE_MS) {
    return { rotate: true, reason: 'age_expired', hardReset: false };
  }
  if (ctx.nowMs - session.lastWakeAtMs >= IDLE_ROTATE_TTL_MS) {
    return { rotate: true, reason: 'idle_expired', hardReset: false };
  }
  const limit = ctx.contextWindowLimit ?? session.contextWindowLimit;
  if (limit > 0 && session.estimatedTokens >= Math.floor(limit * CONTEXT_ROTATE_RATIO)) {
    return { rotate: true, reason: 'context_ceiling', hardReset: false };
  }
  return { rotate: false };
}

export function createInitialOrchestratorSession(
  env: SessionEvaluationContext,
  baselineSnapshot: string,
): OrchestratorSessionRecord {
  const limit = env.contextWindowLimit ?? DEFAULT_CONTEXT_WINDOW_LIMIT;
  const paused = env.carePaused;
  const immutablePrefix = paused
    ? ''
    : buildImmutablePrefix({ generation: 1, baselineSnapshot });
  return {
    generation: 1,
    sessionId: newUlid(),
    status: paused ? 'paused' : 'active',
    startedAtMs: env.nowMs,
    lastWakeAtMs: env.nowMs,
    wakeCount: 0,
    estimatedTokens: paused ? 0 : estimateTextTokens(immutablePrefix),
    contextWindowLimit: limit,
    authChangedTick: env.authChangedTick,
    providerKey: env.providerKey,
    goalDigest: env.goalDigest,
    directiveDigest: env.directiveDigest,
    immutablePrefix,
    eventDeltas: [],
    recentRotations: [],
  };
}

export async function rotateOrResetSession(
  session: OrchestratorSessionRecord,
  decision: Extract<SessionRotationDecision, { rotate: true }>,
  ctx: SessionEvaluationContext,
  baselineSnapshot: string,
  distill?: SessionHandoffDistiller,
  signal?: AbortSignal,
): Promise<OrchestratorSessionRecord> {
  const nextGen = session.generation + 1;
  const limit = ctx.contextWindowLimit ?? session.contextWindowLimit;
  const rotationEntry: OrchestratorRotationRecord = {
    fromGen: session.generation,
    toGen: nextGen,
    reason: decision.reason,
    atMs: ctx.nowMs,
    hardReset: decision.hardReset,
  };
  const recentRotations = [...session.recentRotations, rotationEntry].slice(-MAX_RECENT_ROTATIONS);

  if (decision.hardReset) {
    const paused = decision.reason === 'care_pause';
    const immutablePrefix = paused
      ? ''
      : buildImmutablePrefix({ generation: nextGen, baselineSnapshot });
    return {
      generation: nextGen,
      sessionId: newUlid(),
      status: paused ? 'paused' : 'active',
      startedAtMs: ctx.nowMs,
      lastWakeAtMs: ctx.nowMs,
      wakeCount: 0,
      estimatedTokens: paused ? 0 : estimateTextTokens(immutablePrefix),
      contextWindowLimit: limit,
      authChangedTick: ctx.authChangedTick,
      providerKey: ctx.providerKey,
      goalDigest: ctx.goalDigest,
      directiveDigest: ctx.directiveDigest,
      immutablePrefix,
      eventDeltas: [],
      recentRotations,
    };
  }

  let distilled: OrchestratorHandoffBrief | null | undefined;
  if (distill && !signal?.aborted) {
    try {
      distilled = await distill(session, nextGen, signal);
    } catch {
      distilled = undefined;
    }
  }
  const handoffBrief = distilled
    ? sanitizeHandoffBrief(distilled, nextGen)
    : deterministicDistillHandoff(session, nextGen);
  const immutablePrefix = buildImmutablePrefix({
    generation: nextGen,
    baselineSnapshot,
    handoffBrief,
  });

  return {
    generation: nextGen,
    sessionId: newUlid(),
    status: 'active',
    startedAtMs: ctx.nowMs,
    lastWakeAtMs: ctx.nowMs,
    wakeCount: 0,
    estimatedTokens: estimateTextTokens(immutablePrefix),
    contextWindowLimit: limit,
    authChangedTick: ctx.authChangedTick,
    providerKey: ctx.providerKey,
    goalDigest: ctx.goalDigest,
    directiveDigest: ctx.directiveDigest,
    immutablePrefix,
    eventDeltas: [],
    handoffBrief,
    recentRotations,
  };
}

export function appendEventDelta(
  session: OrchestratorSessionRecord,
  delta: OrchestratorEventDelta,
  addedTokens?: number,
): OrchestratorSessionRecord {
  const cleanDelta: OrchestratorEventDelta = {
    atMs: delta.atMs,
    kind: cleanLine(delta.kind, 48) || 'event',
    summary: cleanLine(delta.summary, 240),
  };
  const nextDeltas =
    session.eventDeltas.length < MAX_SESSION_WAKES
      ? [...session.eventDeltas, cleanDelta]
      : [...session.eventDeltas.slice(1), cleanDelta];
  const deltaTokens =
    addedTokens !== undefined && Number.isFinite(addedTokens) && addedTokens >= 0
      ? Math.trunc(addedTokens)
      : estimateTextTokens(formatEventDeltaTag(cleanDelta));
  return {
    ...session,
    status: 'active',
    lastWakeAtMs: Math.max(session.lastWakeAtMs, cleanDelta.atMs),
    wakeCount: session.wakeCount + 1,
    estimatedTokens: session.estimatedTokens + deltaTokens,
    eventDeltas: nextDeltas,
  };
}

export function applySessionUpdates(
  session: OrchestratorSessionRecord,
  updates: OrchestratorSessionUpdates | undefined,
): OrchestratorSessionRecord {
  if (!updates || session.status === 'paused') return session;
  const prior = session.handoffBrief;
  const addedHypotheses: OrchestratorHypothesis[] = (updates.addHypotheses ?? []).map(h => ({
    id: h.id,
    text: h.text,
    bornGen: session.generation,
    verifyBy: h.verifyBy,
  }));
  const rhythm = updates.sessionRhythm ?? prior?.sessionRhythm;
  const mergedBrief = sanitizeHandoffBrief(
    {
      activeHypotheses: [...addedHypotheses, ...(prior?.activeHypotheses ?? [])],
      openThreads: [...(updates.openThreads ?? []), ...(prior?.openThreads ?? [])],
      ...(rhythm ? { sessionRhythm: rhythm } : {}),
      doNotRepeat: [...(updates.doNotRepeat ?? []), ...(prior?.doNotRepeat ?? [])],
    },
    session.generation,
  );
  return { ...session, handoffBrief: mergedBrief };
}

export function isCleanPausedSession(session: OrchestratorSessionRecord): boolean {
  return (
    session.status === 'paused' &&
    session.handoffBrief === undefined &&
    session.eventDeltas.length === 0 &&
    session.immutablePrefix === ''
  );
}

export function projectOrchestratorSessionView(
  record: OrchestratorSessionRecord,
  input: Readonly<{
    nowMs: number;
    carePaused: boolean;
    authChangedTick: number;
    researchDisabled?: boolean;
  }>,
): OrchestratorSessionActivityView {
  const authDrifted = input.authChangedTick !== record.authChangedTick;
  const redacted =
    input.carePaused || record.status === 'paused' || authDrifted || input.researchDisabled === true;
  const contextCeilingPercent = Math.round(CONTEXT_ROTATE_RATIO * 100);
  const recentRotations = [...record.recentRotations].reverse();

  if (redacted) {
    return {
      generation: record.generation,
      status: 'paused',
      wakeCount: record.wakeCount,
      maxWakes: MAX_SESSION_WAKES,
      startedAtMs: record.startedAtMs,
      lastWakeAtMs: record.lastWakeAtMs,
      maxAgeMs: MAX_SESSION_AGE_MS,
      idleTtlMs: IDLE_ROTATE_TTL_MS,
      contextPercent: 0,
      contextCeilingPercent,
      activeHypotheses: [],
      openThreads: [],
      recentRotations,
    };
  }

  const idleElapsed = Math.max(0, input.nowMs - record.lastWakeAtMs);
  const derivedStatus: OrchestratorSessionStatus =
    record.status === 'rotated'
      ? 'rotated'
      : idleElapsed >= IDLE_ROTATE_TTL_MS
        ? 'idle'
        : record.status;
  const contextPercent =
    record.contextWindowLimit > 0
      ? Math.min(100, Math.max(0, Math.round((record.estimatedTokens / record.contextWindowLimit) * 100)))
      : 0;
  const surviving = gcHypotheses(record.handoffBrief?.activeHypotheses ?? [], record.generation);
  const activeHypotheses: OrchestratorSessionHypothesisView[] = surviving.map(h => ({
    id: h.id,
    text: h.text,
    bornGen: h.bornGen,
    remainingGens: Math.max(0, HYPOTHESIS_MAX_GEN_AGE - (record.generation - h.bornGen)),
  }));

  return {
    generation: record.generation,
    status: derivedStatus,
    wakeCount: record.wakeCount,
    maxWakes: MAX_SESSION_WAKES,
    startedAtMs: record.startedAtMs,
    lastWakeAtMs: record.lastWakeAtMs,
    maxAgeMs: MAX_SESSION_AGE_MS,
    idleTtlMs: IDLE_ROTATE_TTL_MS,
    contextPercent,
    contextCeilingPercent,
    activeHypotheses,
    openThreads: record.handoffBrief?.openThreads ?? [],
    recentRotations,
  };
}

export async function readOrchestratorSession(
  tx: ReadTransaction,
  stepKey = ORCHESTRATOR_SESSION_STEP_KEY,
): Promise<OrchestratorSessionRecord | undefined> {
  const [row] = await listEffectRows(tx, {
    ownerId: ORCHESTRATOR_SESSION_LEDGER_OWNER,
    label: ORCHESTRATOR_SESSION_LEDGER_LABEL,
    stepKey,
    limit: 1,
  });
  if (!row) return undefined;
  const rec = unwrapLedgerRecord<OrchestratorSessionRecord>(row.result);
  if (!rec || !Number.isSafeInteger(rec.generation) || typeof rec.sessionId !== 'string') {
    return undefined;
  }
  return rec;
}

export async function writeOrchestratorSession(
  tx: DbTransaction,
  tick: Tick,
  record: OrchestratorSessionRecord,
  stepKey = ORCHESTRATOR_SESSION_STEP_KEY,
): Promise<void> {
  await upsertLedgerEffect(
    tx,
    tick,
    ORCHESTRATOR_SESSION_LEDGER_OWNER,
    ORCHESTRATOR_SESSION_LEDGER_LABEL,
    stepKey,
    record as unknown as JsonObject,
  );
}

export async function readSessionEnvironmentSnapshot(
  tx: ReadTransaction,
  nowMs: number,
  opts?: Readonly<{ providerKey?: string; contextWindowLimit?: number }>,
): Promise<Readonly<{ env: SessionEvaluationContext; baselineSnapshot: string }>> {
  const [authTick, careStatus, goals, directives, campaign] = await Promise.all([
    readAuthChangedTick(tx),
    readCarePauseStatus(tx, nowMs),
    readObjectCatalog(tx, {
      types: [goalFact.type, 'plan.goal'],
      purpose: 'storage',
      excludeHeld: true,
      order: 'changed_desc',
      limit: 8,
    }),
    readObjectCatalog(tx, {
      types: [standingDirectiveType],
      purpose: RESEARCH_PURPOSE,
      excludeHeld: true,
      order: 'changed_desc',
      limit: 32,
    }),
    readCampaignDigest(tx, nowMs),
  ]);

  const goalParts = goals.map(row => {
    const d = isPlainRecord(row.data) ? row.data : {};
    return `${row.id}:${row.currentRev}:${String(d.status ?? '')}:${cleanLine(String(d.text ?? ''), 80)}`;
  });
  const directiveParts = directives.map(row => {
    const d = isPlainRecord(row.data) ? row.data : {};
    return `${row.id}:${row.currentRev}:${String(d.status ?? '')}`;
  });
  const goalDigest = shortDigest(goalParts);
  const directiveDigest = shortDigest(directiveParts);
  const providerKey = opts?.providerKey?.trim() || 'default';
  const contextWindowLimit = opts?.contextWindowLimit ?? DEFAULT_CONTEXT_WINDOW_LIMIT;
  const env: SessionEvaluationContext = {
    nowMs,
    authChangedTick: parseAuthTickNumber(authTick),
    carePaused: careStatus.active,
    providerKey,
    goalDigest,
    directiveDigest,
    contextWindowLimit,
  };
  const baselineSnapshot = careStatus.active
    ? ''
    : JSON.stringify({
        goals: goals.length,
        directives: directives.length,
        ...(campaign ? { phase: campaign.phase, calmShield: campaign.calmShield } : {}),
        goalDigest,
        directiveDigest,
      });
  return { env, baselineSnapshot };
}

export async function readOrchestratorSessionView(
  tx: ReadTransaction,
  nowMs: number,
  stepKey = ORCHESTRATOR_SESSION_STEP_KEY,
): Promise<OrchestratorSessionActivityView | undefined> {
  const record = await readOrchestratorSession(tx, stepKey);
  if (!record) return undefined;
  const [careStatus, authTick, settings] = await Promise.all([
    readCarePauseStatus(tx, nowMs),
    readAuthChangedTick(tx),
    currentResearchSettings(tx),
  ]);
  return projectOrchestratorSessionView(record, {
    nowMs,
    carePaused: careStatus.active,
    authChangedTick: parseAuthTickNumber(authTick),
    researchDisabled: settings?.enabled === false,
  });
}

export async function advanceOrchestratorSession(input: Readonly<{
  existing: OrchestratorSessionRecord | undefined;
  env: SessionEvaluationContext;
  baselineSnapshot: string;
  delta: OrchestratorEventDelta;
  distill?: SessionHandoffDistiller;
  signal?: AbortSignal;
}>): Promise<Readonly<{
  session: OrchestratorSessionRecord;
  rotatedReason?: RotationReason;
  hardReset?: boolean;
}>> {
  const { existing, env, baselineSnapshot, delta, distill, signal } = input;
  let base: OrchestratorSessionRecord;
  let rotatedReason: RotationReason | undefined;
  let hardReset: boolean | undefined;

  if (!existing) {
    base = createInitialOrchestratorSession(env, baselineSnapshot);
  } else {
    const decision = evaluateSessionRotation(existing, env);
    if (decision.rotate) {
      base = await rotateOrResetSession(
        existing,
        decision,
        env,
        baselineSnapshot,
        distill,
        signal,
      );
      rotatedReason = decision.reason;
      hardReset = decision.hardReset;
    } else if (existing.status === 'paused') {
      // Cleanly reactivate after a care-pause window ends without restoring wiped context.
      const prefix = buildImmutablePrefix({ generation: existing.generation, baselineSnapshot });
      base = {
        ...existing,
        status: 'active',
        startedAtMs: env.nowMs,
        lastWakeAtMs: env.nowMs,
        wakeCount: 0,
        estimatedTokens: estimateTextTokens(prefix),
        immutablePrefix: prefix,
        eventDeltas: [],
      };
    } else {
      base = existing;
    }
  }

  const session = base.status === 'paused' ? base : appendEventDelta(base, delta);
  return {
    session,
    ...(rotatedReason !== undefined ? { rotatedReason } : {}),
    ...(hardReset !== undefined ? { hardReset } : {}),
  };
}

export async function resetOrchestratorSessionForCarePause(
  tx: DbTransaction,
  tick: Tick,
  nowMs: number,
  stepKey = ORCHESTRATOR_SESSION_STEP_KEY,
): Promise<OrchestratorSessionRecord | undefined> {
  const existing = await readOrchestratorSession(tx, stepKey);
  if (!existing || isCleanPausedSession(existing)) return existing;
  const { env } = await readSessionEnvironmentSnapshot(tx, nowMs, {
    providerKey: existing.providerKey,
    contextWindowLimit: existing.contextWindowLimit,
  });
  const reset = await rotateOrResetSession(
    existing,
    { rotate: true, reason: 'care_pause', hardReset: true },
    { ...env, carePaused: true },
    '',
  );
  await writeOrchestratorSession(tx, tick, reset, stepKey);
  return reset;
}

