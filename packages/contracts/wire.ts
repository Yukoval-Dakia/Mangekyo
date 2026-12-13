// Zero-dependency wire contracts for cognition, diagnostics, sandboxes, gardening, and analytics.
import type { Json, JsonObject } from './primitives.ts';
import type { CanonicalEvidenceSliceV1, EvidenceEventV1 } from './pipeline.ts';

export type EvidenceFactRefV2 = { readonly id: string; readonly rev: number };

export type EvidenceInputRefV2 = {
  readonly slot_id: string;
  readonly path: string;
};

export type CriterionKcLinkV2 = {
  readonly kc_id: string;
  readonly weight: number;
  readonly role: 'target' | 'prerequisite';
  readonly source: 'authored' | 'verified_edge' | 'question_fallback';
};

export type CriterionObservationV2 = {
  readonly criterion_id: string;
  readonly input_refs: readonly EvidenceInputRefV2[];
  readonly earned: number | null;
  readonly maximum: number | null;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly score_norm?: number;
  readonly interaction?: 'conjunctive' | 'compensatory';
  readonly kc_links: readonly CriterionKcLinkV2[];
  readonly evaluator: { readonly id: string; readonly version: string };
  readonly error_stage?: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
};

export type DiagnosticItemModelV2 = {
  readonly discrimination: number;
  readonly difficulty: number;
  readonly guess: number;
  readonly slip: number;
  readonly source: 'calibrated' | 'population_prior';
};

export type EvidenceEventV2 = EvidenceEventV1 & {
  readonly fact_ref: EvidenceFactRefV2;
  readonly item_id?: string;
  readonly criteria?: readonly CriterionObservationV2[];
  readonly attribution_status: 'criterion' | 'single_kc_fallback' | 'question_fallback' | 'unknown';
  readonly item_model?: DiagnosticItemModelV2;
};

export type KliProfileV2 =
  | 'memory_discrimination'
  | 'procedural_fluency'
  | 'principle_intuition'
  | 'open_construction';
export type StudyStageV2 = 'learned' | 'current' | 'not_started' | 'excluded';
export type TargetLevelV2 = 'school' | 'exam' | 'selective' | 'olympiad';

export type ConceptGraphNodeV2 = {
  readonly kc_id: string;
  readonly kli_profile: KliProfileV2;
  readonly study_stage?: StudyStageV2;
  readonly target_level?: TargetLevelV2;
};

export type ConceptGraphEdgeV2 = {
  readonly from_kc_id: string;
  readonly to_kc_id: string;
  readonly kind: 'prereq_of' | 'confuses_with' | 'subskill_of';
  readonly weight: number;
  readonly verified: boolean;
  readonly ref: EvidenceFactRefV2;
};

export type EvidenceCandidateV2 = CanonicalEvidenceSliceV1['candidate_pool'][number] & {
  readonly item_id?: string;
  readonly item_model?: DiagnosticItemModelV2;
  readonly criteria?: readonly CriterionKcLinkV2[];
};

export type CanonicalEvidenceSliceV2 = {
  readonly schema_version: 'v2';
  readonly clock_watermark: string;
  readonly as_of_at: string;
  readonly authorization: {
    readonly purpose: readonly string[];
    readonly recipient_id: string;
    readonly inputs: readonly {
      readonly ref: EvidenceFactRefV2;
      readonly access_epoch: string;
      readonly mode: 'pinned' | 'following' | 'asof';
      readonly sticky: boolean;
    }[];
  };
  readonly concept_graph?: {
    readonly nodes: readonly ConceptGraphNodeV2[];
    readonly edges: readonly ConceptGraphEdgeV2[];
  };
  readonly events: readonly EvidenceEventV2[];
  readonly omissions?: readonly {
    readonly ref: EvidenceFactRefV2;
    readonly item_id?: string;
    readonly reason: string;
  }[];
  readonly constraints: CanonicalEvidenceSliceV1['constraints'];
  readonly candidate_pool: readonly EvidenceCandidateV2[];
};

