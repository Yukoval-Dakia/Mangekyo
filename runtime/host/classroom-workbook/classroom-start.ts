import * as k from '@mangekyo/kernel/host-api';
import {
  buildDegradedHandoutBlocks, firstLessonSettings, isFirstClassroom,
} from '@mangekyo/module-activity/views/classroom';
import type * as cls from '@mangekyo/module-activity/views/classroom-values';
import * as hc from '../core/index.ts';
import { allowedConcepts } from '../knowledge/classroom-concepts.ts';
import { unavailable } from '../knowledge/classroom-authority.ts';
import {
  assembleClassroomStartContext, prepareClassroomHandout, projectClassroomPrepContextReceipt,
  verifyClassroomStartContext, type ClassroomPrepContextReceipt,
} from '../knowledge/classroom-prep.ts';
import { readCurrentLearningObject } from '../knowledge/current-learning-object.ts';

export const classroomCommandId = (requestId: string) => k.commandId(k.stableId('classroom-command', requestId));
const conflict = (message: string) => new hc.RequestError(409, message);

type Start = ReturnType<typeof cls.classroomStart> & { conceptId?: string };
type Route = ReturnType<typeof cls.classroomRoute>;

export async function assertCurrentLessonSource(tx: k.ReadTransaction, currentObject: Start['currentObject']) {
  if (!currentObject) return;
  const latest = await hc.teachingRead(tx).fact(k.factId(currentObject.id), { mode: 'following' });
  if (latest.ref.rev !== currentObject.rev) throw unavailable();
}

async function classroomStartRoute(tx: k.ReadTransaction, route: Route, currentObject: Start['currentObject'], settings: hc.Settings) {
  const account = hc.providerAccount(settings);
  const confirmed = account && route?.accountRevision === account.accountRevision;
  if (!hc.routeMatchesInput(route, settings) || (route?.accountRevision !== undefined && !confirmed))
    throw conflict('模型配置已变更，请重新确认。');
  const revision = await hc.workspaceRouteRevision(settings);
  const workspaceRevision = currentObject || confirmed ? revision : undefined;
  const recipient = workspaceRevision ? hc.modelRecipientId(settings, workspaceRevision) : undefined;
  const learningTools = Boolean(workspaceRevision && confirmed);
  const extra: Record<string, unknown> = {
    ...(workspaceRevision ? { workspaceRevision, memoryVersion: 1 } : {}),
    ...(learningTools ? { learningToolsVersion: 1 } : {}),
    ...(account?.accountRevision ? { accountRevision: account.accountRevision, accountConfirmation: 1 } : {}),
  };
  if (!currentObject) return { revision, extra };
  if (!recipient || !confirmed) throw new hc.RequestError(403, '请确认模型账户与工作区教学授权。');
  await assertCurrentLessonSource(tx, currentObject);
  const maySend = hc.externalSourceRecipient(recipient);
  const source = await readCurrentLearningObject(tx, currentObject, maySend, undefined, hc.purpose, 'preview');
  if (!source?.view.content.trim()) throw unavailable();
  extra.currentObject = { ...currentObject, basisDigest: source.basisDigest };
  const resources = await hc.externalSourceSendBasis(tx, source.basis, maySend);
  return { revision, extra, source, resources };
}

async function classroomStudyPlan(tx: k.ReadTransaction, sessionId: k.FactId, start: Start) {
  if (start.studyMethodTemplateId === undefined) return;
  const plan = await hc.instantiateStudyMethodForClassroom(
    tx, hc.studyMethodTemplateOwnerId, start.studyMethodTemplateId,
    start.studyMethodTemplateVersion!, `classroom-${sessionId}`, new Date().toISOString(),
  );
  if (!plan) throw new hc.RequestError(404, '所选学法模板版本不可用。');
  return plan;
}

export async function resolveLesson(
  tx: k.DbTransaction, sessionId: k.FactId, start: Start, route: Route, frozenPlan?: cls.Classroom['studyMethodPlan'],
) {
  const settings = start.currentObject ? await hc.loadSettings('companion') : (await hc.freezeProviderAccount(tx, 'companion')).settings;
  return readLesson(tx, sessionId, start, route, settings, frozenPlan);
}

