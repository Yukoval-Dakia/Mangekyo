import type { ClassroomEvidence } from '../../modules/activity/classroom.ts';
import { assertClassroomAction } from './classroom.ts';
import { learningToolError } from '../../executors/teaching/tool-error.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { commandId, isFactUnavailable, readEffectReceipt, type Db, type Json, type Manifest, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { artifactAudioEffectLabel, artifactAudioResult, audioAssetIds, assetIdPattern } from '../../modules/activity/shadow-observation.ts';
import { openShadowObservationHost } from '../../modules/activity/shadow-observation-host.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { MountUnavailable } from '../../modules/plan/presentation-studio-host.ts';
import type { StudioRouteKit } from './endpoint-kit.ts';
import { createNotionReader, NotionReadUnconfirmed, notionReadScope, teachingResultAuthority, type CheckNotionRead } from './notion.ts';
import { assessmentRelease } from '../../modules/activity/assessment-values.ts';
import { artifactMount } from '../../modules/content/artifact.ts';
import { CalcArtifactSpoilerError } from '../../modules/content/calc-artifact-binding.ts';
import {
  calcBindingsNeeded, CalcBindingUnavailableError, freezeCalcBindingsForMount,
  readExistingMountCalcBindings, verifyStoredCalcBindings,
} from '../../modules/content/calc-binding-host.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { createPresentationStudioHost } from '../../modules/plan/presentation-studio-host.ts';
import { savedArtifactCheckpoints, validateArtifact, type ArtifactAction, type ArtifactIntentV1 } from '../../surfaces/shared/presentation/index.ts';
import { artifactIntentCommandId, handleArtifactIntent, projectArtifactMountState, projectArtifactSubmission } from '../../surfaces/shared/presentation/artifact-intent.ts';
import { artifactAssessmentPolicy, qualifyArtifactAssessment, readArtifactAssessment, type ReadArtifactAssessmentWitness } from './artifact-assessment.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { registerFormalAssessment } from './formal-assessment.ts';
import { workspaceGrantChecker } from './harness.ts';
import { purpose, slotType, stableId, studioHost, studioLearner, studioModule, ulidExact } from './identity.ts';
import { clientRequest, readTeachingTurn, RequestError } from './sessions.ts';
import { notifySession } from './stream.ts';
export { mountPermissionFields } from '../../modules/activity/artifact-action.ts';

function makePresentationEngine(db: Db, readWitness?: ReadArtifactAssessmentWitness) {
  const host = studioHost(db);
  const freezeBindings = async (tx: ReadTransaction, view: unknown, raw: unknown, check?: CheckNotionRead) => {
    try {
      return await freezeCalcBindingsForMount(createNotionReader(tx, { purpose, ...(check ? { check } : {}), remoteOnly: true }), view as never, raw);
    } catch (error) {
      if (error instanceof CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError || error instanceof NotionReadUnconfirmed) throw error;
      throw new CalcBindingUnavailableError(error instanceof Error ? error.message : '验算工件绑定校验失败。');
    }
  };
  return createPresentationStudioHost<
    Extract<ReturnType<typeof validateArtifact>, { ok: true }>['view'],
    ArtifactAction, ArtifactIntentV1, ReturnType<typeof assessmentRelease>, CheckNotionRead,
    Extract<ReturnType<typeof projectArtifactMountState>['projected'], { ok: true }>['snapshot'] & {
      mountId: string; stateRev: number; predicting: boolean; prediction: { id: string; rev?: number; answer: unknown } | null;
      assessment?: Awaited<ReturnType<typeof readArtifactAssessment>>;
      calcVerification?: NonNullable<Awaited<ReturnType<typeof verifyStoredCalcBindings>>>["verification"];
    }
  >({
    purpose, slotType, ulidExact, canonicalJson: canonicalJsonString, makeError: (s, m) => new RequestError(s, m),
    toolError: (field, msg) => learningToolError('invalid_args', field, msg), parseClientRequest: clientRequest,
    isSpoilerOrUnavailableError: (e): e is Error => e instanceof CalcArtifactSpoilerError || e instanceof CalcBindingUnavailableError,
    isNotionUnconfirmed: e => e instanceof NotionReadUnconfirmed, validateArtifact: validateArtifact as never,
    qualifyAssessment: (ref, view, prompt, sb) => qualifyArtifactAssessment(ref, view, prompt, sb, readWitness), freezeCalcBindings: freezeBindings,
    calcBindingsNeeded: (view, raw) => calcBindingsNeeded(view as never, raw),
    readExistingCalcBindings: (tx, id, view, raw) => readExistingMountCalcBindings(tx, id, view as never, raw),
    verifyStoredCalcBindings: (tx, check, stored) => verifyStoredCalcBindings(createNotionReader(tx, { purpose, check, remoteOnly: true }), stored as never),
    parseArtifactMount: v => artifactMount(v) as never, readTeachingTurn, parseTurn: v => studyTurn(v) as never,
    checkTurnAuthority: async (tx, turnId, sub, man, check) => (await teachingResultAuthority(tx, turnId, sub as never, man, workspaceGrantChecker(tx), check)).state,
    parseAssessmentRelease: assessmentRelease, projectMountState: projectArtifactMountState as never,
    grantedAssets: async (tx, sessionId, view) => (await Promise.all([...audioAssetIds(view)].map(async assetId => { const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: artifactAudioEffectLabel }); return row?.state === 'done' && artifactAudioResult(row.result) ? assetId : null; }))).filter((id): id is string => id !== null),
    readArtifactAssessment, savedCheckpoints: h => savedArtifactCheckpoints(h as never), artifactIntentCommandId,
    projectSubmission: (mId, view, id, act, rel) => projectArtifactSubmission(mId, view, id, act, rel), handleArtifactIntent: handleArtifactIntent as never,
    readScope: (readOnly, fn) => notionReadScope(db, studioLearner, { readOnly }).read(fn), checkForTx: tx => notionReadScope(db, studioLearner).check(tx),
    executeMountCommand: async (id, data, afterFactsChanged) =>
      host.boundHandler([await studioModule('content')], createStudioCommandHooks({ afterFactsChanged }))(
        { actor: 'companion', purpose, type: 'content.mountArtifact', id: commandId(stableId('mount-command', id)), input: { id, data } as Json }),
    executeActionCommand: async (key, id, data, afterFactsChanged) =>
      host.boundHandler([await studioModule('activity')], createStudioCommandHooks({ afterFactsChanged }))(
        { actor: 'learner', purpose, type: 'activity.recordArtifactAction', id: key, input: { id, data } as Json }),
    assertClassroomAction,
    registerFormalAssessment: async (tx, tick, source, submitted) => { await registerFormalAssessment(tx, tick, artifactAssessmentPolicy, source, submitted); },
    notifySession,
  });
}

