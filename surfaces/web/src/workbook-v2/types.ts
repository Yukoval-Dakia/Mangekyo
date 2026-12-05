// Wave 3 独立做题台（workbook-v2）共享类型。
// 字段名与域 1 / 域 3 定稿契约严格一致；本目录只新建、不改既有文件。
import type {
  CodeCaseOutcomeWire,
  CodeCaseStatusWire,
  CodeLanguageWire,
  CodeSandboxExecutorKindWire,
  CodeSandboxProjectionWire,
  CodeSandboxRunReportWire,
  DualBacktraceEntryWire,
  DualBacktraceResultWire,
} from '@mangekyo/kernel';

type AssertAssignable<To, From extends To> = From;

export type AttachmentScope = 'inherit' | 'once';

export type AttachmentUploadState =
  | { phase: 'uploading'; progress: number }
  | { phase: 'error'; message: string }
  | { phase: 'done'; originalId: string; rev: number; url: string; mimeType: string; scope: AttachmentScope };

// 单题本地上传条目（提交前）。preview 用 objectURL，生命周期由组件管。
export type PendingAttachment = {
  localId: string;
  file: File;
  previewUrl: string;
  scope: AttachmentScope;
  state: AttachmentUploadState;
};

// POST /api/papers/:paperId/attachments 响应（域 1 定稿）。
export type AttachmentReceipt = {
  originalId: string;
  rev: number;
  url: string;
  mimeType: string;
  scope: AttachmentScope;
};

// POST /api/papers/:paperId/attempts 可携带的附件映射。
export type QuestionAttachmentsPayload = Record<
  string,
  readonly { originalId: string; rev: number }[]
>;

// 复盘只读响应中的附件（含实时权限重验）。
export type ReviewAttachment = {
  originalId: string;
  rev: number;
  url: string;
  available: boolean;
};
export type ReviewAttachmentsMap = Record<string, readonly ReviewAttachment[]>;

export type TakeawayUndoReceipt = { status: 'withdrawn'; id: string };
export type OwnWordsConceptWitness = { id: string; rev: number; accessEpoch: string };
export type TakeawaySaveReceipt = {
  id: string;
  rev: number;
  undo_token: string;
  sticky: true;
  purpose: readonly ['storage'] | 'storage';
};

// 能力 22 事前 L0 防剧透：open 返回的口诀本体。
export type OwnWordsOpening = { kind: 'own-words'; text: string; displayRef: string };

// 能力 22 交卷后原位对照回显。
export type TakeawayReview = {
  itemId: string;
  result: string;
  expected?: string | WorkbookV2Expected | null;
  explanation?: string | null;
  helpLevel?: 'independent' | 'hinted' | 'guided' | 'solution' | 'unknown' | number;
  text?: string | null;
  takeawayRev?: number;
  conceptId?: string;
  takeawaySavedAt?: string;
  submittedAt?: string;
  errorStage?: string | null;
};

// 把握度 1–5（完全选填）。
export type Confidence = 1 | 2 | 3 | 4 | 5;
export const CONFIDENCE_LABELS: Record<Confidence, string> = {
  1: '很没把握',
  2: '不太有把握',
  3: '有点把握',
  4: '比较有把握',
  5: '很有把握',
};

// 单题视图（对齐 WorkbookQuestionView 的三种作答形态 + bank 渲染槽 + 代码沙箱扩展）。
export type CodeSandboxExecutorKind = CodeSandboxExecutorKindWire;
export type CodeSandboxLanguage = CodeLanguageWire;
export type CodeSandboxCaseStatus = CodeCaseStatusWire;
export type CodeSandboxCaseOutcome = CodeCaseOutcomeWire;

export type CodeSandboxQualitativeDimension = {
  readonly dimension: string;
  readonly state: 'unknown';
  readonly countsTowardMastery: false;
  readonly reason: string;
};

export type CodeSandboxProjection = Omit<CodeSandboxProjectionWire, 'qualitativeDimensions'> & {
  readonly qualitativeDimensions: readonly CodeSandboxQualitativeDimension[];
};

export type CodeSandboxRunReport = {
  readonly criterionId?: string;
  readonly executorKind: string;
  readonly language: CodeSandboxLanguage;
  readonly runId?: string;
  readonly executedAtIso?: string;
  readonly state?: CodeSandboxProjectionWire['state'];
  readonly proportion?: number;
  readonly earned?: number;
  readonly maximum?: number;
  readonly passedCount?: number;
  readonly failedCount?: number;
  readonly totalCount?: number;
  readonly missingCaseIds?: readonly string[];
  readonly compileError?: string;
  readonly timedOut?: boolean;
  readonly totalDurationMs?: number;
  readonly durationMs?: number;
  readonly peakMemoryMb?: number;
  readonly results?: CodeSandboxRunReportWire['results'];
  readonly caseOutcomes?: readonly CodeSandboxCaseOutcome[];
  readonly qualitativeDimensions?: readonly (CodeSandboxQualitativeDimension | string)[];
};

