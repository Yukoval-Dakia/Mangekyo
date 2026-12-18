import {
  canonicalJsonString, factId, isFactMemoryHeld, stableId, verifyGrantOnlyRevisions, type FactId,
  type FactSnapshot, type ReadContext,
  type Revision,
} from '@mangekyo/kernel';
import { ulidPattern } from '@mangekyo/module-content/views/parse';
import { arr, canonicalErrorStage, ERROR_STAGE_META, rec, str, type ErrorStage } from './mastery.ts';
import { witness, type Witness } from './memory-evidence.ts';
import { competitionSignature } from './model-competition-engine.ts';

export const misconceptionPatternType = 'learner.misconceptionPattern';
export const misconceptionEvidenceTypes = new Set([
  'activity.workbookAttempt', 'activity.interactiveCheck', 'activity.workbookCorrection',
  'learner.cognitiveRebuttal', 'companion.memoryAssertion', 'activity.studyTurn',
]);

export type MisconceptionPatternSource = Witness & {
  origin: string; itemId: string; turnUses?: readonly string[];
};
export type MisconceptionPattern = {
  conceptId: FactId;
  patternKey: string;
  errorStage?: ErrorStage;
  sourceRefs: readonly MisconceptionPatternSource[];
  mergedIntoId: FactId | null;
  withdrawn: boolean;
};

const normalizeKey = (value: string) => competitionSignature(value) ?? 'unclassified';
const allowsUse = (purposes: readonly string[], use: string) =>
  purposes.includes(use) || purposes.includes('all');
const patternId = (conceptId: FactId, key: string) => factId(stableId('misconception', conceptId, key));

export const misconceptionPatternKey = (stage?: ErrorStage | null, tag?: string) =>
  normalizeKey(tag ? `tag:${tag}` : stage ? `stage:${stage}` : 'unclassified');
export const misconceptionPatternId = (conceptId: FactId, patternKey: string) =>
  patternId(conceptId, normalizeKey(patternKey));

function patternSource(input: unknown): MisconceptionPatternSource {
  const row = rec(input);
  const base = witness(row);
  const origin = str(row.origin);
  if (!misconceptionEvidenceTypes.has(origin)) throw new Error('错因模式来源类型无效。');
  const itemId = str(row.itemId);
  if (!itemId || itemId.length > 256) throw new Error('错因模式缺少题位来源。');
  let turnUses: readonly string[] | undefined;
  if (row.turnUses !== undefined) {
    if (origin !== 'activity.studyTurn' || !Array.isArray(row.turnUses)) throw new Error('错因模式来源用途无效。');
    const uses = row.turnUses.map(value => str(value));
    if (!uses.length || uses.some(use => use !== 'teaching' && use !== 'background-research') ||
        new Set(uses).size !== uses.length) throw new Error('错因模式来源用途无效。');
    turnUses = uses;
  }
  return { ...base, origin, itemId, ...(turnUses ? { turnUses } : {}) };
}

export function parseMisconceptionPattern(input: unknown): MisconceptionPattern {
  const row = rec(input);
  if (Object.keys(row).some(key => !['conceptId', 'patternKey', 'errorStage', 'sourceRefs', 'mergedIntoId', 'withdrawn'].includes(key))) {
    throw new Error('错因模式字段无效。');
  }
  const conceptId = factId(str(row.conceptId));
  if (!ulidPattern.test(conceptId)) throw new Error('错因模式概念无效。');
  const rawKey = str(row.patternKey);
  if (!rawKey || rawKey.length > 120) throw new Error('错因模式标识无效。');
  const patternKey = normalizeKey(rawKey);
  const errorStage = row.errorStage === undefined ? undefined : canonicalErrorStage(row.errorStage);
  if (row.errorStage !== undefined && errorStage === null) throw new Error('错因阶段无效。');
  const refs = arr(row.sourceRefs).map(patternSource);
  if (!refs.length || refs.length > 128 || new Set(refs.map(ref => canonicalJsonString(ref))).size !== refs.length) {
    throw new Error('错因模式需要去重的来源见证。');
  }
  const mergedIntoId = row.mergedIntoId === null || row.mergedIntoId === undefined ? null : factId(str(row.mergedIntoId));
  if (mergedIntoId !== null && (!ulidPattern.test(mergedIntoId) || mergedIntoId === patternId(conceptId, patternKey))) {
    throw new Error('错因合并目标无效。');
  }
  if (typeof row.withdrawn !== 'boolean') throw new Error('错因模式需要明确撤回状态。');
  return {
    conceptId, patternKey, ...(errorStage ? { errorStage } : {}), sourceRefs: refs,
    mergedIntoId, withdrawn: row.withdrawn,
  };
}