async function readLesson(
  tx: k.ReadTransaction, sessionId: k.FactId, start: Start, route: Route, settings: hc.Settings,
  frozenPlan?: cls.Classroom['studyMethodPlan'],
) {
  const plan = frozenPlan ?? await classroomStudyPlan(tx, sessionId, start);
  const { revision, extra, source, resources = [] } = await classroomStartRoute(tx, route, start.currentObject, settings);
  const binding = hc.endpointDigest({
    start, route: route ?? null, extra, revision: revision ?? null, steps: plan?.steps ?? [],
    ...(resources.length && { resources: resources.map(resource => ({ ...resource })) }),
    provider: settings.activeProviderId, model: settings.model, baseUrl: settings.baseUrl,
    protocol: settings.protocol, reasoningEffort: settings.reasoningEffort,
  } as k.Json);
  return { plan, settings, extra, source, revision, binding, resources };
}

function checkBinding(expected: unknown, current: string) {
  if (expected !== current) throw conflict('课堂材料、学法或模型授权已变更，请重新确认。');
}

export async function prepareLesson(
  db: k.Db, requestId: string, start: Start, route: Route, signal?: AbortSignal,
  retry?: { id: k.FactId; expectedRev: k.Revision; state: cls.Classroom; intro: boolean; basisDigest?: string },
  backgroundBinding?: string,
) {
  const checkRevision = async (tx: k.ReadTransaction) => {
    if (!retry) return;
    const fact = await hc.teachingRead(tx).fact(retry.id, { mode: 'following' });
    if (fact.ref.rev !== retry.expectedRev) throw conflict('课堂已更新，请刷新。');
  };
  const snapshot = await hc.studioHost(db).lockedTx(async tx => {
    if (await k.readRecordedCommand(tx, classroomCommandId(requestId))) return;
    const intro = retry ? retry.intro : await isFirstClassroom(tx);
    if (!intro && !retry && !backgroundBinding) return;
    await checkRevision(tx);
    const sessionId = k.factId(k.stableId('classroom-session', requestId));
    const resolved = await resolveLesson(tx, sessionId, start, route, retry?.state.studyMethodPlan);
    const { source } = resolved;
    if (backgroundBinding) checkBinding(backgroundBinding, resolved.binding);
    if (retry && retry.basisDigest !== source?.basisDigest) throw unavailable();
    const facts = new Map<number, k.FactSnapshot>();
    for (const w of source?.basis ?? []) {
      const fact = await hc.teachingRead(tx).fact(k.factId(w.id), { mode: 'pinned', rev: w.rev as k.Revision });
      facts.set(facts.size, fact);
    }
    return { ...resolved, intro, facts, sessionId };
  });
  if (!snapshot) return;
  const { settings, source, facts, revision, binding, sessionId } = snapshot;
  const requested = start.conceptId ?? retry?.state.handout?.blocks.find(block => block.kind === 'explanation')?.conceptId;
  const conceptId = requested && await hc.studioHost(db).snapshot(async tx =>
    (await allowedConcepts(tx, [requested], sessionId))[0]);
  const maySend = hc.externalSourceRecipient(revision ? hc.modelRecipientId(settings, revision) : undefined);
  const allConceptIds = [
    ...new Set([...(start.conceptIds ?? []), ...(conceptId ? [conceptId] : []), ...(source?.conceptIds ?? [])]),
  ];
  let prepContext:
    | { readonly context: k.AssembledLearnerContext; readonly facts: readonly k.FactSnapshot[] }
    | undefined;
  let contextFailedReceipt: ClassroomPrepContextReceipt | undefined;
  let contextInvalidated = false;
  if (revision) {
    try {
      const assembled = await hc.confirmExternalSourceRead(db, hc.studioLearner, async (tx, checkScope) => {
        const res = await assembleClassroomStartContext(tx, {
          topic: start.topic,
          ...(start.rationale ? { rationale: start.rationale } : {}),
          ...(allConceptIds.length ? { conceptIds: allConceptIds } : {}),
          ...(start.currentObject ? { currentObject: start.currentObject } : {}),
          maySend,
        });
        return {
          ok: await verifyClassroomStartContext(tx, res.context, maySend, checkScope),
          res,
        };
      });
      if (assembled.ok) {
        prepContext = assembled.res;
      } else {
        contextInvalidated = true;
        contextFailedReceipt = projectClassroomPrepContextReceipt(assembled.res.context);
      }
    } catch {
      signal?.throwIfAborted();
      contextInvalidated = true;
    }
  }
  for (const fact of prepContext?.facts ?? []) facts.set(facts.size, fact);
  const check = async (tx: k.ReadTransaction, extCheck?: k.ExternalSourceCheck) => {
    if (conceptId && !(await allowedConcepts(tx, [conceptId], sessionId)).length) throw unavailable();
    await checkRevision(tx);
    const current = await hc.loadSettings('companion');
    const resolved = await readLesson(tx, sessionId, start, route, current, retry?.state.studyMethodPlan);
    checkBinding(binding, resolved.binding);
    const contextValid = !contextInvalidated && (
      !prepContext || await verifyClassroomStartContext(tx, prepContext.context, maySend, extCheck)
    );
    return { ...resolved, contextValid };
  };
  if (contextInvalidated) {
    return {
      blocks: buildDegradedHandoutBlocks(start.topic, start.rationale, conceptId, snapshot.intro),
      source: 'fallback' as const,
      reason: 'context_invalidated',
      ...(snapshot.intro ? { isDay1FirstLesson: true as const, targetMinutes: firstLessonSettings.minutes } : {}),
      ...(contextFailedReceipt ? { context: contextFailedReceipt } : {}),
      check,
    };
  }
  const currentLearningObject = source ? { title: source.view.title, content: source.view.content } : undefined;
  const input = {
    topic: start.topic, minutes: start.minutes, isDay1FirstLesson: snapshot.intro,
    ...(conceptId ? { conceptId } : {}),
    ...(allConceptIds.length ? { conceptIds: allConceptIds } : {}),
    ...(start.rationale ? { rationale: start.rationale } : {}),
    ...(currentLearningObject ? { currentLearningObject } : {}),
    ...(snapshot.plan ? { studySteps: snapshot.plan.steps.map(step => step.title) } : {}),
  };
  const authorize = async (tx: k.ReadTransaction) => {
    await check(tx);
  };
  // Structured repair and protocol retries each start a new HTTP request.
  const confirm = async () => {
    signal?.throwIfAborted();
    if (snapshot.resources.length) await hc.confirmExternalSourceDispatch(db, snapshot.resources).catch(hc.rethrowEndpointError);
  };
  const channel = hc.authorizedFetchChannel(hc.studioHost(db), authorize, signal, fetch, confirm);
  const window = source?.reading;
  const selection = start.currentObject;
  const contextReceipt = prepContext ? projectClassroomPrepContextReceipt(prepContext.context) : undefined;
  const prepare = (id: string) => prepareClassroomHandout(input, {
    db, requestId: id, ...channel, maySend, loadProvider: async () => revision ? settings : null,
    ...(prepContext ? { context: prepContext.context } : {}),
    ...(selection && window && { material: {
      window,
      expand: async locator => {
        await confirm();
        return hc.studioHost(db).snapshot(async tx => {
          await check(tx);
          const current = await readCurrentLearningObject(tx, selection, maySend, undefined, hc.purpose, { window, locator });
          if (!current?.reading || current.basisDigest !== source.basisDigest) throw unavailable();
          return current.reading;
        });
      },
    } }),
  });
  const lesson = revision ? await hc.runConfirmedEndpointEffect(db, {
    scope: retry ? 'classroom-reprepare' : backgroundBinding ? 'classroom-prep' : 'classroom-start',
    requestId, signal, facts, purpose: hc.purpose, missing: unavailable, maySend, provider: settings,
    input: {
      start, route: route ?? null, revision, extra: snapshot.extra, binding,
      ...(contextReceipt ? { contextReceipt } : {}),
    } as k.Json,
    authorize,
  }, prepare) : await prepare(requestId);
  await confirm();
  return { ...lesson, check };
}
