import {
  MissingSlotInputs, type FactId, type FactSnapshot, type LearnerId, type ModelCompetitionOutputV1, type ReadContext, type Tick,
} from '@mangekyo/kernel';
import { arr, canonicalErrorStage, rec, str, type ErrorStage } from './mastery.ts';
import type { MisconceptionStatus } from './misconception.ts';
import {
  misconceptionPatternType, openPatternSource, parseMisconceptionPattern, resolveMisconceptionPattern,
  type MisconceptionPattern, type MisconceptionPatternSource,
} from './misconception-pattern.ts';
import { isModelCompetitionOutput, modelCompetitionType } from './model-competition.ts';
import { competitionSignature } from './model-competition-engine.ts';

export const misconceptionStateType = 'learner.misconceptionState';
export const misconceptionStateDeriver = 'learner/misconception-state@1';

export type StateEvidence = {
  id: FactId; rev: number; accessEpoch: Tick; itemId: string; origin: string;
  kind: 'workbook' | 'formal' | 'interactive' | 'correction' | 'rebuttal' | 'dialogue' | 'context';
  direction: 'support' | 'contradict' | 'context';
};
export type MisconceptionCompetition = {
  derivationId: string; gatherTick: Tick; modelId: string; sprtState: string; loadStatus: string;
  output: ModelCompetitionOutputV1;
};
export type MisconceptionStateValue = {
  version: 1; patternId: FactId; conceptId: FactId; patternKey: string; errorStage?: ErrorStage;
  status: MisconceptionStatus; confirmed: boolean;
  support: readonly StateEvidence[]; contradict: readonly StateEvidence[]; context: readonly StateEvidence[];
  competition: MisconceptionCompetition | null; evidenceWatermark: Tick;
};

function evidenceKind(origin: string, snapshot: FactSnapshot): StateEvidence['kind'] {
  if (origin === 'activity.workbookAttempt') return rec(rec(snapshot.value).paper).assessmentRelease ? 'formal' : 'workbook';
  if (origin === 'activity.interactiveCheck') return 'interactive';
  if (origin === 'activity.workbookCorrection') return 'correction';
  if (origin === 'learner.cognitiveRebuttal') return 'rebuttal';
  if (origin === 'activity.studyTurn' || origin === 'companion.memoryAssertion') return 'dialogue';
  return 'context';
}

function lossResult(value: unknown) {
  const result = str(rec(value).result);
  return result === 'incorrect' || result === 'partial';
}

function stageMatches(pattern: MisconceptionPattern, stage: ErrorStage | null) {
  if (pattern.errorStage && stage !== pattern.errorStage) return false;
  return !pattern.patternKey.startsWith('stage:') || pattern.patternKey === `stage:${stage}`;
}

export function classifyPatternSource(
  pattern: MisconceptionPattern, entry: MisconceptionPatternSource, snapshot: FactSnapshot,
): StateEvidence | undefined {
  if (snapshot.type !== entry.origin) return;
  const data = rec(snapshot.value);
  let direction: StateEvidence['direction'] | undefined;
  if (entry.origin === 'activity.workbookAttempt') {
    const questions = arr(rec(data.paper).questions).map(rec);
    const question = questions.find(q => q.id === entry.itemId);
    const loss = arr(data.feedback).map(rec).find(row => row.questionId === entry.itemId);
    if (!question || !arr(question.conceptIds).includes(pattern.conceptId) || !loss || !lossResult(loss) ||
        !stageMatches(pattern, canonicalErrorStage(loss.errorStage))) return;
    direction = 'support';
  } else if (entry.origin === 'activity.interactiveCheck') {
    if (!arr(data.conceptIds).includes(pattern.conceptId) || !['incorrect', 'correct'].includes(str(data.outcome)) ||
        !stageMatches(pattern, canonicalErrorStage(data.errorStage))) return;
    direction = data.outcome === 'incorrect' ? 'support' : 'context';
  } else if (entry.origin === 'activity.workbookCorrection') {
    if (str(data.itemId) !== entry.itemId) return;
    direction = data.verdict === 'correct' ? 'contradict' : 'context';
  } else if (entry.origin === 'learner.cognitiveRebuttal') {
    if (str(data.conceptId) !== pattern.conceptId) return;
    direction = 'contradict';
  } else if (entry.origin === 'companion.memoryAssertion') {
    if (data.kind !== 'observation' || str(rec(data.scope).object) !== pattern.conceptId) return;
    direction = 'context';
  } else if (entry.origin === 'activity.studyTurn') {
    if (str(rec(data.currentObject).itemId) !== entry.itemId) return;
    direction = 'context';
  }
  if (!direction) return;
  return {
    id: snapshot.ref.id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch, itemId: entry.itemId,
    origin: entry.origin, kind: evidenceKind(entry.origin, snapshot), direction,
  };
}

export function stateStatus(
  pattern: Pick<MisconceptionPattern, 'patternKey'>, confirmed: boolean, competition: MisconceptionCompetition | null,
): MisconceptionStatus {
  const initial: MisconceptionStatus = confirmed ? 'active' : 'suspected';
  if (!competition || competition.output.state !== 'observed') return initial;
  const matching = competition.output.competing_models.filter(m => m.model_id === competitionSignature(pattern.patternKey));
  if (matching.length !== 1) return initial;
  const model = matching[0]!;
  if (competition.output.reason === 'relapsed_under_load') return 'relapsed';
  if (competition.output.relapse_state === 'inhibited_under_load') return 'resolved';
  if (competition.output.relapse_state === 'suppressed_low_load') return 'suppressed_low_load';
  return model.sprt_state === 'dominant' ? 'active' : initial;
}

