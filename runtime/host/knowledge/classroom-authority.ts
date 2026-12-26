import * as k from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { evaluateCrisisSupport } from '@mangekyo/teaching/crisis-support';
import { day1Classrooms, isIntroLesson } from '@mangekyo/module-activity/views/classroom';
import { readClassroomCarePause } from '@mangekyo/module-activity/views/classroom-care-pause';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { firstLessonReview } from '@mangekyo/module-plan/views/today-extras';
import * as cls from '@mangekyo/module-activity/views/classroom-values';
import * as hc from '../core/index.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';
import { teachingResultAuthority } from './source-read.ts';

type StudyTurnData = ReturnType<typeof studyTurn>;
export const unavailable = () => new hc.RequestError(404, '这次课堂不可读。');
export const unconfirmedLesson = () =>
  new hc.RequestError(503, '暂时无法核对课堂依据，请稍后核对材料后重试。', 'external_source_unconfirmed');
export const readTurn = async (tx: k.ReadTransaction, id: k.FactId) =>
  studyTurn((await hc.teachingRead(tx).fact(id, { mode: 'following' })).value);

async function checkTurnAuthority(
  tx: k.ReadTransaction, turnId: k.FactId, turn: StudyTurnData, manifest: unknown, check: k.ExternalSourceCheck, archived = false,
) {
  if (!archived) return (await teachingResultAuthority(tx, turnId, turn, manifest, hc.workspaceGrantChecker(tx), check)).state;
  try {
    const parsed = k.parseManifest(manifest);
    if (
      parsed.purpose !== hc.purpose || (await k.revalidateManifest(tx, parsed)).kind !== 'valid' ||
      !(await hc.teachingTurnAllowed(tx, turn, async () => true))
    )
      return 'withdrawn' as const;
    const recipientId =
      turn.providerId && turn.protocol && turn.workspaceRevision ? hc.modelRecipientId(turn, turn.workspaceRevision) : undefined;
    const witnesses = await hc.savedExternalSourceWitnesses(tx, parsed.inputs);
    await hc.externalSourceSendBasis(tx, witnesses, hc.externalSourceRecipient(recipientId), check);
    return 'authorized' as const;
  } catch (error) {
    return k.isExternalSourceUnconfirmed(error) ? ('unconfirmed' as const) : ('withdrawn' as const);
  }
}

export const settledStartFailure = (state?: Awaited<ReturnType<typeof k.listSlotStates>>[number]) =>
  state?.pending === 'none' && !state.currentId && (state.lastError as { status?: string } | null)?.status === 'failed';

export async function authorizedReply(
  tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck, pinned?: k.DerivationId, archived = false,
) {
  const [[state], row] = await Promise.all([
    k.listSlotStates(tx, { slotTypes: [hc.slotType], slotKey: id, limit: 1 }),
    k.readEffectiveDerivation(tx, { slotType: hc.slotType, slotKey: id, ...(pinned ? { id: pinned } : { requireCurrent: true }) }),
  ]);
  if (!row?.value) {
    const settled = state?.pending === 'none';
    const failed = settledStartFailure(state);
    return {
      status: settled && (state.lastError || state.lastId) ? 'failed' as const : 'pending' as const,
      hasSlot: Boolean(state), failed,
    };
  }
  const authority = await checkTurnAuthority(tx, id, await readTurn(tx, id), row.manifest, check, archived);
  if (authority === 'unconfirmed') throw unconfirmedLesson();
  if (authority !== 'authorized') throw unavailable();
  const val = row.value as {
    classroomPlan?: readonly string[]; classroomHandout?: { blocks?: readonly unknown[] }; carePause?: unknown;
  };
  return {
    status: 'ready' as const, steps: val.classroomPlan, derivationId: k.derivationId(row.id),
    carePause: Boolean(val.carePause),
    handoutBlocks: Array.isArray(val.classroomHandout?.blocks) ? val.classroomHandout.blocks : undefined,
  };
}

export async function authorizedOrigin(tx: k.ReadTransaction, state: cls.Classroom, check: k.ExternalSourceCheck) {
  const archived = state.status === 'archived';
  const origin = await readTurn(tx, state.sessionId);
  if (!origin.classroom || (!archived && !(await hc.workspaceGrantChecker(tx)(origin)))) throw unavailable();
  for (const plan of state.plans)
    if ((await authorizedReply(tx, plan.turnId, check, plan.derivationId, archived)).status !== 'ready') throw unavailable();
  if (!origin.currentObject) return { origin };
  if (!origin.workspaceRevision || !origin.providerId || !origin.protocol) throw unavailable();
  try {
    const recipient = hc.externalSourceRecipient(hc.modelRecipientId(origin, origin.workspaceRevision));
    const receipt = state.handout?.reading;
    const opened = await readCurrentLearningObject(tx, origin.currentObject, recipient, undefined, hc.purpose,
      receipt ? { receipt } : undefined);
    if (!opened || opened.basisDigest !== origin.currentObject.basisDigest) throw unavailable();
    await hc.externalSourceSendBasis(tx, opened.basis, recipient, check);
    const { title, content, truncated } = opened.view;
    const parts = opened.reading?.parts;
    const rendered = parts?.map((part, i) =>
      (i > 0 && parts[i - 1]!.end < part.start ? '\n[…]\n' : '') + part.text).join('');
    return { origin, materialBasis: opened.basis, material: {
      title, content: rendered ?? content, truncated, rev: origin.currentObject.rev,
      ...(parts && receipt && { parts, quote: receipt.quote, totalChars: receipt.totalChars }),
    } };
  } catch (error) {
    if (k.isExternalSourceUnconfirmed(error)) throw unconfirmedLesson();
    if (k.isFactUnavailable(error)) throw unavailable();
    throw error;
  }
}

export async function readFirstLessonReview(
  tx: k.ReadTransaction, check: k.ExternalSourceCheck, day: string, timeZone: string,
) {
  for (const id of await day1Classrooms(tx)) {
    try {
      const fact = await hc.teachingRead(tx).fact(id, { mode: 'following' });
      if (isCuriosityIsolated(fact)) continue;
      const state = cls.classroomFact(fact.value);
      if (!isIntroLesson(state) || state.status === 'active' || !state.finishedAt || !state.handout) continue;
      const review = firstLessonReview(day, timeZone, { id, topic: state.topic, finishedAt: state.finishedAt });
      if (!review || evaluateCrisisSupport(state.topic)) continue;
      await authorizedOrigin(tx, state, check);
      const { rows: [pause] } = await readClassroomCarePause(tx, hc.slotType, state.sessionId);
      if (!pause?.any) return review;
    } catch (error) {
      if (k.isFactUnavailable(error) || (error instanceof hc.RequestError && [404, 503].includes(error.status))) continue;
      throw error;
    }
  }
  return null;
}