export const samePurposeSet = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every(value => right.includes(value));

async function readOptional(read: Pick<ReadContext, 'fact'>, id: FactId, options: Parameters<ReadContext['fact']>[1]) {
  try { return await read.fact(id, options); } catch { return undefined; }
}

export async function isMisconceptionFactHeld(read: Pick<ReadContext, 'fact'>, target: FactId): Promise<boolean> {
  return isFactMemoryHeld(read, target);
}

async function sourceParentAttempt(
  read: Pick<ReadContext, 'fact'>, snapshot: FactSnapshot,
): Promise<{ required: boolean; attempt?: FactSnapshot }> {
  const data = rec(snapshot.value);
  const required = snapshot.type === 'activity.workbookCorrection' || snapshot.type === 'activity.studyTurn';
  const raw = snapshot.type === 'activity.workbookCorrection' ? rec(data.attempt).id
    : snapshot.type === 'learner.cognitiveRebuttal' ? data.targetSubmissionId
    : snapshot.type === 'activity.studyTurn' ? rec(data.currentObject).id : undefined;
  const id = str(raw);
  if (!id) return { required };
  if (!ulidPattern.test(id)) return { required: true };
  const attemptId = factId(id);
  if (await isMisconceptionFactHeld(read, attemptId)) return { required: true };
  const attempt = await readOptional(read, attemptId, { mode: 'following' });
  return {
    required: true,
    ...(attempt?.type === 'activity.workbookAttempt' ? { attempt } : {}),
  };
}

/** Recompute pattern purposes from every currently effective source witness and the concept. */
export async function effectiveMisconceptionPatternPurposes(
  read: Pick<ReadContext, 'fact'>, conceptId: FactId, entries: readonly MisconceptionPatternSource[],
): Promise<string[]> {
  if (await isMisconceptionFactHeld(read, conceptId)) return ['storage'];
  const concept = await readOptional(read, conceptId, { mode: 'following' });
  const conceptValue = concept ? rec(concept.value) : {};
  if (!concept || concept.type !== 'content.asset' || conceptValue.kind !== 'concept' ||
      conceptValue.merged_into != null || conceptValue.mergedInto != null) return ['storage'];
  const valid: {
    snapshot: FactSnapshot; parent?: FactSnapshot; turnUses?: readonly string[];
  }[] = [];
  for (const entry of entries) {
    if (await isMisconceptionFactHeld(read, entry.id)) continue;
    const snapshot = await openPatternSource(read, entry);
    if (!snapshot || snapshot.type !== entry.origin) continue;
    if (snapshot.type === 'activity.studyTurn' && (rec(snapshot.value).turnOnly === true ||
        snapshot.purpose.some(use => use === 'turn-only' || use.startsWith('turn-only:')))) continue;
    if (snapshot.type === 'activity.studyTurn' && !entry.turnUses?.length) continue;
    const parent = await sourceParentAttempt(read, snapshot);
    if (parent.required && !parent.attempt) continue;
    valid.push({
      snapshot, ...(parent.attempt ? { parent: parent.attempt } : {}),
      ...(entry.turnUses ? { turnUses: entry.turnUses } : {}),
    });
  }
  if (!valid.length) return ['storage'];
  const purposes = ['storage'];
  for (const use of ['teaching', 'background-research']) {
    if (!allowsUse(concept.purpose, use) ||
        !await readOptional(read, conceptId, { mode: 'following', requirePurpose: use })) continue;
    let all = true;
    for (const source of valid) {
      if ((source.turnUses && !source.turnUses.includes(use)) ||
          !allowsUse(source.snapshot.purpose, use) ||
          (source.parent && !allowsUse(source.parent.purpose, use)) ||
          !await readOptional(read, source.snapshot.ref.id, { mode: 'following', requirePurpose: use }) ||
          (source.parent && !await readOptional(read, source.parent.ref.id, {
            mode: 'following', requirePurpose: use,
          }))) {
        all = false;
        break;
      }
    }
    if (all) purposes.push(use);
  }
  return purposes;
}

