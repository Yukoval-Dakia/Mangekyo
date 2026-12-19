import {
  factId, listReadableFactRefs, type FactId, type FactSnapshot, type LearnerId,
  type ModelCompetitionOutputV1, type ReadContext, type Tick,
} from '@mangekyo/kernel';
import { resolveMisconceptionParent } from '@mangekyo/module-content/views/misconception-source';
import { arr, canonicalErrorStage, rec, str, type ErrorStage } from './mastery.ts';
import { contribution, type MisconceptionStatus } from './misconception.ts';
import {
  isMisconceptionFactHeld, misconceptionPatternId, misconceptionPatternType, openPatternSource,
  parseMisconceptionPattern, resolveMisconceptionPattern, type MisconceptionPattern,
  type MisconceptionPatternSource,
} from './misconception-pattern.ts';
import { isModelCompetitionOutput, modelCompetitionType } from './model-competition.ts';
import { workbookAppealGradeId, workbookAppealGradeType } from './workbook-appeal-grade.ts';
import { workbookAppealGrade } from '../facts/workbook/appeal.ts';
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

function turnOnlySnapshot(snapshot: FactSnapshot) {
  return rec(snapshot.value).turnOnly === true ||
    snapshot.purpose.some(use => use === 'turn-only' || use.startsWith('turn-only:'));
}

async function appealVerdict(
  read: Pick<ReadContext, 'fact'>, snapshot: FactSnapshot, paperId: string, itemId: string,
): Promise<string | undefined> {
  const id = workbookAppealGradeId({ paperId: factId(paperId), attemptId: snapshot.ref.id, itemId }, snapshot.ref.rev);
  const gradeFact = await (async () => { try { return await read.fact(id, { mode: 'following' }); } catch { return undefined; } })();
  if (!gradeFact || gradeFact.type !== workbookAppealGradeType) return;
  let grade: ReturnType<typeof workbookAppealGrade>;
  try { grade = workbookAppealGrade(gradeFact.value); } catch { return; }
  if (grade.paperId !== factId(paperId) || grade.attemptId !== snapshot.ref.id || grade.attemptRev !== snapshot.ref.rev ||
      grade.itemId !== itemId) return;
  for (const witness of grade.basis.inputs) {
    if (witness.kind !== 'fact') return;
    const source = await (async () => {
      try {
        return await read.fact(witness.id, witness.mode === 'pinned'
          ? { mode: 'pinned', rev: witness.rev as never, requirePurpose: grade.basis.purpose } : { mode: 'following' });
      } catch { return undefined; }
    })();
    if (!source || source.ref.rev !== witness.rev || source.accessEpoch !== witness.accessEpoch ||
        (!source.purpose.includes(grade.basis.purpose) && !source.purpose.includes('all'))) return;
  }
  return grade.verdict;
}

function stageMatches(pattern: MisconceptionPattern, stage: ErrorStage | null) {
  if (pattern.errorStage && stage !== pattern.errorStage) return false;
  return !pattern.patternKey.startsWith('stage:') || pattern.patternKey === `stage:${stage}`;
}

