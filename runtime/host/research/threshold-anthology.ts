import {
  factId, isFactUnavailable, parseManifest, readCurrentValueDerivations, readObjectCatalog, revalidateManifest,
  readable, type ExternalSourceCheck, type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { ConceptEvidenceRow } from '@mangekyo/module-activity/views/concept-evidence';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { isOwnWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { catchUnavailable, memoAsync, optionalRecord } from '@mangekyo/module-activity/views/validation';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { workbookAttempt, workbookAttemptType, WorkbookSourceMismatch } from '@mangekyo/module-activity/views/workbook-values';
import { witnessList } from '@mangekyo/module-learner/views/memory-evidence';
import {
  projectThresholdAnthology, sanitizeMirrorExcerpt, type AnthologyInput, type MasteryMirrorResult,
} from '@mangekyo/module-learner/views/mastery-mirror';
import {
  isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType,
} from '@mangekyo/module-learner/views/model-competition';
import { playbook, playbookType, playbookValidUntil } from '@mangekyo/module-learner/views/playbook';
import { learnerPreferenceType, preferenceUnderstanding } from '@mangekyo/module-learner/views/understanding';
import { allowsFolioSource } from '@mangekyo/module-learner/views/readable-study-folio';
import { suppressedAttemptItems } from '@mangekyo/module-plan/views/metacognitive-patterns';
import { FLOW_DERIVATION_SLOT_TYPES } from '@mangekyo/module-learner/views/record-flow';
import { verifyExternalSourceFact } from '../core/external-source-host.ts';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { trySync, type FactReader } from '../core/read-support.ts';
import { matchesRef, openFactWith } from '../knowledge/claim-evidence.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

// 总览和手账采用相同的暂缓范围。存储快照只提供排除条件，手账见证仍须另经教学用途授权。
export async function readGrowthHolds(tx: ReadTransaction, check: ExternalSourceCheck) {
  const held = await listMemoryHolds(tx);
  const include = async (scope: ReadTransaction, fact: FactSnapshot) =>
    Boolean(await readable(() => verifyExternalSourceFact(scope, fact, 'storage', check, true)));
  const growth = held.size ? (await loadFlowDirectorySnapshot(tx, {
    purpose: 'storage', directory: 'planning',
    includeDerivations: FLOW_DERIVATION_SLOT_TYPES, propagateHolds: true,
    include, excludedIds: held,
  })).snap : undefined;
  const excluded = new Set([...held, ...(growth?.suppressedConceptIds ?? [])]);
  const suppressedItems = growth ? suppressedAttemptItems(growth) : new Set<string>();
  // 先排除整道共享题和所属订正，再走同一套掌握推导，保留可用的预测、误区与认知证据。
  const selectAttempts = (rows: readonly ConceptEvidenceRow[]) => {
    if (!held.size) return rows;
    for (const { conceptId, submission, itemId, basisRefs } of rows) {
      if (excluded.has(conceptId) || held.has(submission.id) || basisRefs.some(ref => excluded.has(ref.id))) {
        suppressedItems.add(`${submission.id}:${itemId}`);
      }
    }
    return rows.filter(row => !suppressedItems.has(`${row.submission.id}:${row.itemId}`) &&
      !(row.evidenceKind === 'correction' && row.basisRefs.some(ref =>
        ref.type === workbookAttemptType && suppressedItems.has(`${ref.id}:${row.itemId}`))));
  };
  return { held, include, growth, excluded, suppressedItems, selectAttempts };
}

export function teachingFacts(read: FactReader, held: ReadonlySet<string>) {
  return memoAsync(async (id: FactId) => {
    if (held.has(id)) return;
    const fact = await openFactWith(read, id);
    return fact && allowsFolioSource(fact) ? fact : undefined;
  });
}
type Open = ReturnType<typeof teachingFacts>;

// 槽按概念聚合，只有当前清单中被实际引用的高负荷作答可以走这条路径。
async function inhibitedAttempts(tx: ReadTransaction, open: Open) {
  const eligible = new Set<string>();
  const slots = await readCurrentValueDerivations(tx, modelCompetitionType, 64);
  for (const row of slots) {
    if (row.deriver !== modelCompetitionDeriver || row.value.kind !== 'value') continue;
    const value = row.value.value;
    if (!isModelCompetitionOutput(value) || value.state !== 'observed' ||
        value.relapse_state !== 'inhibited_under_load' || value.high_load_passes < 1) continue;
    const manifest = trySync(() => parseManifest(row.manifest));
    if (!manifest || (await revalidateManifest(tx, manifest, 'teaching')).kind !== 'valid') continue;
    const inputs = manifest.inputs.filter(i => i.kind === 'fact');
    const current = await Promise.all(inputs.map(async ref => matchesRef(await open(ref.id), ref)));
    if (!current.every(Boolean)) continue;
    for (const ref of value.evidence_refs) {
      if (ref && inputs.some(i => i.id === ref.id && i.rev === ref.rev)) eligible.add(`${row.slot_key}:${ref.id}:${ref.rev}`);
    }
  }
  return eligible;
}

function openAttempts(read: FactReader, open: Open) {
  return memoAsync(async (id: FactId) => {
    const fact = await open(id);
    const attempt = fact && trySync(() => workbookAttempt(fact.value));
    if (!attempt || !await open(factId(attempt.paperId))) return;
    if (attempt.paper.materialId && !await open(factId(attempt.paper.materialId))) return;
    for (const ref of attempt.basis ?? []) {
      if (!matchesRef(await open(ref.id), { rev: ref.rev, accessEpoch: ref.epoch })) return;
    }
    return catchUnavailable(async () => {
      await readFrozenWorkbookBank(read, attempt.paper);
      return attempt;
    }, error => isFactUnavailable(error) || error instanceof WorkbookSourceMismatch);
  });
}

async function readWitness(
  row: ConceptEvidenceRow, open: Open, openAttempt: ReturnType<typeof openAttempts>, excluded: ReadonlySet<string>,
) {
  if (!row.itemId || row.evidenceKind === 'correction' || row.outcome === 'unknown') return;
  const { submission, conceptId, questionId, questionRev, basisRefs } = row;
  const fact = await open(submission.id);
  if (!fact || fact.ref.rev !== submission.rev || fact.type !== submission.type) return;
  const concept = await open(conceptId);
  const title = optionalRecord(concept?.value)?.canonicalName ?? optionalRecord(concept?.value)?.title;
  if (!concept || typeof title !== 'string' || (await open(questionId))?.ref.rev !== questionRev) return;
  for (const ref of basisRefs) {
    const current = await open(ref.id);
    if (current?.ref.rev !== ref.rev || current.type !== ref.type) return;
  }
  const attempt = await openAttempt(submission.id);
  if (!attempt) return;
  const question = attempt.paper.questions.find(q => q.id === row.itemId);
  const answer = attempt.answers[row.itemId];
  if (!question || question.conceptIds?.some(id => excluded.has(id)) || answer == null || !String(answer).trim()) return;
  const excerpt = `${question.prompt} · 我的作答：${answer}`;
  const feedbackCorrect = attempt.feedback.some(entry => entry.questionId === row.itemId && entry.result === 'correct');
  const query = new URLSearchParams({ attempt: submission.id, item: row.itemId });
  const work = {
    workRefId: `${submission.id}:${row.itemId}`, conceptId, occurredAt: attempt.submittedAt, href: `/papers/${attempt.paperId}?${query}`,
  };
  return { work, title, excerpt, feedbackCorrect, highLoad: Boolean(attempt.pacing) || attempt.paper.questions.length >= 4 };
}

// 成长镜已按独立证据选定两端。仅为原题位补充教学授权仍有效的本人作答，不从实证录另选一对。
export async function withMirrorAnswers(
  mirror: MasteryMirrorResult, attempts: readonly ConceptEvidenceRow[], read: FactReader, excluded: ReadonlySet<string>,
): Promise<MasteryMirrorResult> {
  if (mirror.status !== 'ready') return mirror;
  const { card } = mirror;
  const open = teachingFacts(read, excluded);
  const openAttempt = openAttempts(read, open);
  const resolve = async (workRefId: string) => {
    const row = attempts.find(r => r.conceptId === card.conceptId && `${r.submission.id}:${r.itemId}` === workRefId);
    return row && readWitness(row, open, openAttempt, excluded);
  };
  const past = await resolve(card.past.workRefId);
  const present = await resolve(card.present.workRefId);
  return {
    ...mirror,
    card: {
      ...card,
      past: past ? { ...card.past, stuckExcerpt: sanitizeMirrorExcerpt(past.excerpt), href: past.work.href } : card.past,
      present: present ? {
        ...card.present, independentStepExcerpt: sanitizeMirrorExcerpt(present.excerpt), href: present.work.href,
      } : card.present,
    },
  };
}

export async function readOwnWordsPin(value: unknown, open: Open) {
  if (!isOwnWordsClaim(value)) return;
  const claim = optionalRecord(value);
  const scope = optionalRecord(claim?.scope);
  const paperId = optionalRecord(scope?.anchor)?.paperId;
  if (!scope || typeof claim?.text !== 'string' || !Array.isArray(scope.basis)) return;
  const basis = trySync(() => witnessList(scope.basis));
  const paper = typeof paperId === 'string' ? trySync(() => factId(paperId)) : undefined;
  if (!basis || !paper || !await open(paper)) return;
  const current = await Promise.all(basis.map(async ref => matchesRef(await open(ref.id), ref)));
  if (!current.every(Boolean)) return;
  return {
    conceptId: scope.object !== basis.at(-1)?.id ? scope.object : undefined, text: claim.text,
    ...(typeof claim.savedAt === 'string' ? { recordedAt: claim.savedAt } : {}),
  };
}

async function readExtras(tx: ReadTransaction, open: Open, asOf: string) {
  const pins: Array<NonNullable<AnthologyInput['pins']>[number]> = [];
  const playbooks: Array<NonNullable<AnthologyInput['playbooks']>[number]> = [];
  const notes: Array<NonNullable<AnthologyInput['notes']>[number]> = [];
  const rows = await readObjectCatalog(tx, {
    types: [playbookType, learnerPreferenceType], order: 'changed_desc', purpose: 'teaching',
  });
  for (const row of [...rows, ...await currentTakeaways(tx, 'teaching')]) {
    const fact = await open(row.id);
    if (!fact) continue;
    if (isOwnWordsClaim(fact.value)) {
      const pin = await readOwnWordsPin(fact.value, open);
      if (typeof pin?.conceptId === 'string') pins.push({ conceptId: pin.conceptId, text: pin.text });
    } else if (fact.type === playbookType) {
      const pb = trySync(() => playbook(fact.value, { allowStatus: true }));
      if (!pb || pb.status !== 'verified' || pb.polarity !== 'effective' || pb.counterexamples.length) continue;
      const expiry = playbookValidUntil(pb);
      if (expiry && expiry <= asOf) continue;
      const current = await Promise.all(pb.evidence_refs.map(async ref => matchesRef(await open(ref.id), ref)));
      if (!current.every(Boolean)) continue;
      for (const conceptId of pb.scope.triggerConcepts) {
        playbooks.push({ conceptId, id: row.id, strategyId: pb.strategyId, verified: true });
      }
    } else if (fact.type === learnerPreferenceType) {
      const note = trySync(() => preferenceUnderstanding(fact.value));
      const entryId = note?.scope.context;
      if (note?.sticky && entryId?.startsWith('anthology:')) {
        notes.push({ entryId, text: note.text, recordedAt: String(row.changedTick).padStart(24, '0') });
      }
    }
  }
  return { pins, playbooks, notes };
}

export async function readThresholdAnthology(
  tx: ReadTransaction, readTeaching: FactReader, nowIso: string, attempts: readonly ConceptEvidenceRow[], dismissedIds: readonly string[],
  excluded: ReadonlySet<string>,
) {
  const pastWitnesses: Array<AnthologyInput['pastWitnesses'][number]> = [];
  const presentWitnesses: Array<AnthologyInput['presentWitnesses'][number]> = [];
  const input = { pastWitnesses, presentWitnesses, nowIso, dismissedIds };
  if (!attempts.length) return projectThresholdAnthology(input);
  const open = teachingFacts(readTeaching, excluded);
  const openAttempt = openAttempts(readTeaching, open);
  const inhibited = await inhibitedAttempts(tx, open);
  const failedAttempts = new Set<string>();
  const latestFailureMs = new Map<string, number>();
  const recordFailure = (conceptId: string, submissionId: string, at: string) => {
    failedAttempts.add(`${conceptId}:${submissionId}`);
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return;
    const prev = latestFailureMs.get(conceptId);
    if (prev === undefined || ms > prev) latestFailureMs.set(conceptId, ms);
  };
  for (const row of attempts) {
    if (row.outcome === 'incorrect' || row.outcome === 'partial') recordFailure(row.conceptId, row.submission.id, row.occurredAt);
  }
  const candidates: Array<{
    row: ConceptEvidenceRow; witness: NonNullable<Awaited<ReturnType<typeof readWitness>>>;
  }> = [];
  for (const row of attempts) {
    const witness = await readWitness(row, open, openAttempt, excluded);
    if (!witness) continue;
    if (row.outcome === 'incorrect' || row.outcome === 'partial') {
      recordFailure(row.conceptId, row.submission.id, witness.work.occurredAt);
      pastWitnesses.push({ ...witness.work, conceptTitle: witness.title, stuckExcerpt: witness.excerpt });
    } else if (row.outcome === 'correct' && row.exposure === 'independent' && row.helpLevel === 'independent') {
      candidates.push({ row, witness });
    }
  }
  for (const { row, witness } of candidates) {
    const { work, excerpt, feedbackCorrect, highLoad } = witness;
    const lastFail = latestFailureMs.get(row.conceptId);
    const passMs = Date.parse(work.occurredAt);
    const confirmed = highLoad && feedbackCorrect && lastFail !== undefined && Number.isFinite(passMs) && passMs > lastFail
      && !failedAttempts.has(`${row.conceptId}:${row.submission.id}`)
      && inhibited.has(`${row.conceptId}:${row.submission.id}:${row.submission.rev}`);
    presentWitnesses.push({
      ...work, unprompted: true, independentStepExcerpt: excerpt,
      ...(confirmed ? { breakthrough: 'inhibited_under_load' as const } : {}),
    });
  }
  if (!pastWitnesses.length || !presentWitnesses.length) return projectThresholdAnthology(input);
  return projectThresholdAnthology({ ...input, ...await readExtras(tx, open, nowIso) });
}