const dummyDb = {} as Db;
export const mountArtifact = (db: Db, turnId: string, step: number, args: Record<string, unknown>, authorize: (tx: ReadTransaction) => Promise<Manifest>, readWitness?: ReadArtifactAssessmentWitness) => makePresentationEngine(db, readWitness).mountArtifact(turnId, step, args, authorize);
export const turnArtifacts = (tx: ReadTransaction, session: string, turn: string, check: CheckNotionRead) => makePresentationEngine(dummyDb).turnArtifacts(tx, session, turn, check);
export const classroomMountEvidence = (tx: ReadTransaction, session: string, turn: string, check: CheckNotionRead) => makePresentationEngine(dummyDb).classroomMountEvidence(tx, session, turn, check);
export const readClassroomMountEvidence = (tx: ReadTransaction, session: string, turn: string, evidence: ClassroomEvidence, check: CheckNotionRead) => makePresentationEngine(dummyDb).readClassroomMountEvidence(tx, session, turn, evidence, check);
export const actOnArtifact = (db: Db, session: string, raw: Record<string, unknown>) => makePresentationEngine(db).actOnArtifact(session, raw);
// 示范音与跟读观察的运行宿主：HTTP 编排、效果账本字节与授权复核在此承接（PRD §5）；
// 观察读取、保存与音频资产与标准作品读取共用同一套挂载依据复核。
export function openShadowAudio(db: Db, activity: readonly LoadedModule[], activityHooks: ReturnType<typeof createStudioCommandHooks>) {
  const host = studioHost(db), mountBasis = makePresentationEngine(db).mountBasis;
  const gate = (tx: ReadTransaction, mountId: string) => mountBasis(tx, mountId, notionReadScope(db, studioLearner).check(tx)).then(basis => basis ?? null, (error: unknown) => {
    if (error instanceof MountUnavailable || isFactUnavailable(error)) return null;
    if (error instanceof Error && error.message === '__NOTION_UNCONFIRMED__') throw new RequestError(503, '暂时无法核对作品来源，请重试。');
    throw error;
  });
  const loop = openShadowObservationHost({ purpose, snapshot: run => host.snapshot(run), fail: (status, message) => new RequestError(status, message), basis: gate,
    effect: async (tx, sessionId, assetId) => { const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: artifactAudioEffectLabel }); return row?.state === 'done' ? artifactAudioResult(row.result) : undefined; },
    command: async input => {
      // 预检与写入之间的撤权仍在命令事务内收口：复核不过则保存失败关闭。
      const mountId = String((input.input as { readonly mountId?: unknown }).mountId ?? '');
      const hooks: typeof activityHooks = { ...activityHooks, async onFactsChanged(tx, tick, changes) {
        if (!(await gate(tx, mountId))) throw new RequestError(403, '这段示范音当前不允许学习使用。');
        await activityHooks.onFactsChanged?.(tx, tick, changes);
      } };
      return host.boundHandler(activity, hooks)({ purpose, ...input });
    } });
  const ulid = (value: string | null, message: string) => { if (value && ulidExact.test(value)) return value; throw new RequestError(400, message); };
  return { ...loop, routes(kit: StudioRouteKit) {
    kit.get('/api/activities/shadow-observations', (_p, url) => host.snapshot(tx => loop.observations(tx, ulid(url.searchParams.get('mountId'), '作品挂载标识无效。'))));
    kit.offline('/api/activities/shadow-observations', (input, watermark) => loop.save({ ...input, deletionWatermark: watermark }), 201);
    kit.raw('GET', '/api/artifacts/assets/:seg', async (_req, res, [id], url) => {
      if (!id || !assetIdPattern.test(id)) throw new RequestError(400, '示范音引用无效。');
      const audio = await loop.asset(ulid(url.searchParams.get('session'), '示范音引用无效。'), id);
      if (!audio) throw new RequestError(404, '示范音暂不可读取。');
      const bytes = Buffer.from(audio.data, 'base64'); res.writeHead(200, { 'Content-Type': audio.mediaType, 'Content-Length': String(bytes.length), 'Cache-Control': 'private, no-store' });
      res.end(bytes);
    });
  } };
}
