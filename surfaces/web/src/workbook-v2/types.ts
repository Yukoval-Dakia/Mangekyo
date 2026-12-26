import type {
  CodeCaseOutcomeWire,
  CodeCaseStatusWire,
  CodeLanguageWire,
  CodeSandboxProjectionWire,
  CodeSandboxRunReportWire,
} from '@mangekyo/kernel';
import type { ReadingContextEntry } from '../paper-reading-capsule.tsx';

export type {
  CodeCaseOutcomeWire, CodeCaseStatusWire, CodeLanguageWire, CodeSandboxProjectionWire, CodeSandboxRunReportWire, ReadingContextEntry,
};

export type RevisionRef = { readonly id: string; readonly rev: number };
export type ScorePair = { earned: number; maximum: number };
export type Confidence = 1 | 2 | 3 | 4 | 5;

export type AttachmentScope = 'inherit' | 'once';
export type AttachmentReceipt = {
  originalId: string;
  rev: number;
  url: string;
  mimeType: string;
  scope: AttachmentScope;
};
export type AttachmentUploadState =
  | { phase: 'uploading'; progress: number }
  | { phase: 'error'; message: string }
  | ({ phase: 'done' } & AttachmentReceipt);
export type PendingAttachment = {
  localId: string;
  file: File;
  previewUrl: string;
  scope: AttachmentScope;
  state: AttachmentUploadState;
};
export type QuestionAttachmentsPayload = Record<string, readonly { originalId: string; rev: number }[]>;
export type ReviewAttachment = { originalId: string; rev: number; url: string; available: boolean };
export type ReviewAttachmentsMap = Record<string, readonly ReviewAttachment[]>;

export type OwnWordsConceptWitness = { id: string; rev: number; accessEpoch: string };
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

export type CodeTraceFrameWire = {
  readonly caseId: string;
  readonly line: number;
  readonly event: 'line' | 'return' | string;
  readonly variables: Readonly<Record<string, unknown>>;
};
export type CodeSandboxResultWire =
  | (CodeSandboxProjectionWire & { readonly verdict?: 'passed' | 'failed' | 'unknown'; readonly traceFrames?: readonly CodeTraceFrameWire[] })
  | (CodeSandboxRunReportWire & { readonly verdict?: 'passed' | 'failed' | 'unknown'; readonly traceFrames?: readonly CodeTraceFrameWire[] })
  | null;
export type CodePublicSampleResult = {
  readonly available: boolean;
  readonly publicCaseCount: number;
  readonly sandboxResult?: CodeSandboxResultWire;
  readonly message?: string;
};
export type CodeSandboxConfig = {
  readonly language?: CodeLanguageWire;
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
type QuestionBase = {
  readonly diagramOverlay?: Extract<
    import('../../../../modules/activity/views/workbook-values').WorkbookQuestionView, { kind: 'numeric' }
  >['diagramOverlay'];
  choice?: { multiple: boolean; options: readonly { label: string; text: string }[] } | null;
  readonly conceptIds?: readonly string[];
  id: string;
  prompt: string;
  sharedMaterials?: readonly unknown[];
  readonly blocks?: readonly unknown[];
  readonly readingContext?: ReadingContextEntry[];
  readonly sourceQuestionRef?: RevisionRef;
};
export type FocusedQuestion = QuestionBase & (
  | { kind: 'numeric'; unit: string | null }
  | { kind: 'exact'; selfCheck: boolean }
  | { kind: 'rubric'; rubricVersion: string }
  | {
      kind: 'bank';
      responseSchema?: unknown;
      interaction?: unknown;
      topologyInputs?: readonly TopologyInput[];
      requiresAssessmentConsent?: true;
      codeSandbox?: CodeSandboxConfig | boolean | undefined;
      codeLanguage?: CodeLanguageWire | string | undefined;
      codeTestSuite?: unknown;
      starterCode?: string | undefined;
    }
);

export type StuckReorientation = {
  readonly line: string;
  readonly exits: { bypass: string; push: string };
  readonly token: string;
};
export type HintLadder = {
  readonly l1?: string; readonly l2?: string; readonly solution?: string;
  readonly available?: readonly ('l2' | 'solution')[];
};
export type MasterFirst30sWire = {
  readonly problemEye: string;
  readonly candidateOpenings: readonly string[];
  readonly temptingDeadEnd: { readonly trap: string; readonly retreatSignal: string };
} | { readonly source: 'explanation'; readonly prompt: string; readonly explanation: string };

export type WorkbookV2Detail = {
  id: string;
  revision?: number;
  title: string;
  sealedPractice?: boolean;
  examMode?: boolean;
  inhibitionGraduation?: { attemptId: string; itemId: string; text: string };
  questions: FocusedQuestion[];
  attempts?: WorkbookV2Attempt[];
  l0Sources?: Record<string, L0Source>;
  hintLadders?: Record<string, HintLadder>;
  masterFirst30s?: Record<string, MasterFirst30sWire>;
};

export type ExamTimeValueState = 'steady' | 'fast-slip' | 'time-sink' | 'recovered-skip' | 'unknown';
export type ExamTimeValueView = {
  readonly paper: RevisionRef;
  readonly attempt_ref: RevisionRef;
  readonly method_version: 'plan/exam-pacing@2';
} & (
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'observed';
      readonly total_duration_ms: number;
      readonly items: readonly { readonly item_id: string; readonly position: number; readonly effective_duration_ms: number; readonly state: ExamTimeValueState }[];
      readonly summary: string;
    }
);