type _CodeSandboxWireChecks = [
  AssertAssignable<CodeSandboxProjectionWire, CodeSandboxProjection>,
  AssertAssignable<CodeSandboxRunReport, CodeSandboxRunReportWire>,
];

export type CodeSandboxConfig = {
  readonly language?: CodeSandboxLanguage;
  readonly starterCode?: string;
  readonly slotId?: string;
  readonly path?: string;
  readonly templateCode?: string;
  readonly slotIds?: readonly string[];
  readonly timeLimitMs?: number;
  readonly memoryLimitMb?: number;
  readonly testCaseCount?: number;
};

export type TopologyInput = { readonly slotId: string; readonly path: string; readonly kind: 'diagram' | 'circuit' };

export type FocusedQuestion = { readonly blocks?: readonly unknown[] } & (
  | { id: string; kind: 'numeric'; prompt: string; unit: string | null; sharedMaterials?: readonly unknown[] }
  | { id: string; kind: 'exact'; prompt: string; selfCheck: boolean; sharedMaterials?: readonly unknown[] }
  | { id: string; kind: 'rubric'; prompt: string; rubricVersion: string; sharedMaterials?: readonly unknown[] }
  | {
      id: string;
      kind: 'bank';
      prompt: string;
      responseSchema?: unknown;
      sharedMaterials?: readonly unknown[];
      interaction?: unknown;
      topologyInputs?: readonly TopologyInput[];
      blocks?: readonly unknown[];
      requiresAssessmentConsent?: true;
      codeSandbox?: CodeSandboxConfig | boolean | undefined;
      codeLanguage?: CodeSandboxLanguage | string | undefined;
      codeTestSuite?: unknown;
      starterCode?: string | undefined;
    });

export type HintLadder = {
  readonly l1?: string;
  readonly l2?: string;
  readonly solution?: string;
};

export type WorkbookV2Detail = {
  id: string;
  revision?: number;
  title: string;
  savedAt?: string;
  sealedPractice?: boolean;
  questions: FocusedQuestion[];
  attempts?: WorkbookV2Attempt[];
  l0Sources?: Record<string, L0Source>;
  hintLadders?: Record<string, HintLadder>;
  masterFirst30s?: Record<string, {
    readonly problemEye: string;
    readonly candidateOpenings: readonly string[];
    readonly temptingDeadEnd: { readonly trap: string; readonly retreatSignal: string };
  }>;
};

export type ExamTimeValueState = 'steady' | 'fast-slip' | 'time-sink' | 'recovered-skip' | 'unknown';

export type ExamTimeValueItem = {
  readonly item_id: string;
  readonly position: number;
  readonly effective_duration_ms: number;
  readonly state: ExamTimeValueState;
};

export type ExamTimeValueView = {
  readonly paper: { readonly id: string; readonly rev: number };
  readonly attempt_ref: { readonly id: string; readonly rev: number };
  readonly method_version: 'plan/exam-pacing@2';
} & (
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'observed';
      readonly total_duration_ms: number;
      readonly items: readonly ExamTimeValueItem[];
      readonly summary: string;
    }
);

export type PreSubmitPitfall = {
  readonly text: string;
  readonly anchors: readonly { readonly itemId: string; readonly number: number }[];
};

export type PreSubmitRevisionPayload = {
  readonly draftRequestId: string;
  readonly paperRev: number;
  readonly itemId: string;
  readonly originalAnswer: string | readonly unknown[] | null;
};

export type WorkbookV2Attempt = {
  id: string;
  rev?: number;
  paperRev?: number;
  requestId: string;
  submittedAt: string;
  correctCount?: number;
  total?: number;
  answers?: Record<string, unknown>;
  feedback?: readonly WorkbookV2Feedback[];
  assessments?: readonly WorkbookV2Assessment[];
  correctionItemIds?: readonly string[];
  correctedItemIds?: readonly string[];
  questionAttachments?: ReviewAttachmentsMap;
  examTimeValue?: ExamTimeValueView;
  preSubmitRevised?: true;
  questions?: readonly FocusedQuestion[];
  formalAssessment?: {
    state: string;
    score?: { earned: number; maximum: number } | null;
    reason?: string;
    criteria?: readonly WorkbookFormalCriterion[];
  };
  dualBacktraceByQuestion?: Record<string, DualBacktraceResult>;
};