export type CognitionControlStateV6 = {
  readonly mu: number;
  readonly var: number;
  readonly sigma2: number;
  readonly mu_dot: number;
  readonly s_long: number;
  readonly s_short: number;
  readonly r_long: number;
  readonly r_short: number;
  readonly r_mrr: number;
  readonly i_enc: number;
  readonly i_ret: number;
  readonly n_indep: number;
  readonly max_interval_days: number;
  readonly cramming_risk: boolean;
  readonly exam_urgency: number;
  readonly dominant_error_stage?: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
  readonly crossing_at?: string;
};

export type EnvPolicyV6 = {
  readonly knowledge_form: string;
  readonly local_scale: 'collapsed' | 'expanded' | 'blank' | 'rethickening';
  readonly micro_response: 'silent' | 'hint' | 'counterexample' | 'fast_lane';
  readonly explanation_depth?: 'retrieval_cue' | 'minimal_contrast' | 'full_derivation';
  readonly representation_shift?: boolean;
  readonly prereq_bridge?: string;
  readonly interleave_mode?: 'contrast_pair' | 'neutral';
  readonly action?: 'silent' | 'counterexample' | 'retrieval_cue' | 'representation_shift' | 'micro_etude' | 'neutral_probe';
  readonly etude?: { readonly criterion_id: string; readonly seconds: number };
};

export type RankedProbeV6 = {
  readonly ref: string;
  readonly concept_ids: readonly string[];
  readonly mi_bits: number;
  readonly mi_per_min: number;
  readonly est_min: number;
  readonly lane: 'due_urgent' | 'high_uncertainty' | 'fire_maintenance';
  readonly reason_code: string;
};

export type StoppingSignalV6 = {
  readonly stop_recommended: boolean;
  readonly reason: string;
  readonly fatigue_kind?: 'rush' | 'slow' | null;
  readonly due_count: number;
  readonly high_uncertainty_count: number;
  readonly exam_urgent_count: number;
};

export type ModelCompetitionOutputV1 = {
  readonly state: 'observed' | 'unknown';
  readonly competing_models: readonly {
    readonly model_id: string;
    readonly label: string;
    readonly sprt_state: 'unsupported' | 'plausible' | 'dominant';
    readonly log_likelihood_ratio: number;
    readonly evidence_count: number;
  }[];
  readonly camouflage_zone: boolean;
  readonly low_load_passes: number;
  readonly high_load_passes: number;
  readonly relapse_state: 'unknown' | 'suppressed_low_load' | 'inhibited_under_load';
  readonly evidence_refs: readonly EvidenceFactRefV2[];
  readonly reason?: string;
};

export type MasteryBeliefV2Common = {
  readonly kc_id: string;
  readonly kli_profile: KliProfileV2;
  readonly joint_diagnostics?: readonly {
    readonly kc_ids: readonly string[];
    readonly status: 'localized' | 'unlocalized' | 'truncated';
    readonly covariance_ref?: string;
  }[];
  readonly frontier?: readonly { readonly kc_id: string; readonly score: number }[];
  readonly parameter_fit?: {
    readonly fit_status: 'prior_locked' | 'intercept_adapted' | 'regularized_map' | 'individualized_map' | 'unknown';
    readonly effective_evidence: number;
    readonly parameter_bounds: Record<string, readonly [number, number]>;
    readonly regularization_strength: number;
  };
  readonly env_policy?: EnvPolicyV6;
};

export type MasteryBeliefV2 =
  | (MasteryBeliefV2Common & {
    readonly state: 'observed';
    readonly probability: number;
    readonly interval: readonly [number, number];
    readonly stability_days: number;
    readonly r_now: number;
    readonly evidence_refs: readonly EvidenceFactRefV2[];
    readonly attribution: readonly { readonly criterion_id: string; readonly responsibility: number }[];
    readonly control_state?: CognitionControlStateV6;
  })
  | (MasteryBeliefV2Common & {
    readonly state: 'prior_belief';
    readonly probability: number;
    readonly interval: readonly [number, number];
    readonly basis_refs: readonly EvidenceFactRefV2[];
    readonly prior_reason: 'graph' | 'hierarchy' | 'fire';
  })
  | (MasteryBeliefV2Common & {
    readonly state: 'unknown';
    readonly reason: string;
    readonly needed: readonly string[];
  });

