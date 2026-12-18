// Zero-dependency pipeline bus, domain model, and canonical evidence slice v1 contracts.
import type {
  CommandId,
  CommandReceipt,
  FactId,
  FactRef,
  FactSnapshot,
  Json,
  JsonObject,
  Revision,
  Tick,
} from './primitives.ts';
import type { GuidedToolError, ToolError, ToolErrorCode, ToolNext } from './tool-error.ts';

export type { GuidedToolError, ToolError, ToolErrorCode, ToolNext };

// Scope, recipient and the default query projection are bound by the host.
export type BusRef = { readonly id: FactId; readonly accessEpoch?: Tick; readonly type?: string } & (
  | { readonly mode: 'pinned'; readonly rev: Revision }
  | { readonly mode: 'following'; readonly rev?: Revision }
);

export type BusWitness = FactRef & {
  readonly type: string;
  readonly mode: 'pinned' | 'following';
  readonly accessEpoch: Tick;
};

export type BusHandleId = `@res_${string}`;

export type BusHandleEntry = {
  readonly handle: BusHandleId;
  readonly id: FactId;
  readonly rev: Revision;
  readonly type: string;
  readonly bytes: number;
  readonly preview: string;
  readonly content: string;
};

export type BusEdgeHopFilter = {
  readonly fromIds: readonly FactId[];
  readonly edgeType?: string;
  readonly kinds?: readonly string[];
  readonly maxHops?: 1 | 2;
};

export type BusResolveOptions = {
  readonly expandEdges?: {
    readonly edgeType?: string;
    readonly kinds?: readonly string[];
    readonly hops?: 1 | 2;
  };
  readonly materializeThresholdBytes?: number;
  readonly overlay?: (snapshot: FactSnapshot) => Promise<JsonObject | undefined> | JsonObject | undefined;
};

export type CatalogPart = { readonly kind: 'block' | 'item' | 'region'; readonly id: string };
export type CatalogRequest = {
  readonly version: 1;
  readonly cursor?: string;
} & (
  | { readonly view: 'objects'; readonly kinds?: readonly string[] }
  | { readonly view: 'parts'; readonly objectId: FactId; readonly rev?: Revision; readonly part?: CatalogPart }
  | { readonly view: 'edges'; readonly anchor: FactId; readonly direction: 'in' | 'out'; readonly relations?: readonly string[] }
  | { readonly view: 'evidence'; readonly conceptId?: FactId; readonly activityId?: FactId;
      readonly itemId?: string; readonly since?: string; readonly through?: string }
);
export type CatalogObservation = {
  readonly kind: string; readonly activityId: FactId; readonly itemId: string;
  readonly conceptId?: FactId; readonly occurredAt?: string;
  readonly track: 'independent' | 'assisted' | 'context';
  readonly outcome?: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly helpLevel: string;
};
export type CatalogEntry = {
  readonly source: BusWitness;
  readonly part?: CatalogPart;
  readonly edge?: {
    readonly relation: string;
    readonly from: BusWitness & { readonly part?: CatalogPart };
    readonly to: BusWitness & { readonly part?: CatalogPart };
  };
  readonly event?: CatalogObservation;
  readonly availableActions: readonly ('resolve' | 'openEvidence')[];
};
export type CatalogPage = {
  readonly version: 1;
  readonly entries: readonly CatalogEntry[];
  readonly nextCursor?: string;
  readonly asOf: string;
  readonly coverage: 'complete' | 'partial' | 'pending' | 'unverified';
  readonly freshness: 'current' | 'waiting';
};

export type BusReadResult<T> = {
  readonly catalog?: CatalogPage;
  readonly items: readonly T[];
  readonly witnesses: readonly BusWitness[];
  /** Traversed edges and their verified sources, plus neighbors opened by resolve. */
  readonly expandedWitnesses?: readonly BusWitness[];
  /** Large projections may appear only in handles, while their references remain in witnesses. */
  readonly handles?: Readonly<Record<BusHandleId, Omit<BusHandleEntry, 'content'>>>;
};

export type BusQuery = {
  readonly catalog?: CatalogRequest;
  readonly types: readonly string[];
  readonly limit?: number;
  readonly textQuery?: string;
  readonly vector?: readonly number[];
  readonly edgeHop?: BusEdgeHopFilter;
  readonly spoilerFilter?: (snapshot: FactSnapshot) => boolean;
};

export type BusMutation = {
  readonly deletionWatermark?: string;
  readonly id: CommandId;
  readonly type: string;
  readonly input: Json;
  readonly targetId?: FactId;
  readonly expectedRev?: Revision;
  readonly autonomyTier?: 1 | 2 | 3 | 4;
};

export type BusMutationOutcome<Receipt = CommandReceipt> =
  | {
    readonly ok: true;
    readonly autonomy: 'green' | 'yellow' | 'red';
    readonly receipt?: Receipt;
    readonly undoToken?: CommandId;
    readonly proposalId?: CommandId;
    readonly confirmationRequired?: boolean;
    readonly warnings?: readonly string[];
  }
  | GuidedToolError;

export type PipelineBus<Projection, Preset, Mutation = BusMutation, Receipt = CommandReceipt> = {
  query(filter: BusQuery): Promise<BusReadResult<Projection>>;
  resolve(refs: readonly BusRef[], preset: Preset, options?: BusResolveOptions): Promise<BusReadResult<Projection>>;
  mutate(command: Mutation): Promise<Receipt>;
  mutateSafe?(
    command: BusMutation,
    fallbackNext?: { readonly tool: string; readonly args: JsonObject },
  ): Promise<BusMutationOutcome<Receipt>>;
  openHandle?(handle: BusHandleId): Promise<BusHandleEntry | undefined>;
};

