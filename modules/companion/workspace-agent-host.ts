import {
  commandId,
  factId,
  isFactUnavailable,
  isJson,
  isKernelErrorKind,
  stableId,
  type CommandId,
  type CommandReceipt,
  type FactId,
  type FactSnapshot,
  type Json,
  type Manifest,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';
import { posttestSubmissionType } from '@mangekyo/module-activity/facts/retention-posttest';
import { workbookAttemptType, workbookPaperType, WorkbookSourceMismatch } from '@mangekyo/module-activity/facts/workbook-values';
import { textbookPageType } from '@mangekyo/module-content/facts/textbook-page';
import { openedAnswerCitations } from './belief.ts';
import type { ActivityCitation } from './understanding.ts';

export type AgentHostWitness = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'pinned' | 'following';
  readonly writeBasis?: true;
  readonly jitBasis?: true;
};

type ReadValue = {
  id?: unknown; related?: unknown; title?: unknown; kind?: unknown; content?: unknown; sourceRef?: unknown;
  ok?: boolean; part?: { kind?: string }; lens?: string;
  results?: { id?: unknown }[]; observations?: { id?: unknown }[]; recentAttempts?: { id?: unknown }[];
};
type ReadReceiptState<Ref> = {
  admit(witness: AgentHostWitness): void; overview(witness: AgentHostWitness): void; diagnose(): void;
  open(value: { id: string; title: string; text: string }): void; openPage(witness: AgentHostWitness): void;
  openRelation(ref: Ref, witness: AgentHostWitness): void; openAnswer(witness: AgentHostWitness): void;
};

function projectReadReceipts<Ref extends { fact: { id: string; rev: number; type: string }; anchor: { kind: string } }>(name: string, args: Record<string, unknown>, value: ReadValue,
  witnesses: readonly AgentHostWitness[], todoSource: string | undefined, state: ReadReceiptState<Ref>,
  ports: { parseSourceRefV1: (value: unknown) => Ref | undefined; learningOverviewTypes: readonly string[]; workspaceAttemptTypes: readonly string[] }) {
  const values: ReadValue[] = name === 'open_learning' ? (value as { items?: ReadValue[] }).items ?? [] : [value];
  if (name === 'open_learning' && args.lens === 'diagnose' && values.some(item => item.lens === 'diagnose')) {
    state.diagnose(); witnesses.forEach(state.overview);
  }
  const direct = new Set([value.id, args.related, ...values.flatMap(item => [item.id, item.related,
    ...[...(item.results ?? []), ...(item.observations ?? []), ...(item.recentAttempts ?? [])].map(result => result.id)])]);
  for (const witness of witnesses) {
    if (direct.has(witness.id)) state.admit(witness);
    if ((name === 'read_workspace' && args.id === 'learner' && ports.learningOverviewTypes.includes(witness.type)) ||
        (name === 'read_learner_radar' && witness.id !== todoSource)) state.overview(witness);
  }
  if (name === 'search_workspace' || name === 'read_learner_radar') return;
  for (const item of values) {
    if (typeof item.id !== 'string' || !witnesses.some(witness => witness.id === item.id)) continue;
    state.open({ id: item.id, title: String(item.title ?? item.kind ?? '学习记录'), text: String(item.content ?? JSON.stringify(item)).slice(0, 3000) });
    const ref = ports.parseSourceRefV1(item.sourceRef);
    const witness = ref && witnesses.find(w => w.id === ref.fact.id && w.rev === ref.fact.rev && w.type === ref.fact.type);
    if (!ref || !witness) continue;
    if (item.ok !== false && item.part?.kind !== 'image_crop') {
      state.openPage(witness);
      if (item.part?.kind !== 'assessment') state.openRelation(ref, witness);
    }
    if (typeof item.content === 'string' && item.content.length && ports.workspaceAttemptTypes.includes(ref.fact.type) &&
        (ref.anchor.kind === 'whole' || ref.anchor.kind === 'answer-slot')) state.openAnswer(witness);
  }
}

export type SeenWorkspaceItem = { id: string; title: string; text: string; workspace: true };

export type WorkspaceAgentHostPorts<
  WriteReceiptT extends { title?: string; page?: { status: "saved"; undo_token: string } | { status: "proposed"; proposalId: string } },
  AssessmentBasisT extends { slot: unknown },
  RetentionBasisT,
  IntakeImageT extends { crop?: unknown },
  ToolT,
  QuestionResultT,
  SourceRefT extends { fact: { id: string; rev: number; type: string }; anchor: { kind: string; itemId?: string; slotId?: string; path?: readonly unknown[] } },