export type QuestionMetaStickyFieldKeyWire =
  | 'hint_ladder'
  | `tag:${string}`
  | `solution:${string}`;

export type BankAnswerRowWire = {
  readonly slotId: string;
  readonly path: string;
  readonly value: Json;
};

export type CodeSandboxExecutorKindWire = 'isolated-code-sandbox';
export type CodeCaseStatusWire =
  | 'passed'
  | 'failed'
  | 'timeout'
  | 'runtime_error'
  | 'syntax_error'
  | 'output_limit_exceeded'
  | 'missing';
export type CodeLanguageWire = 'python' | 'javascript' | 'typescript';

export type CodeSandboxRunResultWire = {
  readonly caseId: string;
  readonly status: Exclude<CodeCaseStatusWire, 'missing'>;
  readonly actualOutput?: string;
  readonly durationMs?: number;
  readonly stderr?: string;
  readonly exitCode?: number;
};

export type CodeSandboxRunReportWire = {
  readonly executorKind: CodeSandboxExecutorKindWire;
  readonly language: CodeLanguageWire;
  readonly runId?: string;
  readonly executedAtIso?: string;
  readonly compileError?: string;
  readonly timedOut?: boolean;
  readonly totalDurationMs?: number;
  readonly peakMemoryMb?: number;
  readonly results: readonly CodeSandboxRunResultWire[];
  readonly qualitativeDimensions?: readonly string[];
};

export type CodeCaseOutcomeWire = {
  readonly caseId: string;
  readonly hidden: boolean;
  readonly weight: number;
  readonly passed: boolean;
  readonly status: CodeCaseStatusWire;
  readonly durationMs?: number;
  readonly stderr?: string;
  readonly diagnostic?: string;
};

export type CodeSandboxProjectionWire = {
  readonly criterionId: string;
  readonly executorKind: CodeSandboxExecutorKindWire;
  readonly language: CodeLanguageWire;
  readonly state: 'scored' | 'partial' | 'ungradable';
  readonly proportion: number;
  readonly earned: number;
  readonly maximum: number;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
  readonly missingCaseIds: readonly string[];
  readonly compileError?: string;
  readonly timedOut: boolean;
  readonly totalDurationMs?: number;
  readonly peakMemoryMb?: number;
  readonly caseOutcomes: readonly CodeCaseOutcomeWire[];
  readonly qualitativeDimensions: readonly JsonObject[];
};

export type KbGardeningDuplicateTargetIdsWire = readonly [mergeTargetId: string, keepTargetId: string];

export type KbDanglingReferenceWire = {
  readonly id: string;
  readonly holderKind: 'edge' | 'textbook_page' | 'question';
  readonly holderId: string;
  readonly holderTitle?: string;
  readonly field: 'fromId' | 'toId' | 'referencedIds' | 'conceptIds';
  readonly targetId: string;
  readonly reason: 'missing' | 'revoked' | 'redirected_entity';
  readonly resolvedTargetId?: string;
  readonly redirectChain?: readonly string[];
  readonly sticky: boolean;
  readonly hasUserAuthoredContent?: boolean;
};

export type KbStaleUnusedDraftWire = {
  readonly assetKind: 'textbook_page' | 'question';
  readonly assetId: string;
  readonly title: string;
  readonly rev?: number;
  readonly updatedAt?: string;
  readonly ageDays: number;
  readonly sticky: boolean;
  readonly hasUserAuthoredContent: boolean;
};

export type KbEntropyRadarWire = {
  readonly scannedAt: string;
  readonly duplicateConcepts: readonly JsonObject[];
  readonly danglingReferences: readonly KbDanglingReferenceWire[];
  readonly staleUnusedDrafts: readonly KbStaleUnusedDraftWire[];
  readonly compressionCandidates: readonly JsonObject[];
  readonly coarseConcepts: readonly JsonObject[];
  readonly excludedCount: number;
};

export type KbGardeningPlanWire = {
  readonly generatedAt: string;
  readonly radar: KbEntropyRadarWire;
  readonly green: readonly JsonObject[];
  readonly yellow: readonly JsonObject[];
  readonly red: readonly JsonObject[];
  readonly summary: {
    readonly greenCount: number;
    readonly yellowCount: number;
    readonly redCount: number;
    readonly duplicateConceptCount: number;
    readonly danglingReferenceCount: number;
    readonly staleUnusedDraftCount: number;
    readonly compressionCandidateCount: number;
  };
};

