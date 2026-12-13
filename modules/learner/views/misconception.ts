import { factId, stableId, type FactId, type FactSnapshot, type ModelCompetitionOutputV1, type Tick } from '@mangekyo/kernel';
import { ulidPattern } from '@mangekyo/module-content/views/parse';
import { arr, canonicalErrorStage, ERROR_STAGE_META, rec, str, type ErrorStage } from './mastery.ts';
import { record, witness } from './memory-evidence.ts';
import { competitionSignature, projectModelCompetitionView } from './model-competition-engine.ts';

export const misconceptionType = 'learner.misconception';
export const appendMisconception = 'learner.appendMisconception';
export const evidenceTypes = new Set([
  'activity.workbookAttempt', 'activity.interactiveCheck', 'activity.workbookCorrection',
  'learner.cognitiveRebuttal', 'companion.memoryAssertion', 'activity.studyTurn',
]);

// An immutable contribution, not a copy of the answer, feedback or private rubric.
export function contribution(input: unknown) {
  const row = record(input);
  const source = witness(row.source);
  const origin = str(row.origin);
  if (!evidenceTypes.has(origin)) throw new Error('没有可核对的错因来源。');
  const itemId = str(row.itemId);
  const conceptId = str(row.conceptId);
  if (!conceptId || !itemId) throw new Error('错因缺少知识点或题位。');
  return { source, origin, itemId, conceptId: factId(conceptId) };
}
export type Contribution = ReturnType<typeof contribution>;
export const contributionId = ({ source, origin, itemId, conceptId }: Contribution) =>
  factId(stableId(misconceptionType, origin, source.id, String(source.rev), source.accessEpoch, itemId, conceptId));

export function contributions(fact: FactSnapshot, attempt?: FactSnapshot): Contribution[] {
  const d = rec(fact.value);
  if (d.turnOnly || !evidenceTypes.has(fact.type)) return [];
  const source = { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch };
  function entries(ids: unknown[], itemId: string) {
    return [...new Set(ids.map(str).filter(Boolean))].flatMap(id => {
      if (!ulidPattern.test(id) || !itemId) return [];
      return [{ source, origin: fact.type, itemId, conceptId: factId(id) }];
    });
  }
  if (fact.type === 'activity.interactiveCheck') {
    return d.evidenceTier !== 'self_report' && ['incorrect', 'correct'].includes(str(d.outcome))
      ? entries(arr(d.conceptIds), source.id) : [];
  }
  if (fact.type === 'learner.cognitiveRebuttal') return entries([d.conceptId], str(d.targetSubmissionId) || source.id);
  if (fact.type === 'activity.studyTurn') {
    const object = rec(d.currentObject);
    if (object.kind !== 'attempt' || !str(d.answer) || attempt?.type !== 'activity.workbookAttempt' ||
        attempt.ref.id !== object.id || attempt.ref.rev !== object.rev) return [];
    return arr(rec(rec(attempt.value).paper).questions).map(rec).flatMap(q => entries(arr(q.conceptIds), str(q.id)));
  }
  if (fact.type === 'companion.memoryAssertion') {
    const scope = rec(d.scope);
    return d.kind === 'observation' && scope.kind === 'object' && rec(d.belief).turn && !rec(d.belief).forgotten
      ? entries([scope.object], source.id) : [];
  }
  const correction = fact.type === 'activity.workbookCorrection';
  if (correction && (attempt?.type !== 'activity.workbookAttempt' || attempt.ref.id !== rec(d.attempt).id ||
      attempt.ref.rev !== rec(d.attempt).rev || attempt.accessEpoch !== d.accessEpoch)) return [];
  const raw = correction ? rec(attempt?.value) : d;
  return arr(rec(raw.paper).questions).map(rec).flatMap(q => {
    const item = str(q.id);
    if (correction && item !== d.itemId) return [];
    const result = arr(raw.feedback).map(rec).find(f => f.questionId === item)?.result;
    if (!correction && !['incorrect', 'partial', 'pending'].includes(str(result)) && !rec(raw.paper).assessmentRelease) return [];
    return entries(arr(q.conceptIds), item);
  });
}

export type MisconceptionStatus = 'suspected' | 'active' | 'suppressed_low_load' | 'resolved' | 'relapsed';
export type Evidence = Contribution['source'] & {
  itemId: string; kind: 'workbook' | 'formal' | 'interactive' | 'dialogue' | 'correction' | 'rebuttal' | 'legacy' | 'competition';
  direction: 'support' | 'contradict' | 'context'; derivationId?: string;
};
export type Observation = {
  fact: FactSnapshot; sources: FactSnapshot[]; conceptId: FactId; evidence: Evidence[];
  pattern?: string; stage?: ErrorStage; rule?: string; confirmed?: boolean;
};
export type Competition = { output: ModelCompetitionOutputV1; sources: FactSnapshot[]; id: string; gatherTick: Tick };

export function misconceptionStatus(
  confirmed: boolean, key: string, output?: ModelCompetitionOutputV1,
): MisconceptionStatus {
  const initial = confirmed ? 'active' : 'suspected';
  if (output?.state !== 'observed') return initial;
  const view = projectModelCompetitionView(output);
  const model = view.competingModels.find(m => m.model_id === competitionSignature(key));
  if (!model) return initial;
  if (view.loadStatus === 'relapsed_under_load') return 'relapsed';
  if (view.loadStatus === 'inhibited_under_load') return 'resolved';
  if (view.loadStatus === 'suppressed_low_load') return 'suppressed_low_load';
  return model.sprt_state === 'dominant' ? 'active' : initial;
}

