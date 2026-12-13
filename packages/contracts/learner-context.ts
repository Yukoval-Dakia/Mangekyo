// C5 LearnerContextAssembler contract (B0-B9 blocks, surface masks, omission ledger, staleness watermark).
// Pure ES2024 TS (type-only imports) shared by kernel, executors, runtime, and web previews.
import type { FactSnapshot } from './primitives.ts';
import type { StoppingSignalV6 } from './wire.ts';

export type ContextBlockId = 'B0' | 'B1' | 'B2' | 'B3' | 'B4' | 'B5' | 'B6' | 'B7' | 'B8' | 'B9';
export type ContextSurfaceFamily = 'copilot' | 'classroom' | 'textbook' | 'today' | 'faculty_orchestrator' | 'blind_rehearsal';
export type ContextSurface =
  | ContextSurfaceFamily
  | 'classroom_start'
  | 'classroom_advance'
  | 'classroom_adjust'
  | 'textbook_full'
  | 'textbook_cheatsheet'
  | 'textbook_patch'
  | 'faculty_worker';
export type PrivacyProfile = 'standard' | 'turn_only' | 'ephemeral_24h';
export type ContextPurpose = 'storage' | 'teaching' | 'background-research' | `turn-only:${string}`;
export type ContextBlockProvenance = 'learner_declared' | 'turn_confirmed' | 'system_inferred' | 'external_source' | 'system_guard';
export type ConclusionTier = 'explicit' | 'deductive' | 'inductive' | 'contradiction';
export type OmissionCause =
  | 'held'
  | 'turn_only'
  | 'save_only'
  | 'no_workspace_grant'
  | 'budget'
  | 'purpose_denied'
  | 'stale_fallback'
  | 'surface_masked';

export type OmissionLedgerEntry = {
  readonly cause: OmissionCause;
  readonly blockId: ContextBlockId;
  readonly count: number;
  readonly reason?: string;
};

export type OmissionLedger = readonly OmissionLedgerEntry[];

export type StalenessWatermarkCheck = {
  readonly scopeKey: string;
  readonly consolidatedTick: string;
  readonly latestRawTick: string;
  readonly stale: boolean;
};

export type StalenessWatermark = StalenessWatermarkCheck;

export type ContextWitness = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'pinned' | 'following';
};

export const CONTEXT_BLOCK_CATALOG: Readonly<
  Record<ContextBlockId, { readonly name: string; readonly priority: 'P0' | 'P1' | 'P2' | 'P3'; readonly holdable: boolean }>
> = {
  B0: { name: 'safety_refusals_guardrails', priority: 'P0', holdable: false },
  B1: { name: 'companion_persona_voice', priority: 'P0', holdable: false },
  B2: { name: 'explicit_preferences_directives', priority: 'P1', holdable: true },
  B3: { name: 'strategic_horizon_rubric_directives', priority: 'P1', holdable: true },
  B4: { name: 'live_anchor_session_materials', priority: 'P0', holdable: false },
  B5: { name: 'verified_playbooks_antipatterns_methods', priority: 'P2', holdable: true },
  B6: { name: 'cognition_beliefs_slip_fingerprint', priority: 'P2', holdable: true },
  B7: { name: 'retrieved_episodic_memories_misconceptions', priority: 'P3', holdable: true },
  B8: { name: 'contrast_bridge_external_sources', priority: 'P3', holdable: true },
  B9: { name: 'honest_omission_ledger', priority: 'P1', holdable: false },
};

export type SurfaceBlockMask = {
  readonly totalTokenBudget: number;
  readonly defaultPurposeMask: readonly ContextPurpose[];
  readonly staticBlocks: readonly ContextBlockId[];
  readonly dynamicBlocks: readonly ContextBlockId[];
  readonly stripPersona: boolean;
  readonly preserveAntiPatterns?: boolean;
  readonly preserveLocalRubricOverlay?: boolean;
  readonly blockBudgets: Readonly<Partial<Record<ContextBlockId, number>>>;
};

const classroomMask: SurfaceBlockMask = {
  totalTokenBudget: 1800,
  defaultPurposeMask: ['teaching'],
  staticBlocks: ['B0', 'B1', 'B2', 'B5'],
  dynamicBlocks: ['B3', 'B4', 'B6', 'B7', 'B8', 'B9'],
  stripPersona: false,
  blockBudgets: { B0: 150, B1: 100, B2: 240, B3: 240, B5: 280, B6: 180, B7: 350, B8: 180, B9: 40 },
};

const textbookMask: SurfaceBlockMask = {
  totalTokenBudget: 2400,
  defaultPurposeMask: ['teaching'],
  staticBlocks: ['B0', 'B1', 'B2'],
  dynamicBlocks: ['B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'],
  stripPersona: false,
  blockBudgets: { B0: 120, B1: 80, B2: 200, B3: 260, B5: 160, B6: 200, B7: 600, B8: 600, B9: 40 },
};

