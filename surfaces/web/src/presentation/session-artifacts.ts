import {
  isRecord,
  type Answer, type ArtifactAction, type Interaction, type InteractiveArtifact } from '@mangekyo/contracts/presentation';
import { compileArtifact, type ArtifactIntentV1, type HostStateV1 } from '../../../shared/presentation/index.ts';
import { apiPost, sessionPath, type Session } from '../api.ts';
import { unresolved, type PartialMountPermissions } from './mount-coverage.ts';
import { decodeAssessment, sameAssessment, type ArtifactAssessment } from './artifact-assessment.ts';
import type { CalcArtifactBinding, CalcBindingsFreezeVerification } from './CalcBindingBadge.tsx';

export interface ArtifactSnapshotV1 {
  version: 1; sessionId: string; turnId: string; mountId: string; viewSeq: number; stateRev: number;
  view: InteractiveArtifact;
  bridgeState?: Readonly<Record<string, unknown>> | undefined;
  hostState?: HostStateV1 | undefined;
  unavailable: Record<string, string>;
  saved: Pick<ArtifactAction, 'answers' | 'trace'>[];
  commandId: string | null; submitted: boolean; assessment?: ArtifactAssessment;
  predicting: boolean; prediction: { id: string; answer: { kind: 'text'; text: string } } | null;
  calcBindings?: readonly CalcArtifactBinding[]; calcVerification?: CalcBindingsFreezeVerification;
  calcSnapshots?: Readonly<Record<string, unknown>> | undefined;
}
export type { ArtifactIntentV1 };
export interface MountedSession extends Session {
  mounts: ArtifactSnapshotV1[]; withdrawn: ReadonlySet<string>; uncertain: ReadonlySet<string>;
}

const MOUNT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const isAnswer = (v: unknown): v is Answer =>
  isRecord(v) && (
    (v.kind === 'text' && typeof v.text === 'string') ||
    (v.kind === 'quantity' && typeof v.value === 'number' && typeof v.unit === 'string') ||
    (v.kind === 'selection' && Array.isArray(v.ids) && v.ids.every(id => typeof id === 'string'))
  );

const isStep = (v: unknown): v is Interaction =>
  isRecord(v) && typeof v.nodeId === 'string' && (
    (v.kind === 'adjust' && typeof v.value === 'number' && typeof v.unit === 'string' && (v.objectId === undefined || typeof v.objectId === 'string')) ||
    (v.kind === 'toggle' && typeof v.objectId === 'string' && typeof v.selected === 'boolean')
  );

const isValidEdit = (edit: unknown): edit is Pick<ArtifactAction, 'answers' | 'trace'> =>
  isRecord(edit) && isRecord(edit.answers) && Object.values(edit.answers).every(isAnswer) &&
  isRecord(edit.trace) && counter(edit.trace.omitted) && Array.isArray(edit.trace.steps) &&
  edit.trace.steps.length <= 128 && edit.trace.steps.every(isStep);

const isValidPrediction = (v: unknown): v is ArtifactSnapshotV1['prediction'] =>
  v === null || (isRecord(v) && typeof v.id === 'string' && isRecord(v.answer) && v.answer.kind === 'text' && typeof v.answer.text === 'string');

const isValidHostState = (v: unknown): v is HostStateV1 | undefined =>
  v === undefined || (isRecord(v) && v.version === 1 && isRecord(v.inputs) && isRecord(v.logic));