export type WorkbookMaterialAnchor = {
  readonly criterionRef: string;
  readonly paragraphId: string;
  readonly charSpan: readonly [number, number];
  readonly excerpt: string;
  readonly quote?: string;
  readonly materialQuote?: string;
};
export type WorkbookFormalCriterion = {
  readonly itemId: string;
  readonly criterionId: string;
  readonly outcome: string;
  readonly earned?: number | undefined;
  readonly maximum?: number | null | undefined;
  readonly grader_audit?: {
    readonly earned: number;
    readonly precisionMismatches: readonly { field: 'significantFigures' | 'decimalPlaces'; expected: number; actual: number | null }[];
  };
  readonly materialAnchors?: readonly WorkbookMaterialAnchor[] | undefined;
};
export type WorkbookV2Assessment = {
  id: string;
  questionId: string;
  verdict: 'correct' | 'partial' | 'incorrect' | 'pending';
  score?: { earned: number; maximum: number };
  errorStage?: string | null;
  feedback: string;
  evidence: readonly string[];
  trace?: readonly string[];
  rubricVersion?: string;
  assessedAt?: string;
  requestedModel?: string;
  reportedModel?: string;
  sandboxResult?: CodeSandboxProjection | CodeSandboxRunReport | null;
  codeSandboxResult?: CodeSandboxProjection | CodeSandboxRunReport | null;
};

export type WorkbookV2Expected =
  | { kind: 'numeric'; value: number; tolerance: number; unit: string | null }
  | { kind: 'exact'; values: string[] }
  | { kind: 'rubric'; rubric: string; rubricVersion: string };

export type WorkbookV2Feedback = {
  questionId: string;
  result: string;
  answer?: number | string | null;
  expected?: string | WorkbookV2Expected | null;
  explanation?: string | null;
  errorStage?: string | null;
  dualBacktrace?: DualBacktraceResult | null;
  sandboxResult?: CodeSandboxProjection | CodeSandboxRunReport | null;
  codeSandboxResult?: CodeSandboxProjection | CodeSandboxRunReport | null;
};

export type OpenedHintState = {
  text: string;
  displayRef: string;
  reported: boolean;
};

export type SavedTakeawayState = {
  id: string;
  undoToken: string;
  text: string;
};

// 引用到右侧同伴（Wave 1 抽屉）的回调载荷。
export type CompanionCitation =
  | { kind: 'question'; paperId: string; itemId: string; title: string; excerpt: string; focusLabel?: string | undefined; currentObject?: { kind: 'attempt' | 'page'; id: string; rev: number } | undefined }
  | { kind: 'attachment'; paperId: string; itemId: string; title: string; originalId: string; rev: number };

export type L0Source = {
  sourcePaperId: string;
  sourceAttempt: { id: string; rev: number };
  sourceItemId: string;
  issuance?: { id: string; rev: number } | string;
};

/* ---------- Wave Feature-4 · 错题双通道回溯（对齐 modules/content/dual-backtrace.ts） ---------- */

export type DualBacktraceHelpExposure =
  | 'none'
  | 'unexposed'
  | 'hint'
  | 'solution_seen'
  | 'worked_example'
  | 'assisted'
  | 'unknown';

export type DualBacktraceIndependentHelpExposure = 'none' | 'unexposed';

export type DualBacktraceMistakeMatchBasis =
  | 'error_stage'
  | 'concept'
  | 'archetype'
  | 'variant_family'
  | 'same_question';

export type DualBacktraceSuccessMatchBasis =
  | 'concept'
  | 'archetype'
  | 'variant_family'
  | 'same_question';

export type DualBacktraceTarget = {
  readonly questionId?: string;
  readonly conceptIds?: readonly string[];
  readonly archetypeIds?: readonly string[];
  readonly errorStage?: string | null;
  readonly chapterId?: string;
  readonly excludeAttemptId?: string;
};

export type DualBacktraceEvidence<Help extends DualBacktraceHelpExposure = DualBacktraceHelpExposure> = {
  readonly attemptId: string;
  readonly attemptRev?: number;
  readonly paperId?: string;
  readonly questionId: string;
  readonly questionRev?: number;
  readonly questionTitle?: string;
  readonly learnerAnswer?: string;
  readonly learnerQuote?: string;
  readonly helpExposure: Help;
  readonly submittedAt?: string;
  readonly durationMs?: number;
  readonly chapterId?: string;
  readonly chapterTitle?: string;
  readonly textbookPageId?: string;
  readonly sourceImageRef?: string;
  readonly provenance: 'learner_evidence';
};