export type ArchetypeClusterProjectionWire = {
  readonly cards: readonly {
    readonly archetypeId: string;
    readonly title: string;
    readonly coveredQuestionCount: number;
    readonly coveredQuestionIds: readonly string[];
    readonly coveredQuestions: readonly JsonObject[];
    readonly variationDimensions: readonly string[];
    readonly unmasteredCount: number;
    readonly coverageLabel: string;
  }[];
  readonly standaloneQuestionIds: readonly string[];
};

export type DualBacktraceEntryWire = {
  readonly evidence: JsonObject;
  readonly inference: {
    readonly matchBasis: readonly string[];
    readonly crossChapter: boolean;
    readonly provenance: 'system_inference';
  };
};

export type DualBacktraceResultWire = {
  readonly target: JsonObject;
  readonly similarMistakes: readonly DualBacktraceEntryWire[];
  readonly independentSuccesses: readonly DualBacktraceEntryWire[];
  readonly excludedRevokedCount: number;
};

export type AssessmentRevisionRefWire = {
  readonly id: string;
  readonly rev: number;
};

export type FormalAssessmentWire = {
  readonly result: {
    readonly releaseRef?: AssessmentRevisionRefWire;
    readonly submissionRef: AssessmentRevisionRefWire;
    readonly outcomes: readonly JsonObject[];
  };
  readonly score?: JsonObject;
  readonly criteria?: readonly JsonObject[];
  readonly receipts?: readonly JsonObject[];
};

export type StudyMethodStepKindWire =
  | 'predict'
  | 'try_first'
  | 'worked_example'
  | 'faded_example'
  | 'counterexample'
  | 'teach_companion'
  | 'independent_check'
  | 'independent_transfer'
  | 'self_explanation'
  | 'reflection_summary';

export type StudyMethodStepWire = {
  readonly stepId: string;
  readonly kind: StudyMethodStepKindWire;
  readonly title: string;
  readonly promptHint: string;
  readonly observationRequired: boolean;
  readonly blocksSpoiler: boolean;
  readonly maxMinutes?: number;
};

export type StudyMethodTemplateWire = {
  readonly templateId: string;
  readonly version: number;
  readonly name: string;
  readonly goal: string;
  readonly disciplineTags: readonly string[];
  readonly steps: readonly StudyMethodStepWire[];
  readonly observationRequirements: readonly string[];
  readonly author: 'learner' | 'companion' | 'co_created';
  readonly replacesVersion?: number;
  readonly undoToken?: `undo:method-template:${string}`;
};

export type CalcArtifactBindingWire = {
  readonly handle: string;
  readonly artifactId: string;
  readonly artifactRev: number;
  readonly outputSha256: string;
  readonly producer: 'python_calculation_sandbox';
  readonly mediaKind: 'table_json' | 'series_json' | 'svg_plot' | 'png_plot';
  readonly frozenAtIso: string;
  readonly seriesSummary?: {
    readonly pointCount: number;
    readonly unit?: string;
    readonly xLabel?: string;
    readonly yLabel?: string;
  };
};

export type CalcBindingsFreezeVerificationWire = {
  readonly status: 'exact' | 'drifted_keep_frozen' | 'missing_keep_frozen';
  readonly preservedFrozen: true;
  readonly entries: readonly {
    readonly handle: string;
    readonly artifactId: string;
    readonly frozenRev: number;
    readonly frozenSha256: string;
    readonly currentRev?: number;
    readonly currentSha256?: string;
    readonly status: 'exact' | 'drifted_keep_frozen' | 'missing_keep_frozen';
    readonly reason: string;
  }[];
};

export type LivingMineMetricKeyWire =
  | 'unknown_exam_gaps'
  | 'high_conf_misses'
  | 'supply_shortages'
  | 'warm_backfill_queue'
  | 'asset_entropy_candidates'
  | 'stale_unused_inventory';