const blindRehearsalMask: SurfaceBlockMask = {
  totalTokenBudget: 1800,
  defaultPurposeMask: ['background-research'],
  staticBlocks: ['B0', 'B2'],
  dynamicBlocks: ['B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'],
  stripPersona: true,
  preserveAntiPatterns: true,
  preserveLocalRubricOverlay: true,
  blockBudgets: { B0: 150, B2: 240, B3: 320, B5: 260, B6: 240, B7: 300, B8: 210, B9: 80 },
};

export const SURFACE_BLOCK_MASKS: Readonly<Record<ContextSurface, SurfaceBlockMask>> = {
  copilot: {
    totalTokenBudget: 1600,
    defaultPurposeMask: ['teaching'],
    staticBlocks: ['B0', 'B1', 'B2'],
    dynamicBlocks: ['B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'],
    stripPersona: false,
    blockBudgets: { B0: 150, B1: 100, B2: 280, B3: 220, B5: 220, B6: 150, B7: 380, B8: 180, B9: 60 },
  },
  classroom: classroomMask,
  classroom_start: classroomMask,
  classroom_advance: {
    ...classroomMask,
    totalTokenBudget: 1200,
    dynamicBlocks: ['B3', 'B4', 'B6', 'B7', 'B9'],
    blockBudgets: { ...classroomMask.blockBudgets, B2: 160, B7: 150 },
  },
  classroom_adjust: { ...classroomMask, totalTokenBudget: 1600 },
  textbook: textbookMask,
  textbook_full: textbookMask,
  textbook_cheatsheet: {
    ...textbookMask,
    totalTokenBudget: 1400,
    blockBudgets: { ...textbookMask.blockBudgets, B7: 300, B8: 240 },
  },
  textbook_patch: {
    ...textbookMask,
    totalTokenBudget: 1200,
    blockBudgets: { ...textbookMask.blockBudgets, B7: 240, B8: 200 },
  },
  today: {
    totalTokenBudget: 0,
    defaultPurposeMask: ['teaching'],
    staticBlocks: [],
    dynamicBlocks: ['B0', 'B2', 'B3', 'B5', 'B6', 'B7', 'B9'],
    stripPersona: true,
    blockBudgets: {},
  },
  faculty_orchestrator: {
    totalTokenBudget: 2200,
    defaultPurposeMask: ['background-research'],
    staticBlocks: ['B0', 'B2'],
    dynamicBlocks: ['B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'],
    stripPersona: true,
    preserveAntiPatterns: true,
    preserveLocalRubricOverlay: true,
    blockBudgets: { B0: 150, B2: 240, B3: 480, B5: 260, B6: 240, B7: 400, B8: 240, B9: 80 },
  },
  faculty_worker: blindRehearsalMask,
  blind_rehearsal: blindRehearsalMask,
};

export const SURFACE_ASSEMBLY_PROFILES = SURFACE_BLOCK_MASKS;

export type AssembledContextBlock = {
  readonly id: ContextBlockId;
  readonly cache: 'static' | 'dynamic';
  readonly provenance: ContextBlockProvenance;
  readonly items: readonly {
    readonly factId?: string;
    readonly rev?: number;
    readonly text: string;
    readonly sourceLabel: string;
    readonly conclusionTier?: ConclusionTier;
    readonly fatigue_kind?: StoppingSignalV6['fatigue_kind'];
    readonly surfacesVisible: readonly ContextSurface[];
  }[];
  readonly renderedText: string;
  readonly estimatedTokens: number;
};

export type AssembledLearnerContext = {
  readonly version: 1;
  readonly surface: ContextSurface;
  readonly privacyProfile: PrivacyProfile;
  readonly blocks: readonly AssembledContextBlock[];
  readonly witnesses: readonly ContextWitness[];
  readonly omissions: OmissionLedger;
  readonly staleFallbackUsed: boolean;
  readonly watermark: readonly StalenessWatermarkCheck[];
  readonly digest: string;
  readonly totalEstimatedTokens: number;
};

export type AssembleLearnerContextInput = {
  readonly surface: ContextSurface;
  readonly privacyProfile: PrivacyProfile;
  readonly purposeMask: readonly ContextPurpose[];
  readonly query?: string;
  readonly anchorIds?: readonly string[];
  readonly currentObject?: { readonly id: string; readonly rev: number; readonly kind: string };
  readonly recipientCheck: (fact: FactSnapshot) => Promise<boolean>;
  readonly now: string;
  readonly timeZone: string;
  readonly tokenBudgetOverride?: number;
  readonly blindRehearsal?: boolean;
};

export interface LearnerContextAssemblerPort {
  assemble(input: AssembleLearnerContextInput): Promise<AssembledLearnerContext>;
}

export type LearnerContextAssembler = LearnerContextAssemblerPort;
