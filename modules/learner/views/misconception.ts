import { factId, stableId, type FactId, type FactSnapshot, type ModelCompetitionOutputV1, type Tick } from '@mangekyo/kernel';
import { ulidPattern } from '@mangekyo/module-content/views/parse';
import { parseMisconceptionTurnUses } from '@mangekyo/module-content/views/misconception-source';
import { arr, canonicalErrorStage, ERROR_STAGE_META, ERROR_STAGE_ORDER, rec, str, type ErrorStage } from './mastery.ts';
import { record, witness } from './memory-evidence.ts';
import { competitionSignature, projectModelCompetitionView } from './model-competition-engine.ts';
import { misconceptionPatternId } from './misconception-pattern.ts';
import type { MisconceptionStateValue } from './misconception-state.ts';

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
  const patternId = row.patternId === undefined ? undefined : factId(str(row.patternId));
  const turnUses = parseMisconceptionTurnUses(origin, row.turnUses);
  return {
    source, origin, itemId, conceptId: factId(conceptId),
    ...(patternId ? { patternId } : {}), ...(turnUses ? { turnUses } : {}),
  };
}
export type Contribution = ReturnType<typeof contribution>;
export const contributionId = ({ source, origin, itemId, conceptId }: Contribution) =>
  factId(stableId(misconceptionType, origin, source.id, String(source.rev), source.accessEpoch, itemId, conceptId));

export function releasedItemIds(paper: unknown) {
  return new Set(arr(rec(rec(paper).assessmentRelease).items).map(i => rec(i).itemId));
}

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
    // A turn is context for one explicitly selected item. A whole-paper selection has no item witness.
    const item = str(object.itemId);
    if (!item || !str(object.basisDigest)) return [];
    const question = arr(rec(rec(attempt.value).paper).questions).map(rec).find(q => q.id === item);
    return question ? entries(arr(question.conceptIds), item) : [];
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
  const paper = rec(raw.paper);
  const released = releasedItemIds(paper);
  return arr(paper.questions).map(rec).flatMap(q => {
    const item = str(q.id);
    if (correction && item !== d.itemId) return [];
    const result = arr(raw.feedback).map(rec).find(f => f.questionId === item)?.result;
    if (result === 'pending' || (!correction &&
        (released.has(item) || result !== 'incorrect' && result !== 'partial'))) return [];
    return entries(arr(q.conceptIds), item);
  });
}

export type MisconceptionStatus = 'suspected' | 'active' | 'suppressed_low_load' | 'resolved' | 'relapsed';
export type Evidence = Contribution['source'] & {
  itemId: string; kind: 'workbook' | 'formal' | 'interactive' | 'dialogue' | 'correction' | 'rebuttal' | 'legacy' | 'competition';
  direction: 'support' | 'contradict' | 'context'; derivationId?: string; origin?: string;
  result?: string; errorStage?: string; helpLevel?: string;
};
export type Observation = {
  fact: FactSnapshot; sources: FactSnapshot[]; conceptId: FactId; evidence: Evidence[];
  pattern?: string; patternId?: FactId; stage?: ErrorStage; rule?: string; confirmed?: boolean;
};
export type Competition = { output: ModelCompetitionOutputV1; sources: FactSnapshot[]; id: string; gatherTick: Tick };

