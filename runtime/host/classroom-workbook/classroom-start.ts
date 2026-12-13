import { isDeepStrictEqual } from 'node:util';
import * as k from '@mangekyo/kernel/host-api';
import { isFirstClassroom } from '@mangekyo/module-activity/views/classroom';
import type * as cls from '@mangekyo/module-activity/views/classroom-values';
import * as hc from '../core/index.ts';
import { unavailable } from '../knowledge/classroom-authority.ts';
import { prepareClassroomHandout } from '../knowledge/classroom-prep.ts';
import { readCurrentLearningObject } from '../knowledge/current-learning-object.ts';

export const classroomCommandId = (requestId: string) => k.commandId(k.stableId('classroom-command', requestId));
const conflict = (message: string) => new hc.RequestError(409, message);

export async function classroomStartRoute(
  tx: k.DbTransaction, route: ReturnType<typeof cls.classroomRoute>, currentObject: ReturnType<typeof cls.classroomStart>['currentObject'],
) {
  const settings = currentObject ? await hc.loadSettings('companion') : (await hc.freezeProviderAccount(tx, 'companion')).settings;
  const account = hc.providerAccount(settings);
  const confirmed = account && route?.accountRevision === account.accountRevision;
  if (!hc.routeMatchesInput(route, settings) || (route?.accountRevision !== undefined && !confirmed))
    throw conflict('模型配置已变更，请重新确认。');
  const workspaceRevision = currentObject || confirmed ? await hc.workspaceRouteRevision(settings) : undefined;
  const recipient = workspaceRevision ? hc.modelRecipientId(settings, workspaceRevision) : undefined;
  const extra: Record<string, unknown> = {
    ...(workspaceRevision ? { workspaceRevision, memoryVersion: 1 } : {}),
    ...(account?.accountRevision ? { accountRevision: account.accountRevision, accountConfirmation: 1 } : {}),
  };
  if (!currentObject) return { settings, extra };
  if (!recipient || !confirmed) throw new hc.RequestError(403, '请确认模型账户与工作区教学授权。');
  const source = await readCurrentLearningObject(tx, currentObject, hc.externalSourceRecipient(recipient));
  if (!source) throw unavailable();
  extra.currentObject = { ...currentObject, basisDigest: source.basisDigest };
  return { settings, extra, source };
}

export async function classroomStudyPlan(tx: k.ReadTransaction, sessionId: k.FactId, start: ReturnType<typeof cls.classroomStart>) {
  if (start.studyMethodTemplateId === undefined) return;
  const plan = await hc.instantiateStudyMethodForClassroom(
    tx, hc.studyMethodTemplateOwnerId, start.studyMethodTemplateId,
    start.studyMethodTemplateVersion!, `classroom-${sessionId}`, new Date().toISOString(),
  );
  if (!plan) throw new hc.RequestError(404, '所选学法模板版本不可用。');
  return plan;
}

export async function prepareDirectLesson(
  db: k.Db, requestId: string, start: ReturnType<typeof cls.classroomStart>,
  route: ReturnType<typeof cls.classroomRoute>, signal?: AbortSignal,
  retry?: { id: k.FactId; expectedRev: k.Revision; state: cls.Classroom; basisDigest?: string },
) {
  const checkRevision = async (tx: k.ReadTransaction) => {
    if (!retry) return;
    const fact = await hc.teachingRead(tx).fact(retry.id, { mode: 'following' });
    if (fact.ref.rev !== retry.expectedRev) throw conflict('课堂已更新，请刷新。');
  };
  const snapshot = await hc.studioHost(db).lockedTx(async tx => {
    if (await k.readRecordedCommand(tx, classroomCommandId(requestId)) || (!retry && !await isFirstClassroom(tx))) return;
    await checkRevision(tx);
    const sessionId = k.factId(k.stableId('classroom-session', requestId));
    const plan = retry ? retry.state.studyMethodPlan : await classroomStudyPlan(tx, sessionId, start);
    const { settings, extra, source } = await classroomStartRoute(tx, route, start.currentObject);
    if (retry && retry.basisDigest !== source?.basisDigest) throw unavailable();
    const revision = await hc.workspaceRouteRevision(settings);
    const facts = new Map<number, k.FactSnapshot>();
    for (const w of source?.basis ?? []) {
      const fact = await hc.teachingRead(tx).fact(k.factId(w.id), { mode: 'pinned', rev: w.rev as k.Revision });
      facts.set(facts.size, fact);
    }
    return { settings, extra, source, facts, revision, plan };
  });
  if (!snapshot) return;
  const { settings, extra, source, facts, revision } = snapshot;
  const check = async (current: hc.Settings, meta: Record<string, unknown>) => {
    if (!hc.sameActiveProvider(settings, current) || !isDeepStrictEqual(extra, meta)
      || revision !== await hc.workspaceRouteRevision(current)) throw conflict('课堂材料或模型配置已变更，请重新确认。');
  };
  const currentLearningObject = source ? { title: source.view.title, content: source.view.content } : undefined;
  const conceptId = retry?.state.handout?.blocks.find(block => block.kind === 'explanation')?.conceptId;
  const input = {
    topic: start.topic, minutes: start.minutes, isDay1FirstLesson: !retry || retry.state.isDay1FirstLesson === true,
    ...(conceptId ? { conceptId } : {}),
    ...(start.rationale ? { rationale: start.rationale } : {}),
    ...(currentLearningObject ? { currentLearningObject } : {}),
    ...(snapshot.plan ? { studySteps: snapshot.plan.steps.map(step => step.title) } : {}),
  };
  const prepare = (id: string) => prepareClassroomHandout(input, {
    requestId: id, ...(signal ? { signal } : {}), loadProvider: async () => revision ? settings : null,
  });
  // Release the learner write lock before dispatch. Replays use the same confirmed effect.
  const maySend = hc.externalSourceRecipient(revision ? hc.modelRecipientId(settings, revision) : undefined);
  const lesson = revision ? await hc.runConfirmedEndpointEffect(db, {
    scope: retry ? 'classroom-reprepare' : 'classroom-start', requestId, signal, facts, purpose: hc.purpose, missing: unavailable,
    maySend,
    input: { start, route: route ?? null, revision, extra } as k.Json,
    authorize: async tx => {
      await checkRevision(tx);
      await check(await hc.loadSettings('companion'), extra);
      if (start.currentObject) {
        const current = await readCurrentLearningObject(tx, start.currentObject, maySend);
        if (!current || current.basisDigest !== source?.basisDigest) throw unavailable();
      }
    },
  }, prepare) : await prepare(requestId);
  return { blocks: lesson.blocks, source: lesson.source, check };
}