export type DualBacktraceMistakeStrength = 'same_cause' | 'similar_clue';

export type DualBacktraceSimilarMistake = {
  readonly evidence: DualBacktraceEvidence<DualBacktraceHelpExposure>;
  readonly inference: {
    readonly errorStage: string | null;
    readonly mechanismSummary: string;
    readonly matchBasis: readonly DualBacktraceMistakeMatchBasis[];
    readonly matchStrength?: DualBacktraceMistakeStrength;
    readonly crossChapter: boolean;
    readonly provenance: 'system_inference';
  };
};

export type NearMissVerifyResult =
  | {
      readonly source: 'variant_pool';
      readonly questionId: string;
      readonly paperId: string;
      readonly paperHref: string;
      readonly errorStage?: string;
    }
  | {
      readonly source: 'pool_empty';
      readonly errorStage?: string;
      readonly fallback: {
        readonly action: 'author_mistake_variant';
        readonly sourceQuestionId?: string;
        readonly scheduledFollowupHours: number;
      };
    };

export type DualBacktraceIndependentSuccess = {
  readonly evidence: DualBacktraceEvidence<DualBacktraceIndependentHelpExposure>;
  readonly inference: {
    readonly transferBridge: string;
    readonly matchBasis: readonly DualBacktraceSuccessMatchBasis[];
    readonly crossChapter: boolean;
    readonly provenance: 'system_inference';
  };
};

export type FaultMicrocardDrip = {
  readonly dripId: string;
  readonly attemptId: string;
  readonly questionId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly errorStage: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
  readonly cardCount: 1 | 2;
  readonly caption: string;
  readonly revocable: true;
  readonly locksAdvancedTasks: false;
  readonly autoWritesMastery: false;
  readonly reentrySuggestion?: {
    readonly kind: 'reentry_isomorphic_variant';
    readonly conceptId: string;
    readonly reason: string;
  };
};

export type DualBacktraceResult = {
  readonly target?: DualBacktraceTarget;
  readonly similarMistakes: readonly DualBacktraceSimilarMistake[];
  readonly independentSuccesses: readonly DualBacktraceIndependentSuccess[];
  readonly excludedRevokedCount: number;
  readonly faultMicrocardDrips?: readonly FaultMicrocardDrip[];
};

type _DualBacktraceWireChecks = [
  AssertAssignable<DualBacktraceEntryWire, DualBacktraceSimilarMistake>,
  AssertAssignable<DualBacktraceEntryWire, DualBacktraceIndependentSuccess>,
  AssertAssignable<DualBacktraceResultWire, DualBacktraceResult & { readonly target: DualBacktraceTarget }>,
  AssertAssignable<Omit<DualBacktraceResultWire, 'target'>, DualBacktraceResult>,
];

export type DualBacktraceDrawerProps = {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly paperId: string;
  readonly questionId: string;
  readonly questionNumber?: number | undefined;
  readonly questionTitle?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly resource: import('../ui/useLiveResource').LiveResourceState<DualBacktraceResult>;
  readonly onCite?: ((citation: CompanionCitation) => void) | undefined;
  readonly onNavigateQuestion?: ((href: string) => void) | undefined;
};

export type SelfEvaluationVerdict = 'mastered' | 'partial' | 'need_help';
export type SelfEvaluationView = {
  verdict: SelfEvaluationVerdict;
  note?: string;
  recordedAt: string;
  attemptRef: { id: string; rev: number };
};
type AppealScore = { earned: number; maximum: number };
type AppealPriorAssessment = {
  verdict: string;
  feedback: string;
  score?: AppealScore;
  attemptRef: { id: string; rev: number };
  assessmentId?: string;
};
type AppealResolution = {
  outcome: 'upheld' | 'partially_upheld' | 'overturned';
  verdict: WorkbookV2Assessment['verdict'];
  score?: AppealScore;
  rationale: string;
  resolvedAt: string;
  model: string;
};
type AppealEntry = {
  reason: string;
  submittedAt: string;
  priorAssessmentSnapshot: AppealPriorAssessment;
} & ({ status: 'pending'; message?: string } | { status: 'resolved'; resolution: AppealResolution });
export type AppealView = AppealEntry & { stale: boolean; history: readonly AppealEntry[] };
export type WorkbookReviewActions = {
  selfEvaluations: Record<string, SelfEvaluationView>;
  appeals: Record<string, AppealView>;
};