export type PreSubmitPitfall = {
  readonly showBeforeAnswer?: true;
  readonly text: string;
  readonly anchors: readonly { readonly itemId: string; readonly number: number }[];
};

type PacingLine = {
  readonly attemptId: string;
  readonly attemptRev: number;
  readonly position: number;
  readonly summaryLabel: string;
};
export type PacingReminder = RevisionRef & { readonly paperId: string; readonly line: string; readonly attemptId: string };
export type ExamPacingMirror = {
  readonly formalProcesses?: readonly RevisionRef[];
  readonly status: 'ready' | 'unknown';
  readonly positiveStrategyExamples: readonly PacingLine[];
  readonly bottleneckItems: readonly PacingLine[];
  readonly crossAttemptTradeoffs: readonly {
    readonly attemptId: string;
    readonly attemptRev: number;
    readonly previousAttemptId: string;
    readonly previousSubmittedAt: string;
    readonly slowerAttemptId: string;
    readonly fasterAttemptId: string;
    readonly summaryLabel: string;
  }[];
  readonly activeReminder?: PacingReminder;
};

export type WorkbookMaterialAnchor = {
  readonly criterionRef: string;
  readonly paragraphId: string;
  readonly charSpan: readonly [number, number];
  readonly excerpt: string;
  readonly quote?: string;
  readonly materialQuote?: string;
};
export type WorkbookCheck = {
  readonly criterion: string; readonly status: 'met' | 'unmet' | 'partial' | 'pending';
  readonly evidence: string; readonly quote?: string; readonly reference?: string;
  readonly earned?: number; readonly possible?: number; readonly stepRef?: string; readonly errorStage?: string;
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

export type VerifiableCheckState = 'met' | 'gap' | 'unknown';
export type WorkbookV2VerifiableCheck = {
  readonly checkId: string;
  readonly label: string;
  readonly state: VerifiableCheckState;
  readonly observation: string;
  readonly anchor?: { readonly quote: string };
  readonly followUpPrompt?: string;
};
export type WorkbookV2UngradableDimension = {
  readonly dimension: string;
  readonly state: 'unknown';
  readonly countsTowardMastery: false;
  readonly reason: string;
};
export type WorkbookV2CritiqueRecheck = {
  readonly previousQuote?: string;
  readonly checkId: string;
  readonly revisedQuote: string;
  readonly state: VerifiableCheckState;
  readonly observation: string;
  readonly followUpPrompt?: string;
  readonly checkedAt: string;
};
export type WorkbookV2Critique = {
  readonly verifiableChecks: readonly WorkbookV2VerifiableCheck[];
  readonly ungradableDimensions: readonly WorkbookV2UngradableDimension[];
  readonly rechecks?: readonly WorkbookV2CritiqueRecheck[];
};
export type WorkbookV2Assessment = {
  id: string;
  questionId: string;
  verdict: 'correct' | 'partial' | 'incorrect' | 'pending';
  score?: ScorePair;
  errorStage?: string | null;
  feedback: string;
  evidence: readonly string[];
  trace?: readonly string[];
  sandboxResult?: CodeSandboxResultWire;
  codeSandboxResult?: CodeSandboxResultWire;
  critique?: WorkbookV2Critique;
  checks?: readonly WorkbookCheck[];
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
  sandboxResult?: CodeSandboxResultWire;
  codeSandboxResult?: CodeSandboxResultWire;
};
export type StepVerdictWire = {
  readonly stepIndex: number; readonly stepText: string;
  readonly status: 'valid' | 'first_divergence' | 'carried_forward_valid' | 'unknown';
  readonly tentative?: boolean;
  readonly minimalQuestion?: string | undefined; readonly affectedByStep?: number | undefined;
};

export type WorkbookV2CorrectionSummary = {
  readonly id: string;
  readonly correctedAnswer?: string | number | null;
  readonly verdict?: 'correct' | 'incorrect' | 'partial' | 'self-check' | 'pending';
  readonly note?: string;
  readonly correctedAt: string;
};

export type WorkbookV2Attempt = {
  focusIds?: readonly string[];
  redoUnavailable?: boolean;
  teaching?: boolean;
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
  stepVerdicts?: Readonly<Record<string, readonly StepVerdictWire[]>>;
  correctionItemIds?: readonly string[];
  correctedItemIds?: readonly string[];
  corrections?: Readonly<Record<string, WorkbookV2CorrectionSummary>>;
  questionAttachments?: ReviewAttachmentsMap;
  examTimeValue?: ExamTimeValueView;
  questions?: readonly FocusedQuestion[];
  legacyAssessmentQueued?: true;
  formalAssessment?: {
    state: string;
    score?: ScorePair | null;
    reason?: string;
    criteria?: readonly WorkbookFormalCriterion[];
    receipts?: readonly { itemId: string; criterionId: string; checks?: readonly WorkbookCheck[] }[];
    result?: { outcomes: readonly { itemId: string; state: string; reason?: string }[] };
  };
};

export type OpenedHintState = { text: string; displayRef: string; reported: boolean };
export type SavedTakeawayState = { id: string; undoToken: string; text: string };
export type CompanionCitation =
  | {
      kind: 'question'; paperId: string; paperRev?: number | undefined; itemId: string; title: string; excerpt: string;
      focusLabel?: string | undefined;
      currentObject?: { kind: 'attempt' | 'page'; id: string; rev: number } | undefined;
    }
  | { kind: 'attachment'; paperId: string; itemId: string; title: string; originalId: string; rev: number };
export type L0Source = {
  sourcePaperId: string;
  sourceAttempt: RevisionRef;
  sourceItemId: string;
  issuance?: RevisionRef | string;
};

export type DualBacktraceHelpExposure = 'none' | 'unexposed' | 'hint' | 'solution_seen' | 'worked_example' | 'assisted' | 'unknown';
export type DualBacktraceEvidence<Help extends DualBacktraceHelpExposure = DualBacktraceHelpExposure> = {
  readonly attemptId: string;
  readonly paperId?: string;
  readonly itemId?: string;
  readonly questionId: string;
  readonly questionTitle?: string;
  readonly learnerAnswer?: string;
  readonly learnerQuote?: string;
  readonly helpExposure: Help;
  readonly submittedAt?: string;
  readonly chapterTitle?: string;
  readonly sourceImageRef?: string;
};
export type DualBacktraceResult = {
  readonly target?: { readonly questionId?: string; readonly conceptIds?: readonly string[] };
  readonly similarMistakes: readonly {
    readonly evidence: DualBacktraceEvidence;
    readonly inference: { readonly errorStage: string | null; readonly mechanismSummary: string; readonly crossChapter: boolean };
  }[];
  readonly independentSuccesses: readonly {
    readonly evidence: DualBacktraceEvidence<'none' | 'unexposed'>;
    readonly inference: { readonly transferBridge: string; readonly crossChapter: boolean };
  }[];
  readonly excludedRevokedCount: number;
  readonly faultMicrocardDrips?: readonly FaultMicrocardDrip[];
  readonly transferBridge?: {
    readonly lines: readonly [string, string]; readonly traceLabel: '看当年那步原迹';
    readonly traceTarget: {
      readonly attemptId: string; readonly questionId: string;
      readonly paperId?: string; readonly materialId?: string; readonly itemId?: string;
    };
  } | null;
};
export type NearMissVerifyResult =
  | { readonly source: 'variant_pool'; readonly questionId: string; readonly paperId: string; readonly paperHref: string; readonly errorStage?: string }
  | { readonly source: 'pool_empty'; readonly errorStage?: string; readonly fallback: { readonly action: 'author_mistake_variant'; readonly sourceQuestionId?: string; readonly scheduledFollowupHours: number } };
export type FaultMicrocardDrip = {
  readonly dripId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly cardCount: 1 | 2;
  readonly caption: string;
  readonly revocable: true;
  readonly locksAdvancedTasks: false;
  readonly autoWritesMastery: false;
};

export type SelfEvaluationVerdict = 'mastered' | 'partial' | 'need_help';
export type SelfEvaluationView = { verdict: SelfEvaluationVerdict; note?: string; recordedAt: string; attemptRef: RevisionRef };
type AppealEntry = {
  reason: string;
  submittedAt: string;
  priorAssessmentSnapshot: { verdict: string; feedback: string; score?: ScorePair; attemptRef: RevisionRef; assessmentId?: string };
} & (
  | { status: 'pending'; message?: string }
  | {
      status: 'resolved';
      resolution: {
        outcome: 'upheld' | 'partially_upheld' | 'overturned';
        verdict: WorkbookV2Assessment['verdict'];
        score?: ScorePair;
        rationale: string;
        resolvedAt: string;
        model: string;
      };
    }
);
export type AppealView = AppealEntry & { stale: boolean; history: readonly AppealEntry[] };
export type WorkbookReviewActions = { selfEvaluations: Record<string, SelfEvaluationView>; appeals: Record<string, AppealView> };