export async function classifyPatternSource(
  read: Pick<ReadContext, 'fact'>, pattern: MisconceptionPattern, entry: MisconceptionPatternSource, snapshot: FactSnapshot,
): Promise<StateEvidence | undefined> {
  if (snapshot.type !== entry.origin || turnOnlySnapshot(snapshot) || await isMisconceptionFactHeld(read, snapshot.ref.id)) return;
  if (entry.origin === 'activity.studyTurn' && !entry.turnUses?.length) return;
  const parentResult = await resolveMisconceptionParent(read, entry.origin, snapshot,
    entry.origin === 'activity.workbookCorrection' || entry.origin === 'activity.studyTurn'
      ? { item: { conceptId: pattern.conceptId, itemId: entry.itemId } } : {});
  if (!parentResult.ok) return;
  const parent = parentResult.parent;
  const data = rec(snapshot.value);
  let direction: StateEvidence['direction'] | undefined;
  if (entry.origin === 'activity.workbookAttempt') {
    const questions = arr(rec(data.paper).questions).map(rec);
    const question = questions.find(q => str(q.id) === entry.itemId);
    const loss = arr(data.feedback).map(rec).find(row => row.questionId === entry.itemId);
    if (!question || !arr(question.conceptIds).includes(pattern.conceptId) || !loss ||
        !stageMatches(pattern, canonicalErrorStage(loss.errorStage))) return;
    const paperId = str(data.paperId);
    const appeal = paperId ? await appealVerdict(read, snapshot, paperId, entry.itemId) : undefined;
    if (appeal ? (appeal !== 'incorrect' && appeal !== 'partial') : !lossResult(loss)) return;
    direction = 'support';
  } else if (entry.origin === 'activity.interactiveCheck') {
    if (!arr(data.conceptIds).includes(pattern.conceptId) || data.evidenceTier === 'self_report' ||
        !['incorrect', 'correct'].includes(str(data.outcome)) ||
        !stageMatches(pattern, canonicalErrorStage(data.errorStage))) return;
    if (parent && typeof data.sessionId === 'string' && str(rec(parent.value).sessionId) !== data.sessionId) return;
    direction = data.outcome === 'incorrect' ? 'support' : 'context';
  } else if (entry.origin === 'activity.workbookCorrection') {
    if (str(data.itemId) !== entry.itemId) return;
    direction = data.verdict === 'correct' ? 'contradict' : 'context';
  } else if (entry.origin === 'learner.cognitiveRebuttal') {
    if (str(data.conceptId) !== pattern.conceptId) return;
    direction = 'contradict';
  } else if (entry.origin === 'companion.memoryAssertion') {
    const belief = rec(data.belief);
    if (data.kind !== 'observation' || str(rec(data.scope).object) !== pattern.conceptId ||
        belief.forgotten === true || !str(belief.turn)) return;
    direction = 'context';
  } else if (entry.origin === 'activity.studyTurn') {
    const object = rec(data.currentObject);
    if (object.kind !== 'attempt' || str(object.itemId) !== entry.itemId || !str(object.basisDigest)) return;
    if (!parent || parent.ref.rev < Number(object.rev)) return;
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
  if (model.sprt_state === 'unsupported' &&
      competition.output.low_load_passes + competition.output.high_load_passes > 0) return 'resolved';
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
  sourcePatternIds?: readonly FactId[],
): Promise<CollectedState> {
  const resolved = await resolveMisconceptionPattern(read, patternId);
  if (!resolved) return { ok: false, reason: 'misconception-pattern-unavailable' };
  const target = resolved.pattern;
  const targetId = resolved.id;
  if (await isMisconceptionFactHeld(read, targetId)) return { ok: false, reason: 'misconception-pattern-unavailable' };
  try {
    const concept = await read.fact(target.conceptId, { mode: 'following' });
    const value = rec(concept.value);
    if (concept.ref.learner !== learner || concept.type !== 'content.asset' || value.kind !== 'concept' ||
        value.merged_into != null || value.mergedInto != null) {
      return { ok: false, reason: 'misconception-concept-unavailable' };
    }
  } catch { return { ok: false, reason: 'misconception-concept-unavailable' }; }
  const requested = sourcePatternIds?.length
    ? [targetId, ...sourcePatternIds.filter(id => id !== targetId)]
    : [...resolved.chain].reverse().map(snapshot => snapshot.ref.id);
  const patterns: { id: FactId; pattern: MisconceptionPattern }[] = [];
  const seenPatterns = new Set<string>();
  for (const id of requested) {
    if (seenPatterns.has(id)) continue;
    seenPatterns.add(id);
    let snapshot: FactSnapshot;
    try { snapshot = await read.fact(id, { mode: 'following' }); } catch { continue; }
    if (snapshot.type !== misconceptionPatternType) continue;
    let pattern: MisconceptionPattern;
    try { pattern = parseMisconceptionPattern(snapshot.value); } catch { continue; }
    if (pattern.withdrawn || pattern.conceptId !== target.conceptId) continue;
    if (pattern.mergedIntoId !== null && id !== targetId) {
      const resolvedSource = await resolveMisconceptionPattern(read, id);
      if (!resolvedSource || resolvedSource.id !== targetId) continue;
    }
    patterns.push({ id: snapshot.ref.id, pattern });
  }
  if (!patterns.some(entry => entry.id === targetId)) return { ok: false, reason: 'misconception-pattern-unavailable' };
  const evidence: StateEvidence[] = [];
  const seenEvidence = new Set<string>();
  const addEvidence = async (sourcePattern: MisconceptionPattern, entry: MisconceptionPatternSource) => {
    if (await isMisconceptionFactHeld(read, entry.id)) return;
    const snapshot = await openPatternSource(read, entry);
    if (!snapshot) return;
    const item = await classifyPatternSource(read, sourcePattern, entry, snapshot);
    if (!item) return;
    const key = JSON.stringify([item.id, item.rev, item.accessEpoch, item.itemId, item.direction, item.origin]);
    if (seenEvidence.has(key)) return;
    seenEvidence.add(key);
    evidence.push(item);
  };
  for (const sourcePattern of patterns) {
    for (const entry of sourcePattern.pattern.sourceRefs) await addEvidence(sourcePattern.pattern, entry);
  }
  const patternIds = patterns.map(entry => entry.id);
  const pointerRefs = await listReadableFactRefs(read, ['learner.misconception'], 512, {
    conceptId: target.conceptId,
    patternIds,
    includeMissingPatternId: patternIds.includes(misconceptionPatternId(target.conceptId, 'unclassified')),
  });
  for (const ref of pointerRefs) {
    let fact: FactSnapshot;
    try { fact = await read.fact(ref.id, { mode: 'following' }); } catch { continue; }
    if (fact.type !== 'learner.misconception' || fact.ref.rev !== ref.rev ||
        await isMisconceptionFactHeld(read, fact.ref.id)) continue;
    let pointer;
    try { pointer = contribution(fact.value); } catch { continue; }
    if (pointer.conceptId !== target.conceptId) continue;
    const pointerPatternId = pointer.patternId ?? misconceptionPatternId(target.conceptId, 'unclassified');
    const resolvedPointer = await resolveMisconceptionPattern(read, pointerPatternId);
    if (!resolvedPointer || resolvedPointer.id !== targetId) continue;
    const sourceSnapshot = resolvedPointer.chain.find(snapshot => snapshot.ref.id === pointerPatternId);
    let sourcePattern = patterns.find(entry => entry.id === pointerPatternId)?.pattern;
    if (!sourcePattern && sourceSnapshot) {
      try { sourcePattern = parseMisconceptionPattern(sourceSnapshot.value); } catch { sourcePattern = undefined; }
    }
    const entry: MisconceptionPatternSource = {
      ...pointer.source, origin: pointer.origin, itemId: pointer.itemId,
      ...(pointer.turnUses ? { turnUses: pointer.turnUses } : {}),
    };
    await addEvidence(sourcePattern ?? target, entry);
  }
  if (!evidence.length) return { ok: false, reason: 'misconception-state-unavailable' };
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
  } catch { competition = null; }
  const value = buildMisconceptionStateValue({ pattern: target, patternId: targetId, evidence, competition, watermark });
  return { ok: true, value, pattern: target, patternId: targetId };
}

/** Build the same state shape from already-authorized host observations. */
export function liveMisconceptionState(input: {
  pattern: MisconceptionPattern; patternId: FactId; evidence: readonly StateEvidence[];
  competition: MisconceptionCompetition | null; status: MisconceptionStatus; watermark: Tick;
}): MisconceptionStateValue {
  const value = buildMisconceptionStateValue(input);
  return { ...value, status: input.status };
}
