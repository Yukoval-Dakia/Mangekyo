import {
  conceptIdentities, derivationId, factId, listLiveFactRows, parseManifest, readAvailable, readLearnerClock, readObjectCatalog,
  readSlotDerivations, revalidateManifest, snapshotFactReaders, type FactId, type FactSnapshot, type LiveFactRow,
  type ModelCompetitionOutputV1, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import { formalItemOutcome } from '@mangekyo/module-activity/views/workbook';
import { memoAsync } from '@mangekyo/module-activity/views/validation';
import { releaseItemOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { workbookGrantHistory } from '@mangekyo/module-activity/views/workbook-bank';
import {
  workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { mistakeCrystal, mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { arr, canonicalErrorStage, rec, str } from '@mangekyo/module-learner/views/mastery';
import {
  assessmentCause, contribution, contributionId, contributions, foldMisconceptions, misconceptionType,
  type Competition, type Evidence, type Observation, type OpenedMisconception,
} from '@mangekyo/module-learner/views/misconception';
import {
  misconceptionPatternId, misconceptionPatternType, parseMisconceptionPattern, type MisconceptionPattern,
} from '@mangekyo/module-learner/views/misconception-pattern';
import {
  isMisconceptionStateValue, liveMisconceptionState, misconceptionStateDeriver, misconceptionStateType,
  type MisconceptionCompetition, type StateEvidence,
} from '@mangekyo/module-learner/views/misconception-state';
import { competitionSignature } from '@mangekyo/module-learner/views/model-competition-engine';
import {
  knowledgeEdgeType, openKnowledgeEdgeRevision, parseKnowledgeEdge, type KnowledgeEndpoint, type KnowledgeSourceUse,
} from '@mangekyo/module-content/views/knowledge-edge';
import { isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { witness } from '@mangekyo/module-learner/views/memory-evidence';
import { grantsPurpose, manifestValidFor, trySync } from '../core/read-support.ts';
import { purpose, storageRead } from '../core/identity.ts';
import { openWorkbookQuestionSources, workbookQuestionReader, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';
import {
  readWorkspaceAppealGrades, readWorkspaceAttemptAssessments, staleFormalAssessmentFacts, workspaceAssessmentBasis,
  type WorkspaceAssessmentBasis,
} from './workspace-read.ts';
import {
  boundAssessmentPhotos, competitionPhotosAllowed, formalAssessmentSlotKey, readWorkbookAssessment,
} from '../core/workbook-assessment-read.ts';
import { assertionSupport } from './assertion-evidence.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { misconceptionRoots, readGradeSlots, readMisconceptionCheckpoint } from '../core/misconception-checkpoint.ts';
import type { ContextRead } from './learner-context.ts';

type SourceRef = ReturnType<typeof witness>;
type Open = (id: string, pinned?: SourceRef) => Promise<FactSnapshot | undefined>;
type Use = 'teaching' | 'background-research';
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

async function legacyAssertion(
  tx: ReadTransaction, fact: FactSnapshot, open: Open, held?: ReadonlySet<string>,
): Promise<Observation | undefined> {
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
    const refs = await assertionSupport(tx, fact, 'teaching', conceptId, new Date().toISOString(), held);
    if (!refs?.length) return;
    for (const ref of refs) {
      const basis = await open(ref.id);
      if (!basis || basis.ref.rev !== ref.rev || basis.accessEpoch !== ref.epoch) return;
      sources.push(basis);
    }
  }
  return { fact, sources, conceptId, rule: str(d.text), pattern: str(d.text), evidence };
}

type StaleFormalGrade = { derivationId: string; facts: WorkspaceAssessmentBasis['facts'] };

async function formalGrade(
  tx: ReadTransaction, attempt: ReturnType<typeof workbookAttempt>, fact: FactSnapshot,
  maySend: WorkspaceSourceRecipient, grades: WorkspaceAssessmentBasis[], use: Use,
  allowStaleFormalFacts: boolean, staleFormal: StaleFormalGrade[], held?: ReadonlySet<string>,
) {
  const release = attempt.paper.assessmentRelease;
  if (!release) return;
  const grade = await readWorkbookAssessment(tx, release, fact.ref, {
    purpose: use, maySend, ...(held ? { held } : {}),
  });
  if (grade.state !== 'complete' || !('derivationId' in grade) || !grade.derivationId) return;
  const slotType = workbookFormalAssessmentType;
  const slotKey = formalAssessmentSlotKey(slotType, grade.releaseRef, grade.submissionRef);
  const slot = {
    kind: 'slot' as const, mode: 'following' as const, slotType, slotKey, derivationId: derivationId(grade.derivationId),
  };
  const basis = await workspaceAssessmentBasis(tx, slot, maySend, use, held);
  if (basis) {
    grades.push(basis);
    return grade;
  }
  if (!allowStaleFormalFacts) return;
  const facts = await staleFormalAssessmentFacts(tx, slot, maySend, use, held);
  if (!facts) return;
  staleFormal.push({ derivationId: grade.derivationId, facts });
  return grade;
}

async function attemptGrades(
  tx: ReadTransaction, fact: FactSnapshot, attempt: ReturnType<typeof workbookAttempt>,
  maySend: WorkspaceSourceRecipient, trackGrade: boolean, use: Use, allowStaleFormalFacts: boolean,
  held?: ReadonlySet<string>,
) {
  const sources: Parameters<SourceTrack>[] = [];
  const { paper, feedback } = attempt;
  const grades: WorkspaceAssessmentBasis[] = [];
  const assessed = trackGrade
    ? await readWorkspaceAttemptAssessments(
        tx, fact, maySend, b => grades.push(b), (...args) => { sources.push(args); }, use, held,
      )
    : undefined;
  const appeals = !trackGrade
    ? await readWorkspaceAppealGrades(tx, fact, maySend, (...args) => { sources.push(args); })
    : undefined;
  const formalRead: StaleFormalGrade[] = [];
  const formal = trackGrade
    ? await formalGrade(tx, attempt, fact, maySend, grades, use, allowStaleFormalFacts, formalRead, held)
    : undefined;
  const staleFormal = formalRead[0];
  // Archived attempts can carry the original stage and help level that pre-submit history reads from stored feedback.
  const rawFeedback = new Map(arr(rec(fact.value).feedback).map(rec).map(row => [String(row.questionId), row]));
  const stages = new Map([...rawFeedback].map(([questionId, row]) => [questionId, canonicalErrorStage(row.errorStage)]));
  const gradeIds = new Map<string, string>();
  const judgments = new Map<string, 'correct' | 'partial' | 'incorrect'>();
  const wrong = feedback.flatMap(f => {
    const grade = assessed?.assessments.find(a => a.questionId === f.questionId);
    const appeal = appeals?.get(f.questionId);
    const projected = formalItemOutcome(paper, f.questionId, formal);
    const result = grade?.verdict ?? appeal?.verdict ?? projected?.result ??
      (releaseItemOf(paper, f.questionId) ? undefined : f.result);
    const gradeId = grade ? assessed?.gradeIds.get(f.questionId) : projected && formal?.derivationId;
    if (gradeId) gradeIds.set(f.questionId, gradeId);
    if (result === 'correct' || result === 'incorrect' || result === 'partial') judgments.set(f.questionId, result);
    if (result !== 'incorrect' && result !== 'partial') return [];
    const errorStage = grade ? canonicalErrorStage('errorStage' in grade && grade.errorStage)
      : projected ? projected.errorStage : f.errorStage ?? stages.get(f.questionId);
    const scored = formal?.result?.outcomes.find(o => o.itemId === f.questionId && o.state === 'scored' && o.misconceptionTag);
    const tag = scored?.state === 'scored' ? scored.misconceptionTag : undefined;
    const helpLevel = rawFeedback.get(f.questionId)?.helpLevel ?? rec(f).helpLevel;
    return [{
      questionId: f.questionId, result, errorStage,
      ...(typeof helpLevel === 'string' ? { helpLevel } : {}),
      gradeId,
      cause: assessmentCause({ stage: errorStage, tag, reason: rawFeedback.get(f.questionId)?.mistakeReason }),
    }];
  });
  return {
    wrong, judgments, gradeIds, sources, grades, paper, appeals: assessed?.appeals ?? appeals,
    ...(staleFormal ? { staleFormal } : {}),
  };
}

export function gradedMistakeReader(
  tx: ReadTransaction, maySend: Recipient, trackGrade: boolean, use: Use = purpose,
  allowStaleFormalFacts = false, held?: ReadonlySet<string>,
) {
  async function prepare(fact: FactSnapshot) {
    const attempt = trySync(() => workbookAttempt(fact.value));
    if (!attempt) return;
    const common: Parameters<SourceTrack>[] = [[fact, 'following']];
    const open = await workbookQuestionReader(tx, fact, {
      purpose: use, maySend, ...(held ? { held } : {}), track: (...args) => common.push(args),
    });
    if (!open) return;
    const grades = memoAsync(() =>
      attemptGrades(tx, fact, attempt, maySend, trackGrade, use, allowStaleFormalFacts, held));
    return async (itemId?: string) => {
      const sources = [...common];
      if (!await open(itemId, (...args) => sources.push(args))) return;
      const result = await grades();
      const appeal = itemId && result.appeals?.get(itemId);
      const extra = !itemId ? result.sources : result.sources.filter(([source]) =>
        appeal && (source.ref.id === appeal.ref.id ||
          appeal.basisRefs.some(r => r.id === source.ref.id && r.rev === source.ref.rev)));
      return { ...result, attempt, sources: [...sources, ...extra] };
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

// Workbooks are immutable after submission. A later legacy pointer cannot restart a broken grant chain.
export function attemptGrantReader(tx: ReadTransaction) {
  const storage = storageRead(tx);
  const history = memoAsync(async (id: string, rev: number, epoch: string) => {
    const current = await readAvailable(() => storage.fact(factId(id), { mode: 'following' }));
    return current?.ref.rev === rev && current.accessEpoch === epoch && workbookGrantHistory(tx, storage, current, 1, '0');
  });
  return (current: FactSnapshot, ref?: SourceRef) =>
    (!ref || (current.ref.id === ref.id && ref.rev <= current.ref.rev && ref.accessEpoch === String(ref.rev - 1))) &&
    history(current.ref.id, current.ref.rev, current.accessEpoch);
}

async function observe(
  tx: ReadTransaction, fact: FactSnapshot, open: Open, maySend: Recipient, replaced: ReadonlySet<string>,
  readMistakes: ReturnType<typeof gradedMistakeReader>, grants: ReturnType<typeof attemptGrantReader>, use: Use, held: ReadonlySet<string>,
  graded?: { itemId: string; conceptId: FactId },
): Promise<Observation | undefined> {
  const row = graded
    ? { ...graded, source: { ...fact.ref, accessEpoch: fact.accessEpoch }, origin: workbookAttemptType }
    : trySync(() => contribution(fact.value));
  if (!row || (!graded && contributionId(row) !== fact.ref.id)) return;
  const { source: ref, itemId, conceptId, origin } = row;
  if (replaced.has(ref.id)) return;
  const source = await open(ref.id);
  if (source?.type !== origin) return;
  if (origin === workbookAttemptType) {
    if (!await grants(source, ref)) return;
  } else if (source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) return;
  const concept = await open(conceptId);
  if (!concept) return;
  const sources = [source, concept], data = rec(source.value);
  const event = (kind: Evidence['kind'], direction: Evidence['direction']): Evidence => ({
    id: source.ref.id, rev: source.ref.rev, accessEpoch: source.accessEpoch, itemId, kind, direction, origin: source.type,
  });
  const base = { conceptId, fact, sources };
  if (origin === 'activity.interactiveCheck') {
    if (!arr(data.conceptIds).includes(conceptId)) return;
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
    const original = trySync(() => witness({ ...rec(data.attempt), accessEpoch: data.accessEpoch }));
    if (!original || attempt?.type !== workbookAttemptType || !await grants(attempt, original) || data.itemId !== itemId) return;
    if (!await openWorkbookQuestionSources(tx, attempt, {
      purpose: use, maySend, ...(held ? { held } : {}), track: fact => { sources.push(fact); },
    }, itemId)) return;
    sources.push(attempt);
    return { ...base, evidence: [event('correction', data.verdict === 'correct' ? 'contradict' : 'context')] };
  }
  if (origin === 'learner.cognitiveRebuttal') {
    if (data.conceptId !== conceptId) return;
    if (data.targetSubmissionId) {
      const targetId = trySync(() => factId(str(data.targetSubmissionId)));
      if (!targetId) return;
      const target = await open(targetId);
      if (!target || target.ref.id !== itemId) return;
      sources.push(target);
    }
    return { ...base, evidence: [event('rebuttal', 'contradict')] };
  }
  if (origin === 'companion.memoryAssertion') {
    const refs = await assertionSupport(tx, source, use, conceptId, new Date().toISOString(), held);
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
    if (!attempt || !contributions(source, attempt).some(c => c.itemId === itemId && c.conceptId === conceptId)) return;
    const current = await readCurrentLearningObject(tx, {
      kind: 'attempt', id: attempt.ref.id, rev: attempt.ref.rev, itemId,
    }, maySend, undefined, use, undefined, held);
    if (!current || current.basisDigest !== object.basisDigest) return;
    if (!await openWorkbookQuestionSources(tx, attempt, {
      purpose: use, maySend, ...(held ? { held } : {}), track: fact => { sources.push(fact); },
    }, itemId)) return;
    sources.push(attempt);
    return { ...base, evidence: [event('dialogue', 'context')] };
  }
  const result = await readMistakes(source, itemId);
  const loss = result?.wrong.find(f => f.questionId === itemId);
  if (!result || !loss) return;
  const question = result.paper.questions.find(q => q.id === itemId);
  if (!question?.conceptIds?.includes(conceptId)) return;
  const { attempt, staleFormal } = result;
  const paper = await open(attempt.paperId);
  if (paper?.type !== workbookPaperType || !await grants(paper)) return;
  // Validate the attachment binding locally. The image is never a teaching or research packet witness.
  if (!await boundAssessmentPhotos(tx, attempt, [itemId], held)) return;
  sources.push(...result.sources.slice(1).map(([s]) => s.ref.id === paper.ref.id ? paper : s));
  const gradeFacts = [
    ...result.grades.filter(g => g.slot.derivationId === loss.gradeId).flatMap(g => g.facts),
    ...(staleFormal && staleFormal.derivationId === loss.gradeId ? staleFormal.facts : []),
  ];
  for (const w of gradeFacts) {
    const opened = await open(w.id, w.mode === 'pinned' ? witness(w) : undefined);
    if (!opened || opened.ref.rev !== w.rev || opened.accessEpoch !== w.accessEpoch) return;
    sources.push(opened);
  }
  return {
    ...base, confirmed: true, ...loss.cause, evidence: [{
      ...event(releaseItemOf(result.paper, itemId) ? 'formal' : 'workbook', 'support'),
      ...(loss.result ? { result: loss.result } : {}),
      ...(loss.errorStage ? { errorStage: loss.errorStage } : {}),
      ...(loss.helpLevel ? { helpLevel: loss.helpLevel } : {}),
      ...(loss.gradeId && { derivationId: loss.gradeId }),
    }],
  };
}

function storedCompetitionOutput(value: unknown): ModelCompetitionOutputV1 | undefined {
  if (isModelCompetitionOutput(value)) return value;
  const row = rec(value);
  return row.kind === 'value' && isModelCompetitionOutput(row.value) ? row.value : undefined;
}

async function competition(
  tx: ReadTransaction, slot: Awaited<ReturnType<typeof readSlotDerivations>>[number], open: Open, use: Use,
  maySend: Recipient, held: ReadonlySet<string>,
): Promise<Competition | undefined> {
  const output = storedCompetitionOutput(slot.value);
  if (!output || output.state !== 'observed') return;
  const manifest = parseManifest(slot.manifest);
  if (!await manifestValidFor(tx, manifest, use, true)) return;
  const sources: FactSnapshot[] = [];
  for (const input of manifest.inputs) {
    if (input.kind === 'slot' && await workspaceAssessmentBasis(tx, input, maySend, use, held)) continue;
    if (input.kind !== 'fact') return;
    const source = await open(input.id, input.mode === 'pinned' ? witness(input) : undefined);
    if (!source || source.ref.rev !== input.rev || source.accessEpoch !== input.accessEpoch) return;
    if (!await competitionPhotosAllowed(tx, source, held)) return;
    sources.push(source);
  }
  if (!sources.length || !output.evidence_refs.length ||
      !output.evidence_refs.every(r => sources.some(s => s.ref.id === r.id && s.ref.rev === r.rev))) return;
  return { output, id: slot.id, gatherTick: slot.gatherTick, sources };
}

async function misconceptionReaders(
  tx: ReadTransaction, recipient: Recipient, use: Use, preloadedHeld?: ReadonlySet<string>,
  readers = snapshotFactReaders(tx),
) {
  const held = preloadedHeld ?? await listMemoryHolds(tx);
  const persistent = (fact: FactSnapshot) => !held.has(str(rec(fact.value).sessionId)) &&
    !rec(fact.value).turnOnly && !fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));
  const rootAllowed = (fact: FactSnapshot) => persistent(fact) && recipient(fact);
  const maySend = (fact: FactSnapshot) => !held.has(fact.ref.id) && rootAllowed(fact);
  const rootReader = readers(use, rootAllowed);
  const indexReader = readers('storage', fact => !held.has(fact.ref.id) && persistent(fact));
  const reader = readers(use, maySend);
  const readMistakes = gradedMistakeReader(tx, maySend, true, use, true, held);
  const grants = attemptGrantReader(tx);
  return { held, maySend, reader, rootReader, indexReader, readMistakes, grants };
}

function misconceptionRows(live: readonly LiveFactRow[]) {
  const replaced = collectSupersededClaimIds(live).get('companion.memoryAssertion') ?? new Set<string>();
  return { live, replaced };
}

function misconceptionEvidence(
  tx: ReadTransaction, recipient: Recipient, use: Use, preloadedHeld?: ReadonlySet<string>,
  rootConcepts?: readonly string[], readers?: ContextRead['readers'],
) {
  const shared = memoAsync(() => misconceptionReaders(tx, recipient, use, preloadedHeld, readers));
  const ledger = memoAsync(async () => {
    if (rootConcepts?.length) {
      // Keep cross-concept supersessions, even when their purpose is storage only.
      const ids = (await conceptIdentities(tx, misconceptionRoots, rootConcepts, true)).map(row => row.id);
      return misconceptionRows(ids.length
        ? await listLiveFactRows(tx, { ids, types: misconceptionRoots, order: 'changed_desc' }) : []);
    }
    const live = await readObjectCatalog(tx, { types: misconceptionRoots, order: 'changed_desc' });
    return misconceptionRows(live);
  });
  return async (checkpoint?: Awaited<ReturnType<typeof readMisconceptionCheckpoint>>) => {
    const readers = await shared();
    const rows = checkpoint ? misconceptionRows(checkpoint.live) : await ledger();
    return { ...readers, ...rows };
  };
}

// 本人教学视角只共享基础证据。存储复核、外部来源检查和概念筛选都留在每次读取内。
export function learnerMisconceptions(tx: ReadTransaction, preloadedHeld?: ReadonlySet<string>) {
  return { tx, evidence: misconceptionEvidence(tx, () => true, purpose, preloadedHeld) };
}
export type LearnerMisconceptions = ReturnType<typeof learnerMisconceptions>;

export async function readMisconceptions(
  tx: ReadTransaction, recipient: Recipient | LearnerMisconceptions, concepts?: readonly string[],
  options: {
    purpose?: Use; before?: bigint; includeResolved?: boolean; check?: (fact: FactSnapshot) => Promise<boolean>;
    preloadFollowing?: (ids: readonly FactId[]) => Promise<void>;
    held?: ReadonlySet<string>;
    context?: ContextRead;
    scopeRootsToConcepts?: boolean;
    onCurrent?: (fact: FactSnapshot) => void;
  } = {},
) {
  const use = options.purpose ?? purpose;
  if (options.context && options.context.tx !== tx) throw new Error('错因依据不属于本次读取。');
  if (typeof recipient !== 'function' && (recipient.tx !== tx || use !== purpose)) throw new Error('错因依据不属于本次读取。');
  const checkpoint = concepts?.length && options.before === undefined
    ? await readMisconceptionCheckpoint(tx, concepts) : undefined;
  const evidence = typeof recipient === 'function'
    ? misconceptionEvidence(tx, recipient, use, options.held ?? options.context?.held,
        options.scopeRootsToConcepts ? concepts : undefined, options.context?.readers)
    : recipient.evidence;
  const { held, maySend, reader, rootReader, indexReader, readMistakes, live, replaced, grants } =
    await evidence(checkpoint);
  const openWith = (r: typeof reader): Open => async (id, ref) => {
    const fact = await readAvailable(() => ref ? r.reopen({ ...ref, mode: 'pinned' })
      : r.fact(factId(id), { mode: 'following' }));
    if (!fact || (options.check && !await options.check(fact))) return;
    if (r !== indexReader && !ref && !fact.equivalentSince) options.onCurrent?.(fact);
    return fact;
  };
  const rootOpen = openWith(rootReader), indexOpen = openWith(indexReader), open = openWith(reader);
  // Only immutable attempt indexes may be looked up through storage. Never widen the source reader.
  const indexes = new Set<string>();
  const aliases = new Map<string, string>();
  const blocked = new Set<string>();
  const rawPatterns = new Map<string, { row: typeof live[number]; pattern: MisconceptionPattern }>();
  for (const row of live) {
    if (row.type !== misconceptionPatternType || held.has(row.id)) continue;
    const pattern = trySync(() => parseMisconceptionPattern(row.data));
    if (pattern) rawPatterns.set(row.id, { row, pattern });
  }
  const resolvePattern = (id: FactId) => {
    const seen = new Set<string>();
    let current = id;
    for (let depth = 0; depth < 16; depth += 1) {
      if (seen.has(current)) return;
      seen.add(current);
      const found = rawPatterns.get(current);
      if (!found || found.pattern.withdrawn) return;
      if (found.pattern.mergedIntoId === null) return { row: found.row, pattern: found.pattern };
      current = found.pattern.mergedIntoId;
    }
    return;
  };
  const rows = live.filter(row => {
    if (row.type === misconceptionPatternType) return false;
    const d = rec(row.data);
    if (row.type === misconceptionType && d.origin === workbookAttemptType) {
      const entry = trySync(() => contribution(d));
      if (!entry || contributionId(entry) !== row.id) return false;
      const key = JSON.stringify([entry.source.id, entry.itemId, entry.conceptId]);
      aliases.set(row.id, key);
      if (held.has(row.id) || d.withdrawn || row.currentRev !== 1 || row.accessEpoch !== '0') blocked.add(key);
      if (!grantsPurpose(row.purpose, use) && grantsPurpose(row.purpose, 'storage')) indexes.add(row.id);
    }
    if (row.type === misconceptionType && d.patternId !== undefined) {
      const pointerPattern = factId(str(d.patternId));
      const target = resolvePattern(pointerPattern);
      const concept = str(d.conceptId);
      if ((!target && rawPatterns.has(pointerPattern)) || (target && target.pattern.conceptId !== concept)) return false;
    }
    if (!indexes.has(row.id) && !grantsPurpose(row.purpose, use)) return false;
    if (use !== purpose && row.type !== misconceptionType) return false;
    if (options.before !== undefined && BigInt(row.changedTick) >= options.before) return false;
    if (row.type === 'companion.memoryAssertion' &&
        (d.kind !== 'misconception' || replaced.has(row.id) || !str(rec(d.scope).object))) return false;
    const concept = str(d.conceptId ?? rec(d.scope).object);
    return !d.withdrawn && !held.has(concept) && (!concepts?.length || concepts.includes(concept));
  });
  if (rows.length) {
    const ids = rows.map(r => r.id);
    await rootReader.preloadFollowing(ids.filter(id => !indexes.has(id)));
    await indexReader.preloadFollowing(ids.filter(id => indexes.has(id)));
    const references = rows.flatMap(row => {
      const item = row.type === misconceptionType && trySync(() => contribution(row.data));
      return item ? [factId(item.source.id), item.conceptId] : [];
    });
    await reader.preloadFollowing(references);
    await options.preloadFollowing?.([...ids, ...references]);
  }
  const observations: Observation[] = [], unsupported = [];
  const seen = new Set<string>();
  const patternIdsByConcept = new Map<FactId, Map<string, FactId>>();
  const inferPattern = (concept: FactId, pattern = 'unclassified') => {
    let ids = patternIdsByConcept.get(concept);
    if (!ids) patternIdsByConcept.set(concept, ids = new Map());
    let id = ids.get(pattern);
    if (!id) ids.set(pattern, id = misconceptionPatternId(concept, pattern));
    return id;
  };
  for (const row of rows.reverse()) {
    const key = aliases.get(row.id);
    if (key && (seen.has(key) || blocked.has(key))) continue;
    if (key) seen.add(key);
    const fact = await (indexes.has(row.id) ? indexOpen : rootOpen)(row.id);
    if (!fact) continue;
    const item = fact.type === misconceptionType
      ? await observe(tx, fact, open, maySend, replaced, readMistakes, grants, use, held)
      : fact.type === mistakeCrystalType ? await legacyCrystal(fact, open)
      : await legacyAssertion(tx, fact, open, held);
    if (item && fact.type === misconceptionType) {
      const raw = rec(fact.value);
      const pointerPattern = raw.patternId === undefined ? undefined : factId(str(raw.patternId));
      const inferred = inferPattern(item.conceptId, item.pattern);
      const resolved = resolvePattern(pointerPattern ?? inferred) ?? (pointerPattern ? undefined : resolvePattern(inferred));
      if (pointerPattern !== undefined) {
        if (!resolvePattern(pointerPattern)) continue;
      }
      if (resolved) {
        if (resolved.pattern.conceptId !== item.conceptId) continue;
        item.patternId = resolved.row.id;
        item.pattern = resolved.pattern.patternKey;
        if (resolved.pattern.errorStage) item.stage = resolved.pattern.errorStage;
      } else {
        item.patternId = inferred;
      }
    }
    if (item && (!options.check || fact.type !== misconceptionType ||
        (await Promise.all(item.sources.map(s => options.check!(s)))).every(Boolean))) {
      observations.push(item);
    } else if (!key && !held.has(row.id) && grantsPurpose(row.purpose, use)) unsupported.push({ id: row.id, rev: row.currentRev });
  }
  // Pending items never create pointers. A later grade locates the submission, never authorizes it.
  const slotsForGrades = checkpoint?.slotsForGrades ?? await readGradeSlots(tx);
  const indexed = new Set(aliases.values());
  const attempts = new Set(slotsForGrades.flatMap(slot => {
    if (options.before !== undefined && BigInt(slot.changedTick) >= options.before) return [];
    const scope = rec(slot.scopeKeys);
    const id = str(scope.attemptId ?? rec(scope.submissionRef).id);
    return id ? [id] : [];
  }));
  for (const id of attempts) {
    const fact = await open(id);
    if (fact?.type !== workbookAttemptType) continue;
    const attempt = trySync(() => workbookAttempt(fact.value));
    if (!attempt) continue;
    for (const q of attempt.paper.questions) {
      if (!releaseItemOf(attempt.paper, q.id) &&
          !attempt.feedback.some(f => f.questionId === q.id && f.result === 'pending')) continue;
      for (const conceptId of q.conceptIds ?? []) {
        if (concepts?.length && !concepts.includes(conceptId)) continue;
        if (indexed.has(JSON.stringify([id, q.id, conceptId]))) continue;
        const item = await observe(tx, fact, open, maySend, replaced, readMistakes, grants, use, held,
          { itemId: q.id, conceptId });
        if (!item || (options.check && !(await Promise.all(item.sources.map(options.check))).every(Boolean))) continue;
        const key = inferPattern(conceptId, item.pattern);
        const target = resolvePattern(key);
        if (held.has(key) || (rawPatterns.has(key) && !target)) continue;
        if (target && target.pattern.conceptId !== conceptId) continue;
        item.patternId = target?.row.id ?? key;
        if (target) item.pattern = target.pattern.patternKey;
        observations.push(item);
      }
    }
  }
  observations.reverse();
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
    const signal = await competition(tx, slot, open, use, maySend, held);
    if (signal) signals.set(slot.slotKey, signal);
  }
  const isHeldGroup = (m: OpenedMisconception) =>
    held.has(m.value.id) || held.has(m.value.patternId) || held.has(m.fact.ref.id) ||
    m.sources.some(s => held.has(s.ref.id));
  const folded = foldMisconceptions(observations, signals)
    .filter(m => !isHeldGroup(m) && (options.includeResolved || m.value.status !== 'resolved'));
  const patternIds = [...new Set(folded.map(m => m.value.patternId))];
  const stateSlots = checkpoint && patternIds.every(key => checkpoint.states.some(s => s.slotKey === key))
    ? checkpoint.states : patternIds.length ? await readSlotDerivations(tx, {
    slotTypes: [misconceptionStateType], slotKeys: patternIds, derivers: [misconceptionStateDeriver],
    lifecycles: ['effective'], currentOnly: true, onlyLive: true,
  }) : [];
  const stateByPattern = new Map<string, (typeof stateSlots)[number]>();
  const unwrapState = (value: unknown) => {
    if (isMisconceptionStateValue(value)) return value;
    const row = rec(value);
    return row.kind === 'value' && isMisconceptionStateValue(row.value) ? row.value : undefined;
  };
  for (const slot of stateSlots) {
    const value = unwrapState(slot.value);
    if (!value) continue;
    try {
      if (stateSlots === checkpoint?.states ||
          (await revalidateManifest(tx, parseManifest(slot.manifest))).kind === 'valid') {
        stateByPattern.set(slot.slotKey, { ...slot, value });
      }
    } catch { /* untrusted slot is ignored */ }
  }
  const watermark = ((await readLearnerClock(tx).catch(() => undefined)) ?? '0') as Tick;
  const originKind = (kind: Evidence['kind']): StateEvidence['kind'] =>
    ['workbook', 'formal', 'interactive', 'correction', 'rebuttal', 'dialogue'].includes(kind)
      ? kind as StateEvidence['kind'] : 'context';
  const items = folded.map(item => {
    const patternId = item.value.patternId;
    const resolved = resolvePattern(patternId);
    const pattern: MisconceptionPattern = resolved?.pattern ?? {
      conceptId: item.value.conceptId, patternKey: item.value.patternKey,
      ...(item.value.errorStage ? { errorStage: item.value.errorStage } : {}),
      sourceRefs: [], mergedIntoId: null, withdrawn: false,
    };
    const stateEvidence: StateEvidence[] = [...new Map(item.value.evidenceRefs
      .filter(ref => ref.kind !== 'competition')
      .map(ref => [
        JSON.stringify([ref.id, ref.rev, ref.accessEpoch, ref.itemId, ref.direction]),
        {
          id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch, itemId: ref.itemId,
          origin: ref.origin ?? ref.kind, kind: originKind(ref.kind), direction: ref.direction,
        },
      ])).values()];
    const signal = signals.get(item.value.conceptId);
    const matching = signal && pattern.patternKey
      ? signal.output.competing_models.filter(m => m.model_id === competitionSignature(pattern.patternKey)) : [];
    const competition: MisconceptionCompetition | null = signal && matching.length === 1
      ? {
        derivationId: signal.id, gatherTick: signal.gatherTick, modelId: matching[0]!.model_id,
        sprtState: matching[0]!.sprt_state,
        loadStatus: signal.output.reason === 'relapsed_under_load' ? 'relapsed_under_load' : signal.output.relapse_state,
        output: signal.output,
      } : null;
    const liveState = liveMisconceptionState({
      pattern, patternId, evidence: stateEvidence, competition, status: item.value.status, watermark,
    });
    const slot = stateByPattern.get(patternId);
    let state = liveState, stateRef: OpenedMisconception['value']['stateRef'];
    if (slot && isMisconceptionStateValue(slot.value)) {
      const evidenceKey = (ref: StateEvidence) =>
        JSON.stringify([ref.id, ref.rev, ref.accessEpoch, ref.itemId, ref.origin, ref.kind, ref.direction]);
      const liveKeys = stateEvidence.map(evidenceKey).sort();
      const slotKeys = [...slot.value.support, ...slot.value.contradict, ...slot.value.context].map(evidenceKey).sort();
      const matches = liveKeys.length === slotKeys.length && liveKeys.every((key, index) => key === slotKeys[index]);
      if (matches && slot.value.patternId === patternId) {
        state = { ...slot.value, status: item.value.status, competition };
        stateRef = { id: slot.id, gatherTick: slot.gatherTick as Tick };
      }
    }
    return {
      ...item, value: {
        ...item.value, patternId,
        ...(resolved ? { patternRef: { id: resolved.row.id, rev: resolved.row.currentRev } } : {}),
        state, ...(stateRef ? { stateRef } : {}),
        support: state.support, contradiction: state.contradict, evidenceWatermark: state.evidenceWatermark,
      },
    };
  });
  return { items, unsupported };
}

export type MisconceptionPitfallLink = {
  edgeId: FactId; rev: number; patternId: FactId; scope: string; from: KnowledgeEndpoint;
  sourceUses: readonly KnowledgeSourceUse[];
};
export type MisconceptionPitfallSource = {
  id: FactId; rev: number; accessEpoch: Tick; itemId: string; direction: Evidence['direction'];
  kind: Evidence['kind']; origin: string; type?: string; attemptId?: FactId; attemptRev?: number;
  questionId?: string; prompt?: string; answer?: unknown; result?: string; verdict?: string;
  errorStage?: string; helpLevel?: string; gradingDerivationId?: string; correctedAnswer?: unknown;
};
export type MisconceptionPitfallContextItem = {
  patternId: FactId; conceptId: FactId; conceptTitle?: string; patternKey: string; status: string;
  errorStage?: string; sources: readonly MisconceptionPitfallSource[]; links: readonly MisconceptionPitfallLink[];
};

/** Reverse authorized pitfall links to original items, answers, grading and concept without widening purpose. */
export async function readMisconceptionPitfallContext(
  tx: ReadTransaction, recipient: Recipient | LearnerMisconceptions,
  options: { purpose?: Use; patternIds?: readonly FactId[] } = {},
) {
  const use = options.purpose ?? purpose;
  const { items: opened } = await readMisconceptions(tx, recipient, undefined, { purpose: use });
  const { held, maySend } = typeof recipient === 'function'
    ? await misconceptionReaders(tx, recipient, use) : await recipient.evidence();
  const reader = snapshotFactReaders(tx)(use, maySend);
  const openedPatternIds = new Set(opened.map(item => item.value.patternId));
  const links: MisconceptionPitfallLink[] = [];
  const rows = await listLiveFactRows(tx, {
    types: [knowledgeEdgeType], purpose: use, order: 'changed_desc', limit: 512,
  });
  for (const row of rows) {
    if (held.has(row.id)) continue;
    let edge;
    try { edge = parseKnowledgeEdge(row.data); } catch { continue; }
    if (edge.kind !== 'addresses_pitfall' || edge.to.kind !== 'misconception') continue;
    const projected = await openKnowledgeEdgeRevision({ learner: tx.learner, read: reader }, row.id, { mode: 'following' })
      .catch(() => undefined);
    if (!projected || projected.edge.to.kind !== 'misconception') continue;
    const patternId = projected.edge.to.sourceUse.id;
    if (!openedPatternIds.has(patternId)) continue;
    if (options.patternIds?.length && !options.patternIds.includes(patternId)) continue;
    links.push({
      edgeId: projected.snapshot.ref.id, rev: projected.snapshot.ref.rev, patternId,
      scope: projected.edge.scope, from: projected.edge.from, sourceUses: projected.edge.sourceUses,
    });
  }
  const sourceOf = (ref: Evidence, fact: FactSnapshot | undefined): MisconceptionPitfallSource => {
    const data = fact ? rec(fact.value) : {};
    const base = {
      id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch, itemId: ref.itemId, direction: ref.direction,
      kind: ref.kind, origin: ref.origin ?? ref.kind, ...(fact ? { type: fact.type } : {}),
    };
    if (fact?.type === workbookAttemptType) {
      const question = arr(rec(data.paper).questions).map(rec).find(q => q.id === ref.itemId);
      const feedback = arr(data.feedback).map(rec).find(f => f.questionId === ref.itemId);
      const answer = feedback?.answer ?? rec(data.answers)[ref.itemId];
      const result = ref.result ?? feedback?.result;
      const errorStage = ref.errorStage ?? feedback?.errorStage;
      const helpLevel = ref.helpLevel ?? feedback?.helpLevel;
      return {
        ...base, attemptId: fact.ref.id, attemptRev: fact.ref.rev, questionId: ref.itemId,
        ...(question && typeof question.prompt === 'string' ? { prompt: question.prompt } : {}),
        ...(answer !== undefined ? { answer } : {}),
        ...(typeof result === 'string' ? { result } : {}),
        ...(typeof errorStage === 'string' ? { errorStage } : {}),
        ...(typeof helpLevel === 'string' ? { helpLevel } : {}),
        ...(ref.derivationId ? { gradingDerivationId: ref.derivationId } : {}),
      };
    }
    if (fact?.type === 'activity.workbookCorrection') {
      return {
        ...base, attemptId: factId(str(rec(data.attempt).id)), questionId: str(data.itemId),
        ...(typeof data.verdict === 'string' ? { verdict: data.verdict } : {}),
        ...(data.correctedAnswer !== undefined ? { correctedAnswer: data.correctedAnswer } : {}),
        ...(typeof data.errorStage === 'string' ? { errorStage: data.errorStage } : {}),
      };
    }
    if (fact?.type === 'activity.interactiveCheck') {
      return {
        ...base, ...(typeof data.outcome === 'string' ? { result: data.outcome } : {}),
        ...(typeof data.errorStage === 'string' ? { errorStage: data.errorStage } : {}),
      };
    }
    if (fact?.type === 'activity.studyTurn' || fact?.type === 'learner.cognitiveRebuttal') {
      return { ...base, ...(ref.derivationId ? { gradingDerivationId: ref.derivationId } : {}) };
    }
    return base;
  };
  const contextItems: MisconceptionPitfallContextItem[] = opened
    .filter(item => !options.patternIds?.length || options.patternIds.includes(item.value.patternId))
    .map(item => {
      const concept = item.sources.find(source => source.ref.id === item.value.conceptId);
      const title = concept ? str(rec(concept.value).title) : '';
      const sources = [...new Map(item.value.evidenceRefs.map(ref => {
        const fact = item.sources.find(source => source.ref.id === ref.id);
        const key = JSON.stringify([ref.id, ref.rev, ref.accessEpoch, ref.itemId, ref.direction, ref.origin ?? ref.kind]);
        return [key, sourceOf(ref, fact)] as const;
      })).values()];
      return {
        patternId: item.value.patternId, conceptId: item.value.conceptId,
        ...(title ? { conceptTitle: title } : {}),
        patternKey: item.value.patternKey, status: item.value.status,
        ...(item.value.errorStage ? { errorStage: item.value.errorStage } : {}),
        sources, links: links.filter(link => link.patternId === item.value.patternId),
      };
    });
  return { items: contextItems, links: links.filter(link => openedPatternIds.has(link.patternId)) };
}

// Storage indexes identify a group locally. A teaching packet must be reopenable using its authorized evidence alone.
export function misconceptionWitnesses(item: OpenedMisconception, use: Use = purpose) {
  return [item.fact, ...item.sources].filter(f => f.type !== misconceptionType || grantsPurpose(f.purpose, use));
}

export function reviewMisconceptions(
  items: readonly OpenedMisconception[], submission: ReturnType<typeof busWitnessOf>, itemId: string, use: Use,
) {
  return items.flatMap(item => {
    const supported = item.value.sourceRefs.some(r => r.id === submission.id && r.rev === submission.rev &&
      r.accessEpoch === submission.accessEpoch && r.itemId === itemId);
    if (!supported) return [];
    const witnesses = misconceptionWitnesses(item, use);
    const root = witnesses[0];
    if (!root) return [];
    return [{
      ref: busWitnessOf(root), stage: 'supported' as const, groupId: item.value.id,
      basis: [submission, ...witnesses.map(s => busWitnessOf(s))],
    }];
  });
}

export function diagnosisCrystals(
  diagnosis: { readonly concept_history?: unknown }, crystals: readonly OpenedMisconception[],
  track?: (fact: FactSnapshot) => void,
) {
  const history = (diagnosis.concept_history ?? {}) as {
    state?: string; concepts?: readonly { conceptId: string }[]; conceptIds?: readonly string[];
  };
  const ids = history.state === 'observed' ? (history.concepts ?? []).map(item => item.conceptId) : history.conceptIds ?? [];
  return crystals.filter(({ value }) => ids.includes(value.conceptId))
    .flatMap(item => {
      const witnesses = misconceptionWitnesses(item);
      if (track) witnesses.forEach(fact => track(fact));
      const [root] = witnesses;
      return root ? [{ id: root.ref.id, rev: root.ref.rev, rule: item.value.rule, source_refs: item.value.sourceRefs }] : [];
    });
}