// The owning module supplies its parsed block bodies, frozen items and typed anchors.
export type Asset<Unit, Block> = Unit & { readonly blocks: readonly Block[] };

export type Activity<Item, Modality extends string = string> = {
  readonly modality: Modality;
  readonly items: readonly Item[];
};

export type Edge<Ref, Kind extends string = string> = {
  readonly from_ref: Ref;
  readonly to_ref: Ref;
  readonly kind: Kind;
  readonly basis: readonly BusWitness[];
  readonly author: 'learner' | 'companion';
  readonly confidence: number | null;
  readonly sticky: boolean;
};

export type BeliefTime = {
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly recordedAt: string;
  readonly supersededAt: string | null;
};

export type RefusalBoundary = {
  readonly goal: string;
  readonly intent_key: string;
  readonly reopen_condition: { readonly kind: 'learner_request' } | { readonly kind: 'at'; readonly at: string };
};

type Belief<Scope, Evidence> = BeliefTime & {
  readonly text: string;
  readonly scope: Scope;
  readonly evidence_refs: readonly [Evidence, ...Evidence[]];
  readonly sticky: boolean;
};

export type Directive<Scope, Evidence> = Belief<Scope, Evidence> & { readonly category: 'directive' } & (
  | { readonly kind: 'preference' | 'statement' }
  | { readonly kind: 'state'; readonly validTo: string }
  | { readonly kind: 'refusal'; readonly refusal: RefusalBoundary }
);

export type Hypothesis<Scope, Evidence> = Belief<Scope, Evidence> & {
  readonly category: 'hypothesis';
  readonly kind: 'misconception' | 'metacognitive_habit' | 'observation' | 'memoryAssertion';
  readonly status: 'tentative' | 'supported' | 'disputed' | 'improving' | 'retired' | 'relapsed';
};

export type Experience<Ref, Outcome> = {
  readonly runId: string;
  readonly objective: string;
  readonly strategyId: string | null;
  readonly actionRefs: readonly Ref[];
  readonly observationRefs: readonly Ref[];
  readonly outcome: Outcome;
  readonly verificationRefs: readonly Ref[];
  readonly userFeedbackRefs: readonly Ref[];
  readonly latencyMs: number | null;
  readonly tokenCost: number | null;
};

export type Playbook<Step, Evidence> = {
  readonly version: number;
  readonly preconditions: readonly string[];
  readonly strategy_steps: readonly Step[];
  readonly counterexamples: readonly Evidence[];
  readonly exit_conditions: readonly string[];
};

type Dimensions = {
  readonly representation?: string;
  readonly context?: string;
  readonly method?: string;
};

type ItemNovelty = 'same' | 'isomorphic' | 'transfer';
type ItemHelpLevel = 'independent' | 'hinted' | 'hint_l1' | 'hint_l2' | 'solution_seen';

type ExamPacingEvidence = {
  readonly paper_key?: string;
  readonly scale_key?: string;
  readonly score?: { readonly earned: number; readonly maximum: number };
};

export type ExamPacingItemEvidenceV1 = {
  readonly attempt_ref: { readonly id: string; readonly rev: number };
  readonly paper_key: string;
  readonly item_id: string;
  readonly position: number;
  readonly item_count: number;
  readonly estimated_duration_ms?: number;
} & (
  | { readonly skipped: true; readonly returned?: true }
  | { readonly skipped?: never; readonly returned?: never }
) & (
  | { readonly scale_key: string; readonly score: { readonly earned: number; readonly maximum: number } }
  | { readonly scale_key?: never; readonly score?: never }
);

export type EvidenceEventV1 = Dimensions & {
  readonly ref: string;
  readonly rev: number;
  readonly occurred_at: string;
  readonly concept_ids: readonly string[];
  readonly item_novelty: ItemNovelty;
  readonly outcome: 'correct' | 'incorrect' | 'unknown';
  readonly claim_ids: readonly string[];
  readonly score_norm?: number;
  readonly effective_duration_ms?: number;
  readonly confidence?: number;
  readonly error_stage?: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
} & (
  | { readonly help_level: ItemHelpLevel; readonly exam_pacing?: ExamPacingEvidence; readonly exam_pacing_item?: never }
  | {
    readonly help_level: 'unknown';
    readonly exam_pacing: ExamPacingEvidence;
    readonly outcome: 'unknown';
    readonly concept_ids: readonly [];
    readonly exam_pacing_item?: never;
  }
  | {
    readonly help_level: 'unknown';
    readonly exam_pacing_item: ExamPacingItemEvidenceV1;
    readonly exam_pacing?: never;
    readonly outcome: 'unknown';
    readonly concept_ids: readonly [];
    readonly claim_ids: readonly [];
    readonly score_norm?: never;
  }
);

export type EvidenceCandidateV1 = Dimensions & {
  readonly ref: string;
  readonly concept_ids: readonly string[];
  readonly item_novelty: ItemNovelty;
  readonly est_min: number;
};

// JSON at the Python boundary. Absence of a witnessed observation can be explained
// without encoding it as assisted, independent, correct or incorrect.
export type CanonicalEvidenceSliceV1 = {
  readonly clock_watermark: string;
  readonly as_of_at: string;
  readonly events: readonly EvidenceEventV1[];
  readonly omissions?: readonly { readonly ref: { readonly id: string; readonly rev: number }; readonly reason: string }[];
  readonly constraints: {
    readonly budget_min: number | null;
    readonly locks: readonly string[];
    readonly deadlines: readonly { readonly ref: string; readonly at: string }[];
    readonly exam_horizon_days?: number | null;
  };
  readonly candidate_pool: readonly EvidenceCandidateV1[];
};