function decode(input: unknown, sessionId: string, turnId: string): ArtifactSnapshotV1 | undefined {
  if (
    !isRecord(input) || input.version !== 1 || input.sessionId !== sessionId || input.turnId !== turnId ||
    typeof input.mountId !== 'string' || !MOUNT_ID_RE.test(input.mountId) ||
    !counter(input.viewSeq) || !counter(input.stateRev)
  ) return;
  const result = compileArtifact(input.view);
  if (!result.ok) return;
  const { saved, prediction, commandId, submitted, predicting, unavailable, hostState } = input;
  if (
    typeof submitted !== 'boolean' || typeof predicting !== 'boolean' ||
    (commandId !== null && typeof commandId !== 'string') ||
    !Array.isArray(saved) || saved.length > 128 || !saved.every(isValidEdit) ||
    !isRecord(unavailable) || !Object.values(unavailable).every(r => typeof r === 'string') ||
    !isValidPrediction(prediction) || !isValidHostState(hostState)
  ) return;
  const assessment = submitted ? decodeAssessment(input.assessment) : undefined;
  return {
    version: 1, sessionId, turnId, mountId: input.mountId, stateRev: input.stateRev, viewSeq: input.viewSeq,
    view: result.view, submitted, predicting, commandId, saved, prediction, hostState,
    unavailable: unavailable as Record<string, string>,
    ...(assessment && { assessment }),
    ...(isRecord(input.bridgeState) ? { bridgeState: input.bridgeState } : {}),
    ...(isRecord(input.calcSnapshots) ? { calcSnapshots: input.calcSnapshots } : {}),
    ...(Array.isArray(input.calcBindings) ? { calcBindings: input.calcBindings as readonly CalcArtifactBinding[] } : {}),
    ...(isRecord(input.calcVerification) && Array.isArray(input.calcVerification.entries)
      ? { calcVerification: input.calcVerification as CalcBindingsFreezeVerification } : {}),
  };
}

function accept(mounts: ArtifactSnapshotV1[], withdrawn: ReadonlySet<string>, snapshot: ArtifactSnapshotV1, fromRead = false) {
  if (withdrawn.has(snapshot.mountId)) return mounts;
  const old = mounts.find(m => m.mountId === snapshot.mountId);
  if (!old) return [...mounts, snapshot];
  if (old.turnId !== snapshot.turnId || snapshot.viewSeq < old.viewSeq || snapshot.stateRev < old.stateRev) return mounts;
  if (snapshot.viewSeq === old.viewSeq) {
    const next = snapshot.assessment;
    if (
      snapshot.stateRev !== old.stateRev || !old.assessment || !next || !sameAssessment(old.assessment, next) ||
      next.state === 'queued' || (!fromRead && old.assessment.state !== 'queued')
    ) return mounts;
    snapshot = { ...old, assessment: next };
  } else if (
    old.assessment && snapshot.assessment && sameAssessment(old.assessment, snapshot.assessment) &&
    old.assessment.state !== 'queued' && snapshot.assessment.state === 'queued'
  ) {
    snapshot = { ...snapshot, assessment: old.assessment };
  }
  return mounts.map(m => (m === old ? snapshot : m));
}

function orderTurnMounts(mounts: ArtifactSnapshotV1[], turnId: string, order: ReadonlyMap<string, number>) {
  const turnMounts = mounts.filter(m => m.turnId === turnId);
  turnMounts.sort((a, b) => (order.get(a.mountId) ?? Infinity) - (order.get(b.mountId) ?? Infinity));
  return [...mounts.filter(m => m.turnId !== turnId), ...turnMounts];
}

function dropOrMarkUncertain(id: string, frame: PartialMountPermissions, covered: ReadonlySet<string>, withdrawn: Set<string>, uncertain: Set<string>,
) {
  if (unresolved(frame, id, covered)) {
    uncertain.add(id);
    return true;
  }
  withdrawn.add(id);
  uncertain.delete(id);
  return false;
}

export function authorizeMounts(session: MountedSession, turnId: string, ids: ReadonlyMap<string, number>, frame: PartialMountPermissions, covered: ReadonlySet<string>,
): MountedSession {
  const withdrawn = new Set(session.withdrawn);
  const uncertain = new Set(session.uncertain);
  const kept = session.mounts.filter(
    m =>
    m.turnId !== turnId || ids.has(m.mountId) || dropOrMarkUncertain(m.mountId, frame, covered, withdrawn, uncertain),
  );
  return { ...session, mounts: orderTurnMounts(kept, turnId, ids), withdrawn, uncertain };
}

export function streamSnapshot(previous: MountedSession | undefined, input: unknown, order?: ReadonlyMap<string, number>) {
  if (!previous || previous.status !== 'pending' || !previous.currentTurnId) return previous;
  const next = decode(input, previous.id, previous.currentTurnId);
  if (!next || previous.uncertain.has(next.mountId) || (order && !order.has(next.mountId))) return previous;
  const mounts = accept(previous.mounts, previous.withdrawn, next);
  return mounts === previous.mounts ? previous : { ...previous, mounts };
}

