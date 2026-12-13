import type { InteractiveArtifactV2 } from '@mangekyo/contracts/presentation';
import type { CompletionUsage, TeachingProvider } from '@mangekyo/executor-llm-transport';

export {
  TeachingError, teachingProfile, profileFor, type TeachingErrorCode, type TeachingProfile, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
export {
  composeCompanionDynamicPrompt, composeCompanionStaticSystemPrompt, composeCompanionSystemPrompt,
  createTeachingSkillRegistry, DEFAULT_TEACHING_SKILL_REGISTRY, inferTeachingCraftSignals, renderStudyMethodSkill,
  resolveHintRung, type HintRung, type RestraintBudget,
  resolveProactivityMode, selectTeachingSkills, TEACHING_SKILLS, MAINTENANCE_ASSET_TEMPLATES,
  type CompanionPromptInput, type MaintenanceAssetTemplate, type MaintenanceAssetTemplateId,
  type ProactivityMode, type TeachingCraftInferenceInput, type TeachingCraftSignals,
  type TeachingSkill, type TeachingSkillCategory, type TeachingSkillId, type TeachingSkillSelection, type TensionForkKind,
} from './teaching-skills.ts';
export type { FirstTurnJitContext, FirstTurnJitRoute, FirstTurnJitSlots, FirstTurnJitTokenizer, JitEvidence } from './first-turn-jit.ts';
export {
  companionCrisisGuidance, crisisSupportMessage, crisisSupportVersion, evaluateCrisisSupport,
  offlineCrisisSupportCard, type CarePauseSignal, type CrisisSupport, type OfflineCrisisSupportCard,
} from './crisis-support.ts';
export { first45Answer, first45Diagnostic, first45Histories, first45Question } from './examples.ts';
export {
  executeExternalSourceRead, externalSourceReadDefinition, externalSourceReadToolName, externalSourceReadWriteKeys, parseExternalSourceReadArgs,
  type ExternalSourceReadBlock, type ExternalSourceReadDiff, type ExternalSourceReadHostOutcome, type ExternalSourceReadHostPort,
  type ExternalSourceReadInput, type ExternalSourceReadOutput, type UnchangedExternalSourceReadSnapshot,
} from './external-source-read-tool.ts';
export {
  runCompanionTurn, runCompanionAgent, type CompanionMessage, type CompanionTurnOptions, type StudyAgentOptions,
} from './skills/companion-skill.ts';
export { runTeachingTurn, runIntroTeachingTurn } from './skills/intro-diagnostic-skill.ts';

export type TeachingEvidence = { id: string; title: string };
export type TeachingAction = 'diagnostic_question' | 'transfer_question' | 'targeted_explanation' | 'clarifying_question';
export type TeachingResponse = { action: TeachingAction; rationale: string; nextStep: string; evidenceIds: readonly string[] };
export type TeachingInput = {
  question: string; answer: string; evidenceCatalog: readonly TeachingEvidence[];
  diagnostic?: import('./two-leg-diagnostic.ts').TwoLegAverageSpeedDiagnostic;
  followUp?: { previous: TeachingResponse; answer: string };
};
export type TeachingResult = TeachingResponse & {
  reads: readonly (TeachingEvidence & { reportedModel?: string })[]; reportedModel?: string; usage?: CompletionUsage;
};
export type TeachingModelStep = {
  index: number; provider: string; model: string; requestDigest: string; learningMemory?: true; jitContext?: true;
};
export type TeachingProgress = { phase: 'thinking' | 'reading' | 'checking' } | { phase: 'replying'; message: string };
export type LiveToolStep = {
  id: string; name: string; label: string; summary?: string; status: 'running' | 'done' | 'error'; durationMs?: number;
};
export type TeachingActivity =
  | { kind: 'thinking'; delta: string }
  | { kind: 'tool'; step: LiveToolStep }
  | { kind: 'artifact_preview'; id: string; view: InteractiveArtifactV2 };
export type TeachingDispatch = <T>(send: () => Promise<T>) => Promise<T>;
export type TeachingDependencies = {
  provider: TeachingProvider;
  signal?: AbortSignal;
  onProgress?: (progress: TeachingProgress) => Promise<void>;
  onTextDelta?: (delta: string) => void | Promise<void>;
  onActivity?: (activity: TeachingActivity) => void | Promise<void>;
  readEvidence: (id: string) => Promise<string | undefined>;
  runEffect: (
    step: TeachingModelStep,
    invoke: (clientRequestId: string, dispatch?: TeachingDispatch) => Promise<string>,
  ) => Promise<string>;
};