export function misconceptionStatus(
  confirmed: boolean, key: string, output?: ModelCompetitionOutputV1,
): MisconceptionStatus {
  const initial = confirmed ? 'active' : 'suspected';
  if (output?.state !== 'observed') return initial;
  const view = projectModelCompetitionView(output);
  const matching = view.competingModels.filter(m => m.model_id === competitionSignature(key));
  if (matching.length !== 1) return initial;
  const model = matching[0]!;
  if (view.loadStatus === 'relapsed_under_load') return 'relapsed';
  if (model.sprt_state === 'unsupported' && view.highLoadPasses > 0 &&
      view.loadStatus === 'inhibited_under_load') return 'resolved';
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

function projectGroup(conceptId: FactId, key: string, rows: Observation[], signal?: Competition) {
  const patternKey = key.startsWith('pattern:') ? (rows.find(row => row.pattern)?.pattern ?? 'unclassified') : key;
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
  const patternId = rows.find(r => r.patternId)?.patternId ?? misconceptionPatternId(conceptId, patternKey);
  const value = {
    id: stableId('misconception', conceptId, patternKey), patternId, conceptIds: [conceptId], conceptId, patternKey,
    rule, errorStage, oldIntuitionModel, triggerCue, status, sourceRefs, evidenceRefs,
    ...(matching && signal && { competition: signal.output, gatherTick: signal.gatherTick }),
    inhibitionAnchor: { trigger: triggerCue, trap: oldIntuitionModel, check: rule },
  } as OpenedMisconception['value'];
  return { fact: primary.fact, value, sources: [...new Map(sources.map(s => [s.ref.id, s])).values()] };
}
export type OpenedMisconceptionValue = {
  id: string; patternId: FactId; conceptIds: FactId[]; conceptId: FactId; patternKey: string;
  rule: string; errorStage?: ErrorStage; oldIntuitionModel: string; triggerCue: string; status: MisconceptionStatus;
  sourceRefs: readonly { id: FactId; rev: number; accessEpoch: Tick; itemId: string }[];
  evidenceRefs: readonly Evidence[]; competition?: ModelCompetitionOutputV1; gatherTick?: Tick;
  inhibitionAnchor: { trigger: string; trap: string; check: string };
  patternRef?: { id: FactId; rev: number };
  state?: MisconceptionStateValue;
  stateRef?: { id: string; gatherTick?: Tick };
  support?: MisconceptionStateValue['support'];
  contradiction?: MisconceptionStateValue['contradict'];
  evidenceWatermark?: Tick;
}

export type OpenedMisconception = { fact: FactSnapshot; sources: FactSnapshot[]; value: OpenedMisconceptionValue };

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
      if (row.patternId) { insert(`pattern:${row.patternId}`, row); continue; }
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
      const ownKey = row.patternId ? `pattern:${row.patternId}` : undefined;
      if (ownKey && groups.has(ownKey)) { groups.get(ownKey)!.push(row); continue; }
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

// A slot may describe two competing patterns. Never borrow the stronger one's label for the other pattern.
type ExampleCause = Pick<OpenedMisconception['value'], 'competition' | 'patternKey' | 'status' | 'inhibitionAnchor' | 'errorStage'>;
export function matchingCompetition({ competition, patternKey, status }: Pick<ExampleCause, 'competition' | 'patternKey' | 'status'>) {
  if (status === 'resolved' || competition?.state !== 'observed' || !competition.evidence_refs.length) return;
  const signature = competitionSignature(patternKey);
  const matching = competition.competing_models.filter(m => m.model_id === signature && m.evidence_count > 0 &&
    Number.isFinite(m.log_likelihood_ratio));
  if (matching.length) return { ...competition, competing_models: matching };
  return;
}
export function competingIntuition(value: ExampleCause) {
  const { inhibitionAnchor, errorStage } = value;
  const competition = matchingCompetition(value);
  const model = competition && projectModelCompetitionView(competition).activeModel;
  if (!model) return;
  return { ...inhibitionAnchor, errorStage, strength: model.log_likelihood_ratio };
}

const shortcuts = {
  reading: ['题目里的限定只影响写法，计算时可以略去。', '这样一来，同一个结果就能用于所有情形。'],
  modeling: ['题型相似，所用的关系式也一定相同。', '只要把数值换成题里给出的量，就能得到结果。'],
  strategy: ['先假定要证的结论成立，从它往回推。', '既然能推回已知条件，原结论就一定成立。'],
  execution: ['变形前后的符号可以直接照抄。', '于是把原来的符号一直沿用到最后。'],
  expression: ['数值相同就代表同一个量。', '于是只写数值，省去单位和取值范围。'],
} as const;

type ExampleSource = {
  title: string; body: string;
  steps?: readonly { title?: string; content: string }[];
};

// Use complete lines only. A fragment of a display equation can change the meaning of a step.
function shortLine(text: string) {
  const line = text.trim().split(/\r?\n/)[0];
  return line && line.length <= 96 && !line.includes('$$') ? line : undefined;
}

const genericStageLabels = new Set(ERROR_STAGE_ORDER.flatMap(stage => [
  `常见${ERROR_STAGE_META[stage].shortLabel}误区`,
  `常见${ERROR_STAGE_META[stage].label}误区`,
]));
export function isGenericStageMisconceptionLabel(label: string): boolean {
  return genericStageLabels.has(label.trim());
}

export type SignErrorEvidence = {
  readonly stepIndex: number;
  readonly quantity: string;
};

type ExampleContrastCue = NonNullable<ReturnType<typeof competingIntuition>> & {
  readonly signError?: SignErrorEvidence;
};

const signQuantityPattern = /^[a-zA-Z0-9]{1,12}$/u;

function verifiedSignError(
  steps: readonly { title?: string; content: string }[],
  errorStage: ErrorStage,
  evidence: SignErrorEvidence | undefined,
): string | undefined {
  if (errorStage !== 'execution' || !evidence) return;
  const { stepIndex, quantity } = evidence;
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || stepIndex >= steps.length) return;
  if (!signQuantityPattern.test(quantity)) return;
  return steps[stepIndex]!.content.includes(`$-${quantity}$`) ? quantity : undefined;
}

export function projectExampleContrast(example: ExampleSource, cue: ExampleContrastCue) {
  const { trap, check, errorStage, signError } = cue;
  if (!errorStage || !Object.hasOwn(shortcuts, errorStage)) return;
  const steps = example.steps?.filter(step => step.content.trim().length > 0) ?? [];
  const step = steps[0];
  if (!step) return;
  const start = shortLine(example.body) ?? shortLine(example.title) ?? '先列出题中的已知条件。';
  const opening = shortLine(step.content) ?? shortLine(step.title ?? '');
  const [shortcut, consequence] = shortcuts[errorStage];
  // The scheduler can use the corrective rule or stage placeholder as a model label. Never teach either as the mistake.
  const trimmedTrap = trap.trim();
  const distinct = Boolean(trimmedTrap) && trimmedTrap !== check && !isGenericStageMisconceptionLabel(trimmedTrap);
  const intuition = distinct ? trimmedTrap : shortcut;
  const lines = [start];
  if (opening && opening !== start && (errorStage === 'execution' || errorStage === 'expression')) lines.push(opening);
  const slipIndex = lines.length;
  const slip = distinct ? `把「${trimmedTrap}」当作已知条件。` : shortcut;
  const signed = verifiedSignError(example.steps ?? [], errorStage, signError);
  if (signed) {
    lines.push(slip, `所以直接取正值 $+${signed}$。`);
  } else {
    const skip = !distinct && check !== ERROR_STAGE_META[errorStage].hint;
    lines.push(slip, skip ? `这样就可以省去「${check.replace(/。$/u, '')}」这一步。` : consequence);
  }
  return { lines, slipIndex, intuition, check };
}