export function readSession(current: Session, previous?: MountedSession, atRequest?: MountedSession, covered: ReadonlySet<string> = new Set(),
): MountedSession {
  const same = previous?.id === current.id ? previous : undefined;
  const authorized = new Set(current.turns.map(t => t.turnId));
  if (current.currentTurnId && current.status === 'pending') authorized.add(current.currentTurnId);
  let mounts = (same?.mounts ?? []).filter(m => authorized.has(m.turnId));
  const withdrawn = new Set(same?.withdrawn);
  const uncertain = new Set(same?.uncertain);

  function read(turnId: string, list: unknown) {
    if (!Array.isArray(list)) return;
    const incoming = list.map(item => decode(item, current.id, turnId)).filter((s): s is ArtifactSnapshotV1 => Boolean(s));
    const order = new Map(incoming.map((s, i) => [s.mountId, i]));
    mounts = mounts.filter(
      m =>
      m.turnId !== turnId || order.has(m.mountId) ||
      (atRequest !== undefined && (!atRequest.mounts.includes(m) || (uncertain.has(m.mountId) && !atRequest.uncertain.has(m.mountId)))) ||
      dropOrMarkUncertain(m.mountId, current, covered, withdrawn, uncertain),
    );
    for (const snapshot of incoming) if (!uncertain.has(snapshot.mountId)) mounts = accept(mounts, withdrawn, snapshot, true);
    mounts = orderTurnMounts(mounts, turnId, order);
  }

  for (const turn of current.turns) if (turn.turnId) read(turn.turnId, turn.artifacts);
  if (current.status === 'pending' && current.currentTurnId) read(current.currentTurnId, current.artifacts);
  return { ...current, mounts, withdrawn, uncertain };
}

export function refreshDraftBases(latest: MountedSession, prior: MountedSession, ids: string[], read: MountedSession, confirmed: ReadonlySet<string>,
): MountedSession {
  let mounts = latest.mounts;
  const withdrawn = new Set(latest.withdrawn);
  const uncertain = new Set(latest.uncertain);
  const covered = new Set(ids);
  for (const id of ids) {
    const base = prior.mounts.find(m => m.mountId === id);
    if (withdrawn.has(id) || latest.mounts.find(m => m.mountId === id) !== base || prior.uncertain.has(id) !== latest.uncertain.has(id)) continue;
    const current = read.mounts.find(m => m.mountId === id);
    if (!current) {
      if (!dropOrMarkUncertain(id, read, covered, withdrawn, uncertain)) mounts = mounts.filter(m => m !== base);
      continue;
    }
    if (!confirmed.has(id)) continue;
    if (base && (current.turnId !== base.turnId || current.stateRev < base.stateRev || current.viewSeq < base.viewSeq)) {
      throw new Error('Stale artifact checkpoint');
    }
    uncertain.delete(id);
    if (!base) mounts = accept(mounts, withdrawn, current);
    else if (
      current.stateRev !== base.stateRev || current.viewSeq !== base.viewSeq ||
      current.view.id !== base.view.id || current.view.revision !== base.view.revision ||
      current.predicting !== base.predicting || current.submitted !== base.submitted
    ) mounts = mounts.map(m => (m === base ? current : m));
  }
  return { ...latest, mounts, withdrawn, uncertain };
}

export async function sendIntent(snapshot: ArtifactSnapshotV1, intent: ArtifactIntentV1) {
  const result = await apiPost<unknown>(`${sessionPath(snapshot.sessionId)}/artifact-actions`, intent);
  const receipt = isRecord(result) ? result.receipt : null;
  if (
    !isRecord(result) || !isRecord(receipt) ||
    receipt.requestId !== intent.requestId || receipt.mountId !== intent.mountId ||
    receipt.state !== 'done' || !Array.isArray(receipt.wrote) || !receipt.wrote.length ||
    typeof receipt.commandId !== 'string' || receipt.status !== 'accepted'
  ) throw new Error('missing receipt');
  return { snapshot: result.snapshot };
}

export function receiptSnapshot(previous: MountedSession | undefined, sent: ArtifactSnapshotV1, input: unknown) {
  if (
    !previous || previous.id !== sent.sessionId || previous.uncertain.has(sent.mountId) ||
    !previous.mounts.some(m => m.turnId === sent.turnId && m.mountId === sent.mountId) ||
    !isRecord(input) || input.mountId !== sent.mountId
  ) return previous;
  const next = decode(input, sent.sessionId, sent.turnId);
  return next ? { ...previous, mounts: accept(previous.mounts, previous.withdrawn, next) } : previous;
}