> = {
  readonly turn: string;
  readonly purpose: string;
  readonly ulidExact: RegExp;
  readonly organizerNoteType: string;
  readonly workspaceEntryType: string;
  readonly workspaceAttemptTypes: readonly string[];
  readonly narrowSaves?: true;
  readonly beliefTools?: boolean;
  readonly presentationTool?: ToolT;
  readonly hasPresentationManifest: boolean;
  readonly prior: readonly AgentHostWitness[];
  readonly jitBasis?: readonly AgentHostWitness[];
  readonly pageBasis?: readonly AgentHostWitness[];
  readonly learningBasis?: () => readonly AgentHostWitness[];
  readonly draftBasis?: () => readonly { id: string; rev: number; epoch: string }[];
  readonly currentObject?: {
    view: { title: string; content: string; sourceRef: SourceRefT };
    root: AgentHostWitness;
    basis: readonly AgentHostWitness[];
    openedAnswer?: boolean;
  };
  readonly canonicalJson: (v: unknown) => string;
  readonly proofKey: (w: AgentHostWitness) => string;
  readonly toWitness: (fact: FactSnapshot, mode?: 'pinned' | 'following') => AgentHostWitness;
  readonly toolError: (code: string, field: string | undefined, message: string, next?: { tool: string; args: Record<string, unknown>; why: string }) => string;
  readonly makeEvidenceScopeError: (message: string) => Error;
  readonly isTeachingError: (error: unknown) => boolean;
  readonly isWorkspaceInputError: (error: unknown) => error is Error;
  readonly parseWorkspaceEntry: (value: unknown) => { basis: readonly { id: string; rev: number; epoch: string }[] } & Record<string, unknown>;
  readonly workspaceStoredReceipt: (written: { id: FactId; rev: Revision }, entry: Record<string, unknown>, key: CommandId, obs: boolean) => WriteReceiptT;
  readonly workspaceWriteResult: (state: string, key: CommandId, written: { id: FactId; rev: Revision } | undefined, obs: boolean) => unknown;
  readonly parseOpenLearningArgs: (args: Record<string, unknown>) => { ok: false } & Record<string, unknown> | { refs: readonly string[]; part: { kind: string; crop?: unknown } };
  readonly validateToolArgs: (name: string, args: Record<string, unknown>) => unknown;
  readonly parseObservationInput: (args: Record<string, unknown>, checkRef: (v: unknown) => boolean) => { ok: false } & Record<string, unknown> | { title: string; text: string; refs: readonly unknown[] };
  readonly parseLearningRef: (v: unknown) => string | SourceRefT | undefined;
  readonly parseSourceRefV1: (v: unknown) => SourceRefT | undefined;
  readonly makeAnswerSlotSourceRef: (fact: FactSnapshot, anchor: SourceRefT['anchor']) => unknown;
  readonly openObjectiveActivity: (tx: ReadTransaction, id: FactId) => Promise<{ ref: FactSnapshot['ref'] & { accessEpoch: string }; fact: FactSnapshot; fragments: readonly { anchor: string; text: string }[] } | undefined>;
  readonly planIntakeImage: (
    tx: ReadTransaction,
    ref: string,
    crop: unknown,
    access: { known: (id: string) => boolean; track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void; trackAssessment?: (b: AssessmentBasisT) => void },
  ) => Promise<{ ok: false } & Record<string, unknown> | IntakeImageT>;
  readonly cropIntakeImage: (image: IntakeImageT) => Promise<{ value: unknown; image?: unknown }>;
  readonly openLearningBatch: (
    tx: ReadTransaction,
    parsed: { refs: readonly string[]; part: { kind: string } },
    access: { known: (id: string) => boolean; track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void; trackAssessment?: (b: AssessmentBasisT) => void; currentObject?: unknown },
    openItem: (id: string, itemTrack: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void) => Promise<string>,
  ) => Promise<unknown>;
  readonly workspaceRead: (tx: ReadTransaction, args: Record<string, unknown>, track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void, trackAssessment?: (b: AssessmentBasisT) => void) => Promise<string>;
  readonly workspaceSearch: (tx: ReadTransaction, args: Record<string, unknown>, track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void) => Promise<string>;
  readonly readLearnerRadar: (tx: ReadTransaction, args: Record<string, unknown>, track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void, trackRetention?: (b: RetentionBasisT) => void) => Promise<{ view: unknown; todoBasis?: { source: { id: string } } }>;
  readonly readPythonAttempts: (tx: ReadTransaction, args: Record<string, unknown>, access: { known: (id: string) => boolean; track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void }) => Promise<unknown>;
  readonly reopenWorkspaceBasis: (tx: ReadTransaction, witnesses: readonly AgentHostWitness[]) => Promise<{ bankWitnesses: AgentHostWitness[]; derivedSource: boolean }>;
  readonly workspaceAssessmentBasis: (tx: ReadTransaction, slot: unknown) => Promise<AssessmentBasisT | undefined>;
  readonly verifyRetentionBases: (tx: ReadTransaction, bases: readonly RetentionBasisT[]) => Promise<boolean>;
  readonly learningOverviewTypes: readonly string[];
  readonly recordLocalRead: (stepKey: string, label: string, input: Record<string, unknown>, compute: (tx: ReadTransaction) => Promise<string>) => Promise<string>;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly readPinnedFact: (id: FactId, rev: Revision) => Promise<FactSnapshot>;
  readonly readPinnedFactOrNull: (id: FactId, rev: Revision) => Promise<FactSnapshot | undefined>;
  readonly authorize: (tx: ReadTransaction) => Promise<void>;
  readonly track: (w: AgentHostWitness, checkAtDispatch?: true) => void;
  readonly trackAssessment?: (b: AssessmentBasisT) => void;
  readonly trackRetention?: (b: RetentionBasisT) => void;
  readonly trackDiagnosis?: () => void;
  readonly mountArtifact: (step: number, args: Record<string, unknown>) => Promise<unknown>;
  readonly openSaveQuestion?: (onSaved: (receipt: WriteReceiptT, cmd: string) => void) => (args: Record<string, unknown>, step: number) => Promise<QuestionResultT>;
  readonly openSaveRelation: (
    opened: Map<string, { ref: SourceRefT; witness: AgentHostWitness }>,
    modelBasis: () => AgentHostWitness[],
    onSaved: (key: string, receipt: WriteReceiptT) => void,
  ) => (args: Record<string, unknown>, step: number) => Promise<unknown>;
  readonly openSavePage: (
    opened: Map<string, AgentHostWitness>,
    basis: () => AgentHostWitness[],
    currentPage: AgentHostWitness | undefined,
    onSaved: (receipt: WriteReceiptT, witness?: AgentHostWitness) => void,
  ) => (args: Record<string, unknown>, step: number) => Promise<unknown>;
  readonly saveWorkspaceCommand: (key: CommandId, input: Json) => Promise<CommandReceipt>;
};