export function assessmentCause(input: { stage?: unknown; tag?: unknown; reason?: unknown }) {
  const stage = canonicalErrorStage(input.stage);
  const tag = str(input.tag);
  const rule = str(input.reason) || (stage ? ERROR_STAGE_META[stage].hint : '');
  return {
    ...(stage && { stage }), ...(rule && { rule }),
    ...(tag ? { pattern: tag } : stage ? { pattern: 'stage:' + stage } : {}),
  };
}

function projectGroup(conceptId: FactId, patternKey: string, rows: Observation[], signal?: Competition) {
  const primary = rows.find(r => r.fact.type === 'companion.mistakeCrystal')
    ?? rows.find(r => r.confirmed && r.rule) ?? rows.find(r => r.rule) ?? rows[0]!;
  const evidence = rows.flatMap(r => r.evidence);
  const errorStage = rows.find(r => r.stage)?.stage;
  const rule = primary.rule || '再看一遍这道题的条件和解题步骤。';
  const triggerCue = errorStage ? ERROR_STAGE_META[errorStage].shortLabel : '再遇到这类题时';
  const matching = signal?.output.state === 'observed' &&
    signal.output.competing_models.find(m => m.model_id === competitionSignature(patternKey));
  const sources = rows.flatMap(r => r === primary ? r.sources : [r.fact, ...r.sources]);
  if (matching && signal) {
    sources.push(...signal.sources);
    for (const s of signal.sources) evidence.push({
      id: s.ref.id, rev: s.ref.rev, accessEpoch: s.accessEpoch, itemId: matching.model_id, kind: 'competition',
      direction: 'context', derivationId: signal.id,
    });
  }
  const evidenceRefs = [...new Map(evidence.map(e => [JSON.stringify([e.id, e.rev, e.itemId, e.kind]), e])).values()];
  const attempts = new Set(sources.filter(s => s.type === 'activity.workbookAttempt').map(s => s.ref.id));
  const supported = evidenceRefs.filter(e => attempts.has(e.id) && e.direction === 'support');
  const sourceRefs = [...new Map(supported.map(e => [JSON.stringify([e.id, e.rev, e.itemId]), e])).values()];
  const oldIntuitionModel = matching && matching.label || rule;
  const status = misconceptionStatus(rows.some(r => r.confirmed), patternKey, signal?.output);
  const value = {
    id: stableId('misconception', conceptId, patternKey), conceptIds: [conceptId], conceptId, patternKey,
    rule, errorStage, oldIntuitionModel, triggerCue, status, sourceRefs, evidenceRefs,
    ...(matching && signal && { competition: signal.output, gatherTick: signal.gatherTick }),
    inhibitionAnchor: { trigger: triggerCue, trap: oldIntuitionModel, check: rule },
  };
  return { fact: primary.fact, value, sources: [...new Map(sources.map(s => [s.ref.id, s])).values()] };
}

export type OpenedMisconception = ReturnType<typeof projectGroup>;

// Resolve only unambiguous links. A generic probe must never confirm every model of a concept.
export function foldMisconceptions(rows: Observation[], signals = new Map<string, Competition>()) {
  const result: OpenedMisconception[] = [];
  for (const [conceptId, group] of Map.groupBy(rows, r => r.conceptId)) {
    const groups = new Map<string, Observation[]>();
    const supports = group.filter(r => r.evidence.some(e => e.direction === 'support'));
    const insert = (key: string, row: Observation) => {
      const bucket = groups.get(key) ?? [];
      bucket.push(row);
      groups.set(key, bucket);
    };
    // Strong labels come first, independently of the order in which the facts were written.
    const specificity = (r: Observation) => !r.pattern ? 0 : r.pattern.startsWith('stage:') ? 1 : 2;
    for (const row of supports.sort((a, b) => specificity(b) - specificity(a))) {
      const sameItem = [...groups].filter(([, bucket]) => bucket.some(other =>
        other.evidence.some(e => row.evidence.some(r => r.id === e.id && r.itemId === e.itemId))));
      const candidates = [...groups].filter(([, bucket]) => !row.pattern ||
        (specificity(row) === 1 && bucket.some(r => r.stage === row.stage)));
      const key = sameItem.length === 1 ? sameItem[0]![0] : candidates.length === 1 ? candidates[0]![0]
        : row.pattern?.normalize('NFKC').trim().toLowerCase() || 'unclassified';
      insert(key, row);
    }
    for (const row of group) {
      if (supports.includes(row)) continue;
      const source = rec(row.sources[0]?.value);
      const target = rec(source.attempt).id ?? rec(source.currentObject).id ?? source.targetSubmissionId;
      const matches = [...groups].filter(([key, bucket]) => target
        ? bucket.some(r => r.evidence.some(e => e.id === target &&
            (source.targetSubmissionId || row.evidence.some(i => i.itemId === e.itemId))))
        : !row.pattern || key === row.pattern || bucket.some(r => r.stage === row.stage && !!r.stage));
      if (matches.length === 1) matches[0]![1].push(row);
    }
    for (const [key, items] of groups) result.push(projectGroup(conceptId, key, items, signals.get(conceptId)));
  }
  return result;
}