export type LivingMineRadarHandleWire = {
  readonly id: string;
  readonly metric: LivingMineMetricKeyWire;
  readonly kind: string;
  readonly title: string;
  readonly reasonLabel: string;
  readonly refId?: string;
  readonly tier?: 'hot' | 'warm' | 'cold';
  readonly priority?: 'active_error_related' | 'high_frequency_archetype' | 'recent_history';
};

export type LivingMineMetricBucketWire = {
  readonly key: LivingMineMetricKeyWire;
  readonly label: string;
  readonly count: number;
  readonly topHandles: readonly LivingMineRadarHandleWire[];
};

export type LivingMineRadarWire = {
  readonly generatedAt: string;
  readonly carePaused: boolean;
  readonly metrics: Readonly<Record<LivingMineMetricKeyWire, LivingMineMetricBucketWire>>;
  readonly totalActionableCount: number;
  readonly topHandles: readonly LivingMineRadarHandleWire[];
};

export type ShadowCalibrationPkWire = {
  readonly verdict: 'insufficient_sample' | 'shadow_wins_ready' | 'keep_active' | 'tied_keep_active';
  readonly verdictReason: string;
  readonly thresholds: JsonObject;
  readonly calibrationCurve: readonly JsonObject[];
  readonly brierDelta: number | null;
  readonly eceDelta: number | null;
  readonly coverageDelta: number | null;
  readonly baselineBeatMargin: number | null;
  readonly contaminatedCount: number;
  readonly missingIndependentCount: number;
  readonly nextEvidenceNeeded: number;
  readonly recorded: JsonObject;
  readonly shadow: JsonObject;
  readonly baseline: JsonObject;
  readonly memoryLayerBoundary: 'read_only_proposal';
};

export type ExamPacingReviewWire = {
  readonly methodVersion: 'plan/exam-pacing@1';
  readonly status: 'ready' | 'unknown';
  readonly headline: string;
  readonly observedAttemptCount: number;
  readonly unknownAttemptCount: number;
  readonly missingFields: readonly string[];
  readonly missingReasons: readonly string[];
  readonly bottleneckItems: readonly JsonObject[];
  readonly positiveStrategyExamples: readonly JsonObject[];
  readonly crossAttemptTradeoffs: readonly JsonObject[];
};

export type LongBreakReentryPlanWire = {
  readonly triggered: boolean;
  readonly inactiveDays: number;
  readonly minInactiveDays: number;
  readonly maxProbeCount: number;
  readonly headline: string;
  readonly reassuranceMessage: string;
  readonly buckets: {
    readonly likelyStillSolid: readonly JsonObject[];
    readonly likelyFaded: readonly JsonObject[];
    readonly uncertainNeedsProbe: readonly JsonObject[];
  };
  readonly probeItems: readonly JsonObject[];
  readonly lockedActivityIds: readonly string[];
  readonly filteredRefusedCount: number;
  readonly rawOverdueCount: number;
  readonly suppressedOverdueCount: number;
};

export type ElasticBlockLayer = 'skill_scaffold' | 'thought_note';
export type DerivationOrigin = 'canonical_root' | 'derived_on_fly';
export type ElasticDepthState = 'collapsed' | 'expanded' | 'rethickening';
export type FaultInhibitionAnchor = {
  readonly trigger: string;
  readonly trap: string;
  readonly check: string;
  readonly patternId?: string;
};
export type PhysicalPageRef = {
  readonly bookTitle: string;
  readonly pageLabel: string;
  readonly formatted: string;
};
export type BlockInlineMetadata = {
  readonly thoughtPin?: string;
  readonly faultInhibitionAnchor?: FaultInhibitionAnchor;
  readonly physicalPageRef?: PhysicalPageRef;
  readonly marginAnnotation?: string;
};
export type ElasticBlockProjection = {
  readonly blockId: string;
  readonly parentId: string | null;
  readonly outlineIndex: number;
  readonly layer: ElasticBlockLayer;
  readonly depth: ElasticDepthState;
  readonly collapsedInvariantLine?: string;
  readonly derivationOrigin?: DerivationOrigin;
  readonly derivationBadgeLabel?: '母源' | '现场推';
  readonly rethickenedByClock: boolean;
  readonly crossingAt?: string;
  readonly inlineMeta: BlockInlineMetadata;
  readonly tripwireMaskCount: 0;
};
