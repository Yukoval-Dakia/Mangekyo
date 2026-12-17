import {
  derivationId, factId, listLiveFactRows, parseManifest, readAvailable, readSlotDerivations, snapshotFactReaders,
  type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { formalItemOutcome } from '@mangekyo/module-activity/views/workbook';
import { memoAsync } from '@mangekyo/module-activity/views/validation';
import { workbookAttempt, workbookFormalAssessmentType } from '@mangekyo/module-activity/views/workbook-values';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { mistakeCrystal, mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { arr, canonicalErrorStage, rec, str } from '@mangekyo/module-learner/views/mastery';
import {
  assessmentCause, contribution, foldMisconceptions, misconceptionType,
  type Competition, type Evidence, type Observation, type OpenedMisconception,
} from '@mangekyo/module-learner/views/misconception';
import { isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { witness } from '@mangekyo/module-learner/views/memory-evidence';
import { grantsPurpose, manifestValidFor, trySync } from '../core/read-support.ts';
import { purpose } from '../core/identity.ts';
import { openWorkbookQuestionSources, workbookQuestionReader, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';
import {
  readWorkspaceAppealGrades, readWorkspaceAttemptAssessments, workspaceAssessmentBasis, type WorkspaceAssessmentBasis,
} from './workspace-read.ts';
import { formalAssessmentSlotKey, readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { assertionSupport } from './assertion-evidence.ts';
import { listMemoryHolds } from './memory-holds.ts';

type SourceRef = ReturnType<typeof witness>;
type Open = (id: string, pinned?: SourceRef) => Promise<FactSnapshot | undefined>;
type Recipient = (fact: FactSnapshot) => boolean;
const isLoss = (result: unknown) => result === 'incorrect' || result === 'partial';

async function legacyCrystal(fact: FactSnapshot, open: Open): Promise<Observation | undefined> {
  const value = trySync(() => mistakeCrystal(fact.value));
  if (!value || value.withdrawn) return;
  const sources: FactSnapshot[] = [];
  const opened = await Promise.all(value.sourceRefs.map(ref => open(ref.id, ref)));
  for (const [i, ref] of value.sourceRefs.entries()) {
    const source = opened[i];
    if (source?.type !== 'activity.workbookAttempt' || source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch ||
        !arr(rec(source.value).feedback).map(rec).some(f => f.questionId === ref.itemId && isLoss(f.result))) return;
    sources.push(source);
  }
  return {
    fact, sources, conceptId: value.conceptId, pattern: value.patternKey, confirmed: true, rule: value.rule,
    evidence: value.sourceRefs.map(ref => ({ ...ref, kind: 'legacy', direction: 'support' })),
  };
}

async function legacyAssertion(tx: ReadTransaction, fact: FactSnapshot, open: Open): Promise<Observation | undefined> {
  const d = rec(fact.value), scope = rec(d.scope);
  if (scope.kind !== 'object' || !str(d.text) || rec(d.belief).forgotten || d.cognitive_state === 'resolved' ||
      d.cognitive_state === 'disputed' || (d.ttl && Date.parse(str(d.ttl)) <= Date.now())) return;
  const conceptId = trySync(() => factId(str(scope.object)));
  if (!conceptId) return;
  const sources: FactSnapshot[] = [], evidence: Evidence[] = [];
  for (const raw of arr(d.evidence_refs)) {
    const ref = trySync(() => witness(raw));
    if (!ref) return;
    const source = await open(ref.id);
    if (!source || source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) return;
    sources.push(source);
    const direction = rec(raw).direction;
    evidence.push({
      ...ref, itemId: str(rec(raw).anchor), kind: 'legacy',
      direction: direction === 'support' || direction === 'contradict' ? direction : 'context',
    });
  }
  if (!evidence.some(e => e.direction === 'support') || evidence.some(e => e.direction === 'contradict')) return;
  if (d.belief || arr(d.evidence_refs).some(r => rec(r).basis_digest)) {
    const refs = await assertionSupport(tx, fact, 'teaching', conceptId, new Date().toISOString());
    if (!refs?.length) return;
    for (const ref of refs) {
      const basis = await open(ref.id);
      if (!basis || basis.ref.rev !== ref.rev || basis.accessEpoch !== ref.epoch) return;
      sources.push(basis);
    }
  }
  return { fact, sources, conceptId, rule: str(d.text), pattern: str(d.text), evidence };
}

async function formalGrade(
  tx: ReadTransaction, attempt: ReturnType<typeof workbookAttempt>, fact: FactSnapshot, maySend: WorkspaceSourceRecipient,
  grades: WorkspaceAssessmentBasis[],
) {
  const release = attempt.paper.assessmentRelease;
  if (!release) return;
  const grade = await readWorkbookAssessment(tx, release, fact.ref, { purpose, maySend });
  if (grade.state !== 'complete' || !('derivationId' in grade) || !grade.derivationId) return;
  const slotType = workbookFormalAssessmentType;
  const slotKey = formalAssessmentSlotKey(slotType, grade.releaseRef, grade.submissionRef);
  const basis = await workspaceAssessmentBasis(tx, {
    kind: 'slot', mode: 'following', slotType, slotKey, derivationId: derivationId(grade.derivationId),
  }, maySend);
  if (!basis) return;
  grades.push(basis);
  return grade;
}

async function attemptGrades(
  tx: ReadTransaction, fact: FactSnapshot, attempt: ReturnType<typeof workbookAttempt>, maySend: WorkspaceSourceRecipient,
  trackGrade: boolean,
) {
  const sources: Parameters<SourceTrack>[] = [];
  const { paper, feedback } = attempt;
  const grades: WorkspaceAssessmentBasis[] = [];
  const assessed = trackGrade
    ? await readWorkspaceAttemptAssessments(tx, fact, maySend, b => grades.push(b), (...args) => { sources.push(args); })
    : undefined;
  const appeals = !trackGrade
    ? await readWorkspaceAppealGrades(tx, fact, maySend, (...args) => { sources.push(args); })
    : undefined;
  const formal = trackGrade ? await formalGrade(tx, attempt, fact, maySend, grades) : undefined;
  const wrong = feedback.flatMap(f => {
    const grade = assessed?.assessments.find(a => a.questionId === f.questionId);
    const appeal = appeals?.get(f.questionId);
    const projected = formalItemOutcome(paper, f.questionId, formal);
    const result = grade?.verdict ?? appeal?.verdict ?? projected?.result ?? f.result;
    if (result !== 'incorrect' && result !== 'partial') return [];
    const errorStage = grade ? canonicalErrorStage('errorStage' in grade && grade.errorStage) : projected?.errorStage ?? f.errorStage;
    const scored = formal?.result?.outcomes.find(o => o.itemId === f.questionId && o.state === 'scored' && o.misconceptionTag);
    const tag = scored?.state === 'scored' ? scored.misconceptionTag : undefined;
    return [{
      questionId: f.questionId, result, errorStage,
      gradeId: grade ? assessed?.gradeIds.get(f.questionId) : formal?.derivationId,
      cause: assessmentCause({ stage: errorStage, tag, reason: rec(f).mistakeReason }),
    }];
  });
  return { wrong, sources, grades, paper };
}

function gradedMistakeReader(tx: ReadTransaction, maySend: Recipient, trackGrade: boolean) {
  async function prepare(fact: FactSnapshot) {
    const attempt = trySync(() => workbookAttempt(fact.value));
    if (!attempt) return;
    const common: Parameters<SourceTrack>[] = [[fact, 'following']];
    const open = await workbookQuestionReader(tx, fact, { purpose, maySend, track: (...args) => common.push(args) });
    if (!open) return;
    const grades = memoAsync(() => attemptGrades(tx, fact, attempt, maySend, trackGrade));
    return async (itemId?: string) => {
      const sources = [...common];
      if (!await open(itemId, (...args) => sources.push(args))) return;
      const result = await grades();
      return { ...result, sources: [...sources, ...result.sources] };
    };
  }
  // 只在本次读取、同一接收人内按已授权快照复用。不同题位的来源不能相互背书。
  const attempts = new WeakMap<FactSnapshot, ReturnType<typeof prepare>>();
  return async (fact: FactSnapshot, itemId?: string) => {
    let pending = attempts.get(fact);
    if (!pending) attempts.set(fact, pending = prepare(fact));
    return (await pending)?.(itemId);
  };
}

export function readGradedMistakes(
  tx: ReadTransaction, fact: FactSnapshot, maySend: WorkspaceSourceRecipient, trackGrade: boolean, itemId?: string,
) {
  return gradedMistakeReader(tx, maySend, trackGrade)(fact, itemId);
}

async function observe(
  tx: ReadTransaction, fact: FactSnapshot, open: Open, maySend: Recipient, replaced: ReadonlySet<string>,
  readMistakes: ReturnType<typeof gradedMistakeReader>,
): Promise<Observation | undefined> {
  const row = trySync(() => contribution(fact.value));
  if (!row) return;
  const { source: ref, itemId, conceptId, origin } = row;
  if (replaced.has(ref.id)) return;
  const source = await open(ref.id);
  if (source?.type !== origin || source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) return;
  const sources = [source], data = rec(source.value);
  const event = (kind: Evidence['kind'], direction: Evidence['direction']): Evidence => ({ ...ref, itemId, kind, direction });
  const base = { conceptId, fact, sources };
  if (origin === 'activity.interactiveCheck') {
    if (data.turnId) {
      const turn = await open(str(data.turnId));
      if (turn?.type !== 'activity.studyTurn' || rec(turn.value).sessionId !== data.sessionId) return;
      sources.push(turn);
    }
    return {
      ...base, ...assessmentCause({ stage: data.errorStage }),
      evidence: [event('interactive', data.outcome === 'incorrect' ? 'support' : 'context')],
    };
  }
  if (origin === 'activity.workbookCorrection') {
    const attempt = await open(str(rec(data.attempt).id));
    if (!attempt || attempt.ref.rev !== rec(data.attempt).rev || attempt.accessEpoch !== data.accessEpoch) return;
    const question = arr(rec(rec(attempt.value).paper).questions).map(rec).find(q => q.id === itemId);
    if (question?.intakeBasis && !await openWorkbookQuestionSources(tx, attempt, {
      purpose, maySend, track: fact => { sources.push(fact); },
    }, itemId)) return;
    sources.push(attempt);
    return { ...base, evidence: [event('correction', data.verdict === 'correct' ? 'contradict' : 'context')] };
  }
  if (origin === 'learner.cognitiveRebuttal') return { ...base, evidence: [event('rebuttal', 'contradict')] };
  if (origin === 'companion.memoryAssertion') {
    const refs = await assertionSupport(tx, source, 'teaching', conceptId, new Date().toISOString());
    if (!refs?.length) return;
    for (const w of refs) {
      const basis = await open(w.id);
      if (!basis || basis.ref.rev !== w.rev || basis.accessEpoch !== w.epoch) return;
      sources.push(basis);
    }
    const turn = await open(str(rec(data.belief).turn));
    if (!turn) return;
    sources.push(turn);
    return { ...base, evidence: [event('dialogue', 'context')] };
  }
  if (origin === 'activity.studyTurn') {
    const object = rec(data.currentObject);
    const attempt = await open(str(object.id));
    if (!attempt || attempt.ref.rev !== object.rev) return;
    sources.push(attempt);
    return { ...base, evidence: [event('dialogue', 'context')] };
  }
  const result = await readMistakes(source, itemId);
  const loss = result?.wrong.find(f => f.questionId === itemId);
  if (!result || !loss) return;
  sources.push(...result.sources.slice(1).map(([s]) => s));
  for (const { facts } of result.grades) {
    for (const w of facts) {
      const opened = await open(w.id);
      if (!opened || opened.ref.rev !== w.rev || opened.accessEpoch !== w.accessEpoch) return;
      sources.push(opened);
    }
  }
  return {
    ...base, confirmed: true, ...loss.cause, evidence: [{
      ...event(result.paper.assessmentRelease ? 'formal' : 'workbook', 'support'),
      ...(loss.gradeId && { derivationId: loss.gradeId }),
    }],
  };
}

async function competition(
  tx: ReadTransaction, slot: Awaited<ReturnType<typeof readSlotDerivations>>[number], open: Open,
): Promise<Competition | undefined> {
  if (!isModelCompetitionOutput(slot.value) || slot.value.state !== 'observed') return;
  const manifest = parseManifest(slot.manifest);
  if (!await manifestValidFor(tx, manifest, 'teaching', true)) return;
  const sources: FactSnapshot[] = [];
  for (const input of manifest.inputs) {
    if (input.kind !== 'fact') return;
    const source = await open(input.id);
    if (!source || source.ref.rev !== input.rev || source.accessEpoch !== input.accessEpoch) return;
    sources.push(source);
  }
  if (!sources.length || !slot.value.evidence_refs.length ||
      !slot.value.evidence_refs.every(r => sources.some(s => s.ref.id === r.id && s.ref.rev === r.rev))) return;
  return { output: slot.value, id: slot.id, gatherTick: slot.gatherTick, sources };
}

async function misconceptionEvidence(tx: ReadTransaction, recipient: Recipient) {
  const held = await listMemoryHolds(tx);
  const rootAllowed = (fact: FactSnapshot) => !held.has(str(rec(fact.value).sessionId)) &&
    !rec(fact.value).turnOnly && recipient(fact);
  const maySend = (fact: FactSnapshot) => !held.has(fact.ref.id) && rootAllowed(fact);
  const readers = snapshotFactReaders(tx);
  const rootReader = readers('teaching', rootAllowed);
  const reader = readers('teaching', maySend);
  const readMistakes = gradedMistakeReader(tx, maySend, true);
  const live = await listLiveFactRows(tx, {
    types: [misconceptionType, mistakeCrystalType, 'companion.memoryAssertion'], order: 'changed_desc',
  });
  const replaced = collectSupersededClaimIds(live).get('companion.memoryAssertion') ?? new Set<string>();
  return { held, maySend, reader, rootReader, readMistakes, live, replaced };
}

// 本人教学视角只共享基础证据。存储复核、外部来源检查和概念筛选都留在每次读取内。
export function learnerMisconceptions(tx: ReadTransaction) {
  return { tx, evidence: memoAsync(() => misconceptionEvidence(tx, () => true)) };
}
export type LearnerMisconceptions = ReturnType<typeof learnerMisconceptions>;

export async function readMisconceptions(
  tx: ReadTransaction, recipient: Recipient | LearnerMisconceptions, concepts?: readonly string[],
  options: {
    before?: bigint; includeResolved?: boolean; check?: (fact: FactSnapshot) => Promise<boolean>;
    preloadFollowing?: (ids: readonly FactId[]) => Promise<void>;
  } = {},
) {
  if (typeof recipient !== 'function' && recipient.tx !== tx) throw new Error('错因依据不属于本次读取。');
  const { held, maySend, reader, rootReader, readMistakes, live, replaced } = typeof recipient === 'function'
    ? await misconceptionEvidence(tx, recipient) : await recipient.evidence();
  const openWith = (r: typeof reader): Open => async (id, ref) => {
    const fact = await readAvailable(() => ref ? r.reopen({ ...ref, mode: 'pinned' })
      : r.fact(factId(id), { mode: 'following' }));
    return fact && (!options.check || await options.check(fact)) ? fact : undefined;
  };
  const rootOpen = openWith(rootReader), open = openWith(reader);
  const rows = live.filter(row => {
    if (!grantsPurpose(row.purpose, purpose)) return false;
    const d = rec(row.data);
    if (options.before !== undefined && BigInt(row.changedTick) >= options.before) return false;
    if (row.type === 'companion.memoryAssertion' &&
        (d.kind !== 'misconception' || replaced.has(row.id) || !str(rec(d.scope).object))) return false;
    const concept = str(d.conceptId ?? rec(d.scope).object);
    return !d.withdrawn && !held.has(concept) && (!concepts?.length || concepts.includes(concept));
  });
  if (rows.length) {
    const ids = rows.map(r => r.id);
    await rootReader.preloadFollowing(ids);
    const references = rows.flatMap(row => {
      const item = row.type === misconceptionType && trySync(() => contribution(row.data));
      return item ? [factId(item.source.id)] : [];
    });
    await reader.preloadFollowing(references);
    await options.preloadFollowing?.(ids);
  }
  const observations: Observation[] = [], unsupported = [];
  for (const row of rows) {
    const fact = await rootOpen(row.id);
    if (!fact) continue;
    const item = fact.type === misconceptionType ? await observe(tx, fact, open, maySend, replaced, readMistakes)
      : fact.type === mistakeCrystalType ? await legacyCrystal(fact, open) : await legacyAssertion(tx, fact, open);
    if (item && (!options.check || fact.type !== misconceptionType ||
        (await Promise.all(item.sources.map(s => options.check!(s)))).every(Boolean))) observations.push(item);
    else if (!held.has(row.id)) unsupported.push({ id: row.id, rev: row.currentRev });
  }
  const signals = new Map<string, Competition>();
  const slotKeys = [...new Set(observations.map(o => o.conceptId))];
  const slots = slotKeys.length ? await readSlotDerivations(tx, {
    slotTypes: [modelCompetitionType], slotKeys, derivers: [modelCompetitionDeriver],
    lifecycles: ['effective'], onlyLive: true, currentOnly: true,
  }) : [];
  const byConcept = new Map(slots.map(slot => [slot.slotKey, slot]));
  for (const key of slotKeys) {
    const slot = byConcept.get(key);
    if (!slot) continue;
    const signal = await competition(tx, slot, open);
    if (signal) signals.set(slot.slotKey, signal);
  }
  const isHeldGroup = (m: OpenedMisconception) =>
    held.has(m.value.id) || held.has(m.fact.ref.id) || m.sources.some(s => held.has(s.ref.id));
  const items = foldMisconceptions(observations, signals)
    .filter(m => !isHeldGroup(m) && (options.includeResolved || m.value.status !== 'resolved'));
  return { items, unsupported };
}
export function diagnosisCrystals(diagnosis: { readonly concept_history?: unknown }, crystals: readonly OpenedMisconception[]) {
  const history = (diagnosis.concept_history ?? {}) as {
    state?: string; concepts?: readonly { conceptId: string }[]; conceptIds?: readonly string[];
  };
  const ids = history.state === 'observed' ? (history.concepts ?? []).map(item => item.conceptId) : history.conceptIds ?? [];
  return crystals.filter(({ value }) => ids.includes(value.conceptId))
    .map(({ fact, value }) => ({ id: fact.ref.id, rev: fact.ref.rev, rule: value.rule, source_refs: value.sourceRefs }));
}