function feedbackStage(attempt: Record<string, unknown>, conceptId: string, itemId?: string) {
  const questions = arr(rec(attempt.paper).questions).map(rec);
  const feedback = arr(attempt.feedback).map(rec);
  const candidate = feedback.find(row => {
    if (typeof row.questionId !== 'string') return false;
    if (itemId !== undefined && row.questionId !== itemId) return false;
    const question = questions.find(q => q.id === row.questionId);
    return !question || arr(question.conceptIds).includes(conceptId);
  });
  return canonicalErrorStage(candidate?.errorStage) ?? null;
}

/** Derive a stable structured pattern key from the contribution's own evidence fields. */
export function contributionPattern(
  source: FactSnapshot, parent: FactSnapshot | undefined, contribution: { conceptId: FactId; itemId: string; origin: string },
): { patternKey: string; errorStage?: ErrorStage } {
  const d = rec(source.value);
  let stage: ErrorStage | null = null;
  if (source.type === 'activity.interactiveCheck') stage = canonicalErrorStage(d.errorStage);
  else if (source.type === 'activity.workbookAttempt') stage = feedbackStage(d, contribution.conceptId, contribution.itemId);
  else if (source.type === 'activity.workbookCorrection' || source.type === 'activity.studyTurn') {
    stage = parent ? feedbackStage(rec(parent.value), contribution.conceptId, contribution.itemId) : null;
  } else if (source.type === 'learner.cognitiveRebuttal') {
    stage = parent ? feedbackStage(rec(parent.value), contribution.conceptId) : null;
  }
  const key = misconceptionPatternKey(stage);
  return { patternKey: key, ...(stage ? { errorStage: stage } : {}) };
}

export function patternLabel(stage?: ErrorStage) {
  return stage ? ERROR_STAGE_META[stage].shortLabel : undefined;
}

export async function resolveMisconceptionPattern(
  read: Pick<ReadContext, 'fact'>, id: FactId,
): Promise<{ id: FactId; snapshot: FactSnapshot; pattern: MisconceptionPattern; chain: readonly FactSnapshot[] } | undefined> {
  const chain: FactSnapshot[] = [];
  const seen = new Set<string>();
  let current = factId(id);
  for (let depth = 0; depth < 16; depth += 1) {
    if (seen.has(current)) return;
    seen.add(current);
    let snapshot: FactSnapshot;
    try { snapshot = await read.fact(current, { mode: 'following' }); } catch { return; }
    if (snapshot.type !== misconceptionPatternType) return;
    let pattern: MisconceptionPattern;
    try { pattern = parseMisconceptionPattern(snapshot.value); } catch { return; }
    chain.push(snapshot);
    if (pattern.withdrawn) return;
    if (pattern.mergedIntoId === null) return { id: current, snapshot, pattern, chain };
    current = pattern.mergedIntoId;
  }
  return;
}

/** Validate a following witness against a pattern source; workbook attempts admit pure grant continuations only. */
export async function openPatternSource(
  read: Pick<ReadContext, 'fact'>, entry: MisconceptionPatternSource,
): Promise<FactSnapshot | undefined> {
  let current: FactSnapshot;
  try { current = await read.fact(factId(entry.id), { mode: 'following' }); } catch { return undefined; }
  if (current.type !== entry.origin) return undefined;
  if (current.ref.rev === entry.rev) return current.accessEpoch === entry.accessEpoch ? current : undefined;
  if (entry.origin !== 'activity.workbookAttempt' || current.ref.rev < entry.rev ||
      BigInt(current.accessEpoch) - BigInt(entry.accessEpoch) !== BigInt(current.ref.rev - entry.rev)) return undefined;
  const history = await verifyGrantOnlyRevisions(read, factId(entry.id), entry.rev as Revision, current.ref.rev);
  return history ? current : undefined;
}

/** Add pattern witnesses while keeping the first identity revision stable and deduplicated. */
export function mergePatternSources(
  pattern: MisconceptionPattern, additions: readonly MisconceptionPatternSource[],
): { changed: boolean; pattern: MisconceptionPattern } {
  const seen = new Set(pattern.sourceRefs.map(entry => canonicalJsonString(entry)));
  const sources = [...pattern.sourceRefs];
  let changed = false;
  for (const entry of additions) {
    const key = canonicalJsonString(entry);
    if (seen.has(key) || sources.length >= 128) continue;
    seen.add(key);
    sources.push(entry);
    changed = true;
  }
  return { changed, pattern: { ...pattern, sourceRefs: sources } };
}
