import { factId, isFactUnavailable, readAvailable, type CanonicalEvidenceSliceV1, type EvidenceEventV1, type FactSnapshot, type ReadTransaction, type Tick } from '@mangekyo/kernel';
import { posttestSubmissionType, retentionPaperType } from '@mangekyo/module-activity/facts/retention-posttest';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/facts/workbook-values';
import { isSourceFactId } from '@mangekyo/module-activity/facts/source-values';

export type ActivityEvidenceObservation = {
  submission: { id: unknown; rev: unknown }; itemId?: string; occurredAt: string; concepts: readonly string[];
  novelty: EvidenceEventV1['item_novelty']; helpLevel: EvidenceEventV1['help_level'] | 'unknown';
  result: EvidenceEventV1['outcome'] | 'partial'; errorStage?: EvidenceEventV1['error_stage']; score?: number; duration?: number;
  criteria?: readonly unknown[];
};

export type SdkWorkspaceRecipient = ((fact: FactSnapshot) => boolean) & {notionRecipientId?: string};
type SourceTrack = (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
type HostAccess = {
  maySend: SdkWorkspaceRecipient; track: SourceTrack; trackRetention(basis: unknown): void; known(id: string): boolean; turn: string; trackNegative(id: string): void;
};
type HostRead = { method: string; args: Record<string, unknown> };

export type LearningSdkHostPorts = {
  readonly purpose: string;
  readonly toolFailure: (kind: string, message: string, fallback?: unknown, field?: string) => unknown;
  readonly pythonPrerequisiteKinds: readonly string[];
  readonly pythonPrerequisites: (id: string, hops: number, read: (direction: unknown, select: unknown, fits: unknown) => unknown) => Promise<{state: string; value?: unknown}>;
  readonly pythonAttemptsLimit: number;
  readonly readPythonQuestions: (tx: ReadTransaction, args: Record<string, unknown>, watermark: Tick, access: HostAccess) => Promise<unknown>;
  readonly readPythonAttempts: (tx: ReadTransaction, selection: {refs: readonly {id: string; rev: number}[]}, access: unknown) => Promise<{ok: boolean; rows: any[]; issues: {code: string}[]}>;
  readonly readKnowledgeGraph: (...args: any[]) => Promise<{state: string; value?: unknown}>;
  readonly createNotionReader: (tx: ReadTransaction, options: {purpose: string; recipient: unknown; track: SourceTrack}) => {fact(id: unknown, options: {mode: 'following'}): Promise<FactSnapshot>};
  readonly studioWorkbookEvidence: (purpose: string, maySend: SdkWorkspaceRecipient) => any;
  readonly readForgettingRisks: (...args: any[]) => Promise<unknown>;
  readonly readActivitySubmissionBirth: (tx: ReadTransaction, ref: FactSnapshot['ref'], type: string) => Promise<{tick: unknown} | null | undefined>;
  readonly activityEvidenceSlice: (watermark: Tick, asOf: string, until: undefined, observations: readonly ActivityEvidenceObservation[]) => Omit<CanonicalEvidenceSliceV1, 'events'> & {events?: EvidenceEventV1[]};
  readonly readAttemptRefs: (tx: ReadTransaction, query: {
    types: readonly string[]; since: string | null; asOf: string; watermark: Tick; paperIds: readonly string[] | null; limit: number;
  }) => Promise<readonly {id: string; rev: number}[]>;
  readonly RequestError: new (status: number, message: string, code?: string) => Error;
};

type Value = {value: unknown};

export async function readLearningSdkHost(ports: LearningSdkHostPorts, tx: ReadTransaction, request: HostRead, access: HostAccess,
  asOf: string, watermark: Tick): Promise<Value | unknown> {
  const absent = (method: string, message: string) =>
    ports.toolFailure('not_found',message,{tool:'read_context',args:{intent:'tutoring'}},method);
  if (request.method === 'questions') return ports.readPythonQuestions(tx,request.args,watermark,access);
  if (request.method === 'kg_prereqs') {
    const id = request.args.kc_id;
    if (!isSourceFactId(id)) return absent('kc_id', '请提供可读取的知识点 ID。');
    const hops = typeof request.args.depth === 'number' ? request.args.depth : 2;
    const graph = await ports.pythonPrerequisites(id, hops, (direction, select, fits) =>
      ports.readKnowledgeGraph(tx, {conceptId:id, hops, direction, edgeKinds:ports.pythonPrerequisiteKinds, conceptsOnly:true},
        {recipient:'workspace', maySend:access.maySend, track:access.track, exactReadModes:true}, select, fits));
    if (graph.state === 'ready') return {value:graph.value};
    return graph.state === 'missing-root' && access.known(id)
      ? ports.toolFailure('access_revoked','先前打开的知识点已不可用。',{tool:'read_context',args:{intent:'tutoring'}})
      : absent('kc_id', '请提供可读取的知识点 ID。');
  }
  if (request.method === 'forgetting_risks') {
    return {value:await ports.readForgettingRisks(tx,access.maySend,{asOf,watermark,
      horizonHours:typeof request.args.horizon_hours === 'number' ? request.args.horizon_hours : 48,
      track:access.track,trackRetention:access.trackRetention})};
  }
  if (request.args.subject !== undefined) return absent('subject','作答没有可核对的学科归属。');

  const tracked = ports.createNotionReader(tx, { purpose: ports.purpose, recipient: access.maySend, track: access.track });
  const paperIds = Array.isArray(request.args.paper_ids) ? request.args.paper_ids as string[] : null;
  for (const id of paperIds ?? []) {
    if (!isSourceFactId(id)) return absent('paper_ids','请提供当前获准的试卷引用。');
    const paper = await readAvailable(() => tracked.fact(factId(id),{mode:'following'}));
    if (!paper) return access.known(id) ? ports.toolFailure('access_revoked','先前打开的试卷已不可用。',{tool:'read_context',args:{intent:'tutoring'}})
      : absent('paper_ids','请提供当前获准的试卷引用。');
    if (paper.type !== workbookPaperType && paper.type !== retentionPaperType)
      return absent('paper_ids','请提供当前获准的试卷引用。');
  }
  const includeExamItems = request.method === 'evidence_slice' && request.args.exam_pacing_items === true;
  const wholePaper = includeExamItems || (request.method === 'evidence_slice' && request.args.exam_pacing === true);
  const refs = await ports.readAttemptRefs(tx, {
    types: wholePaper ? [workbookAttemptType] : [workbookAttemptType,posttestSubmissionType],
    since: typeof request.args.since === 'string' ? new Date(request.args.since as string).toISOString() : null,
    asOf, watermark, paperIds, limit: ports.pythonAttemptsLimit+1 });
  if (refs.length > ports.pythonAttemptsLimit)
    return ports.toolFailure('limit_exceeded',`本次选择超过 ${ports.pythonAttemptsLimit} 份作答，请缩小时间范围。`,{tool:'read_context',args:{intent:'tutoring'}});
  const events: EvidenceEventV1[] = [];
  const declared = refs.length ? await ports.readPythonAttempts(tx,{refs},
    wholePaper ? {...access,includeExamItems,cutoff:watermark,recordExam:(event: EvidenceEventV1)=>events.push(event)} : access) : undefined;
  const rows = declared?.ok ? declared.rows : [];
  if (declared?.issues?.some(item => item.code === 'access_revoked'))
    return ports.toolFailure('access_revoked','先前打开的作答已不可使用。',{tool:'read_context',args:{intent:'tutoring'}});
  if (request.method === 'attempts') {
    if (declared && (!declared.ok || declared.issues.length)) return absent('attempts','选择中有无法确认的作答，未向 Python 提供部分统计。');
    return {value:rows};
  }
  if (declared && (!declared.ok || declared.issues.length)) return absent('evidence_slice','部分作答来源无法确认，不能当作空证据切片。');
  if (wholePaper) return {value:{...ports.activityEvidenceSlice(watermark,asOf,undefined,[]),events}};
  const observations: ActivityEvidenceObservation[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV1['omissions']>[number][] = [];
  const evidence = ports.studioWorkbookEvidence(ports.purpose,access.maySend);
  for (const row of rows) {
    const fact = await tracked.fact(factId(row.id),{mode:'following'});
    const ref = {id:fact.ref.id,rev:fact.ref.rev};
    const attempt = workbookAttempt(fact.value);
    const item = attempt.paper.questions.length === 1 ? attempt.paper.questions[0] : undefined;
    try {
      if (!item) {
        omissions.push({ref,reason:'unresolved-item-identity'});
        continue;
      }
      const birth = await ports.readActivitySubmissionBirth(tx,fact.ref,fact.type === posttestSubmissionType ? posttestSubmissionType : workbookAttemptType);
      if (!birth) {
        omissions.push({ref,reason:'unwitnessed-submission'});
        continue;
      }
      const controlled = fact.type === posttestSubmissionType
        ? await evidence.openControlledSubmission(tx,tracked,attempt,birth.tick) : undefined;
      const opened = await evidence.openRetentionTarget(tx,tracked,controlled?.source.ref.id ?? factId(attempt.paperId),item.id);
      const {observation,process,recordedAt,duration} = await evidence.readWorkbookEvidence(tx,tracked,opened,fact.ref.id,undefined,watermark);
      if (BigInt(recordedAt as string) > BigInt(watermark) || observation.submittedAt > asOf) {
        omissions.push({ref,reason:'outside-evidence-window'});
        continue;
      }
      // Each observation is anchored to the identical frozen item it was graded on.
      // A prediction's relative transfer condition is not this item's identity.
      const concepts = await evidence.readItemDimensions(tx,tracked,item.sourceQuestionRef,birth.tick);
      observations.push({submission:ref,occurredAt:observation.submittedAt,concepts,novelty:'same',
        helpLevel:process.helpLevel,result:observation.result,...(observation.scoreNorm === undefined ? {} : {score:observation.scoreNorm}),...(observation.errorStage === undefined ? {} : {errorStage:observation.errorStage}),...(duration === undefined ? {} : {duration})} as ActivityEvidenceObservation);
    } catch (error) {
    if (!(isFactUnavailable(error) || error instanceof ports.RequestError)) throw error;
      omissions.push({ref,reason:'unavailable-process-witness'});
    }
  }
  const slice = ports.activityEvidenceSlice(watermark,asOf,undefined,observations);
  return {value:{...slice,omissions:[...(slice.omissions ?? []),...omissions]}};
}