export function buildMisconceptionStateValue(input: {
  pattern: MisconceptionPattern; patternId: FactId; evidence: readonly StateEvidence[];
  competition: MisconceptionCompetition | null; watermark: Tick;
}): MisconceptionStateValue {
  const support = input.evidence.filter(item => item.direction === 'support');
  const contradict = input.evidence.filter(item => item.direction === 'contradict');
  const context = input.evidence.filter(item => item.direction === 'context');
  const confirmed = support.length > 0;
  return {
    version: 1, patternId: input.patternId, conceptId: input.pattern.conceptId, patternKey: input.pattern.patternKey,
    ...(input.pattern.errorStage ? { errorStage: input.pattern.errorStage } : {}),
    status: stateStatus(input.pattern, confirmed, input.competition), confirmed,
    support, contradict, context, competition: input.competition, evidenceWatermark: input.watermark,
  };
}

export function isMisconceptionStateValue(value: unknown): value is MisconceptionStateValue {
  const row = rec(value);
  const statuses = new Set(['suspected', 'active', 'suppressed_low_load', 'resolved', 'relapsed']);
  return row.version === 1 && typeof row.patternId === 'string' && typeof row.conceptId === 'string' &&
    typeof row.patternKey === 'string' && typeof row.confirmed === 'boolean' && statuses.has(str(row.status)) &&
    Array.isArray(row.support) && Array.isArray(row.contradict) && Array.isArray(row.context) &&
    typeof row.evidenceWatermark === 'string' && (row.competition === null || rec(row.competition).derivationId !== undefined);
}

export type CollectedState =
  | { readonly ok: true; readonly value: MisconceptionStateValue; readonly pattern: MisconceptionPattern; readonly patternId: FactId }
  | { readonly ok: false; readonly reason: string };

export async function collectMisconceptionState(
  read: Pick<ReadContext, 'fact' | 'slot'>, learner: LearnerId, patternId: FactId, watermark: Tick,
): Promise<CollectedState> {
  const resolved = await resolveMisconceptionPattern(read, patternId);
  if (!resolved) return { ok: false, reason: 'misconception-pattern-unavailable' };
  const target = resolved.pattern;
  const merged = [...resolved.chain].reverse();
  const sources: MisconceptionPatternSource[] = [];
  const seen = new Set<string>();
  for (const snapshot of merged) {
    let row: MisconceptionPattern;
    try { row = parseMisconceptionPattern(snapshot.value); } catch { return { ok: false, reason: 'misconception-pattern-invalid' }; }
    if (row.conceptId !== target.conceptId) return { ok: false, reason: 'misconception-pattern-concept-mismatch' };
    for (const entry of row.sourceRefs) {
      const key = JSON.stringify(entry);
      if (!seen.has(key)) { seen.add(key); sources.push(entry); }
    }
  }
  try {
    const concept = await read.fact(target.conceptId, { mode: 'following' });
    if (concept.ref.learner !== learner) return { ok: false, reason: 'misconception-concept-unavailable' };
  } catch { return { ok: false, reason: 'misconception-concept-unavailable' }; }
  const evidence: StateEvidence[] = [];
  const seenEvidence = new Set<string>();
  for (const entry of sources) {
    const snapshot = await openPatternSource(read, entry);
    if (!snapshot) continue;
    const item = classifyPatternSource(target, entry, snapshot);
    if (!item) continue;
    const key = JSON.stringify([item.id, item.rev, item.accessEpoch, item.itemId, item.direction, item.origin]);
    if (seenEvidence.has(key)) continue;
    seenEvidence.add(key);
    evidence.push(item);
  }
  let competition: MisconceptionCompetition | null = null;
  try {
    const slot = await read.slot<ModelCompetitionOutputV1>({
      learner, type: modelCompetitionType, key: target.conceptId,
    }, { mode: 'following' });
    if (slot.outcome.kind === 'value' && isModelCompetitionOutput(slot.outcome.value)) {
      const matching = slot.outcome.value.competing_models.filter(m => m.model_id === competitionSignature(target.patternKey));
      if (matching.length <= 1) {
        const model = matching[0];
        const loadStatus = slot.outcome.value.reason === 'relapsed_under_load'
          ? 'relapsed_under_load' : slot.outcome.value.relapse_state;
        competition = {
          derivationId: slot.id, gatherTick: watermark, modelId: model?.model_id ?? competitionSignature(target.patternKey)!,
          sprtState: model?.sprt_state ?? 'unsupported', loadStatus, output: slot.outcome.value,
        };
      }
    }
  } catch (error) { if (!(error instanceof MissingSlotInputs)) throw error; }
  const value = buildMisconceptionStateValue({ pattern: target, patternId: resolved.id, evidence, competition, watermark });
  return { ok: true, value, pattern: target, patternId: resolved.id };
}

/** Build the same state shape from already-authorized host observations. */
export function liveMisconceptionState(input: {
  pattern: MisconceptionPattern; patternId: FactId; evidence: readonly StateEvidence[];
  competition: MisconceptionCompetition | null; status: MisconceptionStatus; watermark: Tick;
}): MisconceptionStateValue {
  const value = buildMisconceptionStateValue(input);
  return { ...value, status: input.status };
}