export function createWorkspaceAgentHost<
  WriteReceiptT extends { title?: string; page?: { status: "saved"; undo_token: string } | { status: "proposed"; proposalId: string } },
  AssessmentBasisT extends { slot: unknown },
  RetentionBasisT,
  IntakeImageT extends { crop?: unknown },
  ToolT,
  QuestionResultT,
  SourceRefT extends { fact: { id: string; rev: number; type: string }; anchor: { kind: string; itemId?: string; slotId?: string; path?: readonly unknown[] } },
  PreparedPythonAttemptsT,
  StudyImageT,
>(ports: WorkspaceAgentHostPorts<WriteReceiptT, AssessmentBasisT, RetentionBasisT, IntakeImageT, ToolT, QuestionResultT, SourceRefT>) {
  let publishedFormalArtifact = false;
  const sources = new Map(ports.prior.map(w => [w.id, w]));
  const jitBasis = [...(ports.jitBasis ?? []), ...ports.prior.filter(w => w.jitBasis)];
  const overviewBasis = new Map<string, AgentHostWitness>();
  const writeBasis = new Map(ports.prior.filter(w => w.writeBasis).map(w => [`${w.id}:${w.rev}`, w]));
  const retainForWrites = (w: AgentHostWitness) => writeBasis.set(`${w.id}:${w.rev}`, { ...w, writeBasis: true });
  const opened = new Map<string, SeenWorkspaceItem>();
  const openedAnswers = new Map<string, AgentHostWitness>();
  const beliefEvidence = new Map<string, ReturnType<typeof openedAnswerCitations>[number]>();
  const produced = new Map<string, number>();
  const receipts = new Map<string, WriteReceiptT>();

  const saveQuestion = ports.openSaveQuestion?.((receipt, command) =>
    receipts.set(command, { ...receipt, title: receipt.title || '题目草稿' }),
  );
  const pageSources = new Map<string, AgentHostWitness>();
  const pageOpened = new Map<string, AgentHostWitness>();
  const relationOpened = new Map<string, { ref: SourceRefT; witness: AgentHostWitness }>();
  const rememberRelationOpen = (ref: SourceRefT, witness: AgentHostWitness) => {
    if (ref.anchor.kind !== 'whole') return;
    const key = `${witness.id}:${witness.rev}`;
    relationOpened.delete(key);
    relationOpened.set(key, { ref, witness });
  };
  const saveRelation = ports.openSaveRelation(
    relationOpened,
    () => [...jitBasis, ...(ports.learningBasis?.() ?? [])],
    (key, receipt) => {
      receipts.set(key, receipt);
    },
  );
  const rememberPageSource = (w: AgentHostWitness) => pageSources.set(`${w.id}:${w.rev}`, w);
  const rememberPageOpen = (w: AgentHostWitness) => pageOpened.set(`${w.id}:${w.rev}`, w);
  const admitSource = (w: AgentHostWitness) => {
    sources.set(w.id, w);
    if (w.type === ports.workspaceEntryType) retainForWrites(w);
  };
  for (const w of [...(ports.pageBasis ?? []), ...ports.prior]) rememberPageSource(w);

  const savePage = ports.openSavePage(
    pageOpened,
    () => {
      for (const witness of ports.learningBasis?.() ?? []) rememberPageSource(witness);
      for (const witness of pageSources.values()) ports.track(witness, true);
      return [...pageSources.values()];
    },
    ports.currentObject?.root.type === textbookPageType ? ports.currentObject.root : undefined,
    (receipt, witness) => {
      receipts.set(receipt.page?.status === 'saved' ? receipt.page.undo_token : receipt.page!.proposalId, receipt);
      if (witness) rememberPageOpen(witness);
    },
  );

  if (ports.currentObject && ports.jitBasis === undefined) {
    const { view, root, basis, openedAnswer } = ports.currentObject;
    for (const witness of basis) {
      ports.track(witness, true);
      rememberPageSource(witness);
    }
    rememberPageOpen(root);
    rememberRelationOpen(view.sourceRef, root);
    admitSource(root);
    opened.set(root.id, { id: root.id, workspace: true, title: view.title, text: view.content });
    if (openedAnswer) openedAnswers.set(root.id, root);
  }

  async function read(
    name: string,
    args: Record<string, unknown>,
    step: number,
    priorRead?: Promise<unknown>,
    receiveImage?: (img: StudyImageT) => void,
  ) {
    const pythonAttempts = name === 'python_attempts';
    if (!isJson(args)) return ports.toolError('invalid_args', 'args', '请将查询字段放在一个 JSON 对象里。');
    const raw = await ports.recordLocalRead(String(step), 'local:' + name, args, async tx => {
      const witnesses = new Map<string, AgentHostWitness>();
      const track = (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
        if (!(mode === 'pinned' && witnesses.has(`${fact.ref.id}:${fact.ref.rev}`))) {
          witnesses.set(`${fact.ref.id}:${fact.ref.rev}`, ports.toWitness(fact, mode));
        }
      };
      const assessmentBasis: AssessmentBasisT[] = [];
      const retentionBasis: RetentionBasisT[] = [];
      const trackAssessment = ports.trackAssessment ? (basis: AssessmentBasisT) => assessmentBasis.push(basis) : undefined;
      const known = (id: string) => sources.has(id);
      let text: string;
      let intakeImage: IntakeImageT | undefined;
      let todoBasis: { source: { id: string } } | undefined;

      if (name === 'open_learning') {
        const parsed = ports.parseOpenLearningArgs(args);
        const access = { known, track, ...(trackAssessment ? { trackAssessment } : {}) };
        if ('ok' in parsed) {
          text = JSON.stringify(parsed);
        } else if (parsed.part.kind === 'image_crop') {
          const plan = await ports.planIntakeImage(tx, parsed.refs[0]!, parsed.part.crop, access);
          if ('ok' in plan) text = JSON.stringify(plan);
          else {
            intakeImage = plan;
            text = JSON.stringify({ ok: true });
          }
        } else {
          text = JSON.stringify(
            await ports.openLearningBatch(
              tx,
              { ...parsed, part: parsed.part },
              { ...access, currentObject: ports.currentObject?.view },
              async (id, itemTrack) => {
                const ref = ports.parseLearningRef(id);
                if (
                  ports.beliefTools &&
                  ref &&
                  typeof ref !== 'string' &&
                  ref.fact.type === posttestSubmissionType &&
                  ref.anchor.kind === 'answer-slot' &&
                  ref.anchor.slotId === 'answer' &&
                  !ref.anchor.path?.length
                ) {
                  const source = await ports.openObjectiveActivity(tx, factId(ref.fact.id));
                  const itemId = ref.anchor.itemId;
                  const fragment = source?.ref.rev === ref.fact.rev ? source.fragments.find(item => item.anchor === itemId) : undefined;
                  if (source && fragment) {
                    itemTrack(source.fact, 'following');
                    return JSON.stringify({
                      id: source.ref.id,
                      rev: source.ref.rev,
                      title: '后测原答',
                      content: fragment.text.slice(0, 600).toWellFormed(),
                      sourceRef: ports.makeAnswerSlotSourceRef(source.fact, ref.anchor),
                    });
                  }
                }
                return ports.workspaceRead(tx, { id }, itemTrack, parsed.part.kind === 'assessment' ? trackAssessment : undefined);
              },
            ),
          );
        }
      } else if (name === 'read_workspace') {
        text = await ports.workspaceRead(tx, args, track, trackAssessment);
      } else if (name === 'read_learner_radar') {
        const radar = await ports.readLearnerRadar(tx, args, track, ports.trackRetention ? b => retentionBasis.push(b) : undefined);
        text = JSON.stringify(radar.view);
        todoBasis = radar.todoBasis;
      } else if (pythonAttempts) {
        text = JSON.stringify(await ports.readPythonAttempts(tx, args, { known, track }));
      } else {
        text = await ports.workspaceSearch(tx, args, track);
      }
      return JSON.stringify({
        text,
        witnesses: [...witnesses.values()],
        assessmentBasis,
        intakeImage,
        todoBasis,
        sourceProjection: 1,
        ...(pythonAttempts ? { pythonAttemptsProjection: 1 } : {}),
        ...(name === 'read_workspace' ? { workbookProjection: 1 } : {}),
        ...(name === 'read_learner_radar' ? { retentionBasis } : {}),
      });
    });

    if (priorRead) await priorRead;
    const {
      text: storedText,
      witnesses,
      assessmentBasis = [],
      workbookProjection,
      sourceProjection,
      pythonAttemptsProjection,
      todoBasis,
      retentionBasis = [],
      intakeImage,
    } = JSON.parse(raw) as {
      text: string;
      witnesses: AgentHostWitness[];
      assessmentBasis?: AssessmentBasisT[];
      workbookProjection?: number;
      sourceProjection?: number;
      pythonAttemptsProjection?: number;
      retentionBasis?: RetentionBasisT[];
      intakeImage?: IntakeImageT;
      todoBasis?: { source: { id: string } };
    };

    let text = storedText;
    let value = JSON.parse(text);
    const legacyWorkbookRead =
      name === 'read_workspace' &&
      workbookProjection !== 1 &&
      value.sourceRef?.anchor.kind === 'whole' &&
      [workbookPaperType, workbookAttemptType].includes(value.sourceRef.fact.type);
    const storedItems: (typeof value)[] = name === 'open_learning' ? value.items ?? [] : [value];
    if (
      sourceProjection !== 1 &&
      (name === 'read_workspace' || name === 'open_learning') &&
      storedItems.some(item => {
        const ref = ports.parseSourceRefV1(item.sourceRef);
        return ref?.fact.type === ports.organizerNoteType && ref.anchor.kind === 'whole';
      })
    ) {
      throw ports.makeEvidenceScopeError('笔记读取规则已变化，请重新发送。');
    }

    const current = await ports.snapshot(async tx => {
      if (legacyWorkbookRead || (pythonAttempts && pythonAttemptsProjection !== 1)) return false;
      let bankWitnesses: AgentHostWitness[] = [];
      let derivedSource = false;
      try {
        ({ bankWitnesses, derivedSource } = await ports.reopenWorkspaceBasis(tx, witnesses));
      } catch (error) {
        if (isFactUnavailable(error) || error instanceof WorkbookSourceMismatch) return false;
        throw error;
      }
      if (derivedSource && sourceProjection !== 1) throw ports.makeEvidenceScopeError('观察的题源须重新核对，请重新发送。');
      if ((assessmentBasis.length && !ports.trackAssessment) || (retentionBasis.length && !ports.trackRetention)) return false;
      for (const basis of assessmentBasis) {
        const actual = await ports.workspaceAssessmentBasis(tx, basis.slot);
        if (!actual || ports.canonicalJson(actual) !== ports.canonicalJson(basis)) return false;
      }
      if (!(await ports.verifyRetentionBases(tx, retentionBasis))) return false;
      const directOpen = name === 'open_learning' || (name === 'read_workspace' && value.sourceRef);
      for (const w of witnesses) {
        ports.track(w, w.id === todoBasis?.source.id || pythonAttempts || derivedSource || intakeImage || directOpen ? true : undefined);
      }
      for (const w of bankWitnesses) ports.track(w, true);
      for (const basis of assessmentBasis) ports.trackAssessment?.(basis);
      for (const basis of retentionBasis) ports.trackRetention?.(basis);
      await ports.authorize(tx);
      return true;
    });

    if (!current) {
      if (retentionBasis.length) throw ports.makeEvidenceScopeError('保持依据已变化，本轮结果无法使用。');
      if (assessmentBasis.length || legacyWorkbookRead) throw ports.makeEvidenceScopeError('作答依据已变化，本轮结果无法使用。');
      if (pythonAttempts) throw ports.makeEvidenceScopeError('计算所选的依据已变化，请重新发送。');
      const open = name === 'open_learning';
      return ports.toolError(
        'basis_stale',
        open ? 'refs' : undefined,
        open ? '读取依据在打开后已变化。' : '读取依据已变化，请重新查询。',
        { tool: name, args, why: open ? '重新读取当前获准的版本。' : '按当前用途重新读取。' },
      );
    }

    if (intakeImage) {
      if (intakeImage.crop && !receiveImage) return ports.toolError('image_unavailable', 'part', '当前调用入口不接收原图裁剪。');
      const result = await ports.cropIntakeImage(intakeImage);
      value = result.value as typeof value;
      text = JSON.stringify(value);
      if (result.image) {
        receiveImage?.(result.image as StudyImageT);
        for (const w of witnesses) {
          retainForWrites(w);
          rememberPageSource(w);
          rememberPageOpen(w);
        }
      }
      if (value.ok) {
        for (const w of witnesses) {
          overviewBasis.set(w.id, w);
          rememberPageSource(w);
        }
      }
    } else {
      for (const w of witnesses) rememberPageSource(w);
    }

    if (pythonAttempts) {
      if (value.ok !== true) return text;
      for (const w of witnesses) {
        admitSource(w);
        if (!opened.has(w.id)) {
          opened.set(w.id, {
            id: w.id,
            workspace: true,
            title: w.type === workbookAttemptType ? '已提交作答' : '学习依据',
            text: '本轮 Python 统计所用的记录。',
          });
        }
      }
      return JSON.stringify({ ...value, witnesses });
    }

    projectReadReceipts(name, args, value, witnesses, todoBasis?.source.id, {
      admit: admitSource,
      overview: w => overviewBasis.set(w.id, w),
      diagnose: () => ports.trackDiagnosis?.(),
      open: item => opened.set(item.id, { ...item, workspace: true }),
      openPage: rememberPageOpen,
      openRelation: rememberRelationOpen,
      openAnswer: w => openedAnswers.set(w.id, w),
    }, ports);

    const values: (typeof value)[] = name === 'open_learning' ? value.items ?? [] : [value];
    if (ports.beliefTools && (name === 'open_learning' || name === 'read_workspace')) {
      const citations = await ports.snapshot(async tx => {
        await ports.authorize(tx);
        const entries = [];
        for (const item of values) {
          const ref = ports.parseSourceRefV1(item.sourceRef);
          if (
            !ref ||
            item.ok === false ||
            (ref.anchor.kind !== 'whole' && ref.anchor.kind !== 'answer-slot') ||
            (typeof item.content !== 'string' && typeof item.content !== 'number')
          ) {
            continue;
          }
          const source = await ports.openObjectiveActivity(tx, factId(ref.fact.id));
          if (
            source?.ref.rev === ref.fact.rev &&
            witnesses.some(w => w.id === source.ref.id && w.rev === source.ref.rev && w.epoch === source.ref.accessEpoch)
          ) {
            entries.push(
              ...openedAnswerCitations(source as never, source.ref as never, String(item.content), ref.anchor.kind === 'answer-slot' ? ref.anchor.itemId : undefined),
            );
          }
        }
        return entries;
      });
      if (citations.length) {
        for (const citation of citations) beliefEvidence.set(`${citation.id}:${citation.anchor}`, citation);
        return JSON.stringify({ ...value, belief_evidence: citations });
      }
    }
    return text;
  }

  async function save(args: Record<string, unknown>, step: number, observation?: AgentHostWitness[]) {
    if (!isJson(args)) return ports.toolError('invalid_args', 'args', '请将保存字段放在一个 JSON 对象里。');
    const { id: target, rev: expected, ...fields } = args;
    if (target !== undefined && (typeof target !== 'string' || !ports.ulidExact.test(target))) {
      return ports.toolError('invalid_args', 'id', '新建省略 id。修改时使用已打开记录的 id。');
    }
    const id = typeof target === 'string' ? target : stableId('workspace-entry', ports.turn, String(step));
    const rev = target ? Math.max(produced.get(id) ?? 0, sources.get(id)?.rev ?? 0) || undefined : undefined;
    const reopen = { tool: 'open_learning', args: { refs: id }, why: '读取当前获准版本。' };
    if (target && !rev) return ports.toolError('evidence_not_opened', 'id', '先打开要修改的记录。', reopen);
    if (expected !== undefined && expected !== rev) return ports.toolError('version_conflict', 'rev', 'rev 与本轮读到的版本不符。', reopen);

    let entry: Record<string, unknown> = fields;
    let previousBasis: readonly { id: string; rev: number; epoch: string }[] = [];
    if (rev) {
      const original = await ports.readPinnedFactOrNull(factId(id), rev as Revision);
      if (!original) return ports.toolError('access_revoked', 'id', '要修改的记录当前不可读。');
      if (original.type !== ports.workspaceEntryType) {
        const hint = ports.workspaceAttemptTypes.includes(original.type)
          ? '要补充作答，请先用 read_workspace 打开原答，再新建 kind="annotation" 的批注。'
          : '要整理这份材料，请新建 kind="page" 的教材页。';
        return ports.toolError('invalid_args', 'id', `${hint} 省略 id，把原记录的 id 放入 links。`);
      }
      const { basis, ...savedFields } = ports.parseWorkspaceEntry(original.value);
      previousBasis = basis;
      entry = { ...savedFields, ...fields };
    }

    const witnesses = observation ? new Map(observation.map(w => [w.id, w])) : new Map(sources);
    for (const link of Array.isArray(entry.links) ? entry.links : []) {
      if (typeof link === 'string' && produced.has(link)) {
        const own = await ports.readPinnedFact(factId(link), produced.get(link) as Revision);
        witnesses.set(link, ports.toWitness(own));
      }
    }

    const changesEvidence = !rev || Object.hasOwn(fields, 'body') || Object.hasOwn(fields, 'links');
    if (
      changesEvidence &&
      (entry.kind === 'observation' || entry.kind === 'annotation') &&
      !(
        Array.isArray(entry.links) &&
        entry.links.some(
          link =>
            typeof link === 'string' &&
            (ports.jitBasis !== undefined
              ? openedAnswers.has(link)
              : opened.has(link) && ports.workspaceAttemptTypes.includes(sources.get(link)?.type ?? '')),
        )
      )
    ) {
      return ports.toolError('evidence_not_opened', 'links', '先打开原始作答，再把其 id 放入 links。');
    }

    const basisById = new Map<string, { id: string; rev: number; epoch: string }>(previousBasis.map(w => [w.id, w]));
    for (const w of witnesses.values()) {
      if (w.id !== id && !basisById.has(w.id)) basisById.set(w.id, { id: w.id, rev: w.rev, epoch: w.epoch });
    }
    for (const { id: sourceId, rev: sRev, epoch } of [...(ports.currentObject?.basis ?? []), ...writeBasis.values(), ...jitBasis]) {
      if (sourceId === id) continue;
      const previous = basisById.get(sourceId);
      if (previous && (previous.rev !== sRev || previous.epoch !== epoch)) {
        return ports.toolError('basis_stale', 'evidence_refs', '本轮关联的依据已有其他版本，请重新打开后再保存。');
      }
      basisById.set(sourceId, { id: sourceId, rev: sRev, epoch });
    }

    const key = commandId(stableId('workspace-command', ports.turn, String(step)));
    await ports.snapshot(ports.authorize);
    try {
      const receipt = await ports.saveWorkspaceCommand(key, {
        id,
        ...(rev !== undefined ? { expectedRev: rev } : {}),
        entry: entry as Json,
        basis: [...basisById.values()],
      });
      const written = receipt.wrote[0];
      if (written) {
        produced.set(written.id, written.rev);
        receipts.set(written.id, ports.workspaceStoredReceipt(written, entry, key, Boolean(observation)));
      }
      return JSON.stringify(ports.workspaceWriteResult(receipt.state, key, written, Boolean(observation)));
    } catch (error) {
      if (ports.isTeachingError(error)) throw error;
      if (isFactUnavailable(error)) {
        return ports.toolError('access_revoked', observation ? 'evidence_refs' : 'links', '写入所需的依据当前不可读。');
      }
      if (ports.isWorkspaceInputError(error)) {
        return ports.toolError(
          error.message.includes('来源版本') ? 'basis_stale' : 'invalid_args',
          observation ? 'evidence_refs' : undefined,
          error.message,
          observation && { tool: 'open_learning', args: { refs: observation.map(w => w.id) }, why: '重新核对作答和版本。' },
        );
      }
      if (isKernelErrorKind(error, 'revision_conflict')) {
        return ports.toolError('version_conflict', 'rev', '条目已更新。读取当前版本后重试。', reopen);
      }
      if (error instanceof Error && error.message === 'Only an unedited companion draft can be revised') {
        return ports.toolError('invalid_args', 'id', '该记录由学习者保留。可省略 id 新建条目，再用 links 关联。');
      }
      throw error;
    }
  }

  async function recordObservation(args: Record<string, unknown>, step: number) {
    const input = ports.parseObservationInput(args, value => Boolean(ports.parseLearningRef(value)));
    if ('ok' in input) return JSON.stringify(input);
    const evidence = new Map<string, AgentHostWitness>();
    for (const rawRef of input.refs) {
      const ref = ports.parseLearningRef(rawRef)!;
      const id = typeof ref === 'string' ? ref : ref.fact.id;
      const w = openedAnswers.get(id);
      if (!w || (typeof ref !== 'string' && (w.rev !== ref.fact.rev || w.type !== ref.fact.type))) {
        return ports.toolError('evidence_not_opened', 'evidence_refs', '请先打开这份原答。', {
          tool: 'open_learning',
          args: { refs: id },
          why: '用本轮实际读到的原答支持观察。',
        });
      }
      evidence.set(id, w);
    }
    return save({ kind: 'observation', title: input.title, body: input.text, links: [...evidence.keys()] }, step, [...evidence.values()]);
  }

  async function execute(
    name: string,
    args: Record<string, unknown>,
    step: number,
    priorRead?: Promise<unknown>,
    receiveImage?: (img: StudyImageT) => void,
  ) {
    if (name === 'mount_artifact' && ports.hasPresentationManifest) {
      if (Object.keys(args).some(key => !['view', 'predictionPrompt', 'sentenceBreaks', 'calcBindings'].includes(key))) {
        return ports.toolError('invalid_args', 'args', '仅支持 view、predictionPrompt、sentenceBreaks 和 calcBindings。');
      }
      const result = (await ports.mountArtifact(step, args)) as Record<string, unknown>;
      if (args.sentenceBreaks !== undefined && 'state' in result && result.state === 'done') {
        publishedFormalArtifact = true;
      }
      return JSON.stringify(result);
    }
    if (ports.narrowSaves && (name === 'save_workspace' || name === 'save_relation')) {
      return ports.toolError('tool_unavailable', 'name', '请按本轮目录选择保存工具。');
    }
    if (ports.narrowSaves && name === 'save_question' && saveQuestion) return JSON.stringify(await saveQuestion(args, step));
    const invalid = ports.validateToolArgs(ports.narrowSaves && name === 'save_edge' ? 'save_relation' : name, args);
    if (invalid) return JSON.stringify(invalid);
    if (name === 'record_observation') return recordObservation(args, step);
    if (name === 'save_page') return JSON.stringify(await savePage(args, step));
    if (name === (ports.narrowSaves ? 'save_edge' : 'save_relation')) return JSON.stringify(await saveRelation(args, step));
    return name === 'save_workspace' ? save(args, step) : read(name, args, step, priorRead, receiveImage);
  }

  return {
    ...(ports.narrowSaves ? { narrowSaves: ports.narrowSaves } : {}),
    ...(ports.hasPresentationManifest ? { presentationTool: ports.presentationTool } : {}),
    execute: (name: string, args: Record<string, unknown>, step: number, receiveImage?: (img: StudyImageT) => void) =>
      execute(name, args, step, undefined, receiveImage),
    preparePythonAttempts: async (args: Record<string, unknown>, step: number): Promise<PreparedPythonAttemptsT> =>
      JSON.parse(await read('python_attempts', args, step)),
    executeRead: execute,
    saveQuestion,
    openedBeliefEvidence({ id, rev, accessEpoch, anchor, excerpt }: ActivityCitation) {
      const hit = beliefEvidence.get(`${id}:${anchor}`);
      return hit?.rev === rev && hit.accessEpoch === accessEpoch && excerpt !== undefined && hit.excerpt.includes(excerpt);
    },
    knows: (id: string) => sources.has(id),
    publishedFormalArtifact: () => publishedFormalArtifact,
    reads: () => [...opened.values()],
    writes: () => [...receipts.values()],
    basis() {
      const basis = new Map([...ports.prior, ...sources.values(), ...overviewBasis.values()].map(w => [ports.proofKey(w), w]));
      for (const w of [...(ports.learningBasis?.() ?? []), ...writeBasis.values()]) basis.set(ports.proofKey(w), w);
      for (const w of jitBasis) basis.set(ports.proofKey(w), { ...w, writeBasis: true, jitBasis: true });
      return [...basis.values()];
    },
  };
}

export type { Manifest, ReadContext };
