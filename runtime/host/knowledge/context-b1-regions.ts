import {
  factId, iterateObjectCatalog, listEffectRows, listPendingProposals, listWorkByFamily,
  readAvailable, snapshotFactReaders,
  type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { isOwnWordsClaim, ownWordsClaimType } from '@mangekyo/module-activity/views/takeaway-values';
import { optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  postureFactTypes, selfEvaluationFactTypes, standingDirectiveFactType,
} from '@mangekyo/module-activity/views/workspace';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { claimType } from '@mangekyo/module-companion/views/claim';
import type { MemoryRegion, RecallItem } from '@mangekyo/module-companion/views/recall-packet';
import { standingDirective } from '@mangekyo/module-companion/views/standing-directive';
import type { GatewayWitness } from '@mangekyo/module-companion/views/study-context';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { deriveLapseStreaks } from '@mangekyo/module-learner/views/memorize-read';
import { studyMarkType } from '@mangekyo/module-learner/views/study-mark-values';
import { learnerPreferenceType, textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import { vocabCueType } from '@mangekyo/module-learner/views/vocab-cue-values';
import { vocabEncounterType, type VocabEncounter } from '@mangekyo/module-learner/views/vocab-encounter';
import {
  silentActionCandidates, silentCompletionLabels, silentMaintenanceLabel,
} from '@mangekyo/module-plan/views/silent-action-receipts';
import { purpose, stableId, storageRead, toWitness } from '../core/identity.ts';
import { permitsRecallFact } from './companion-recall.ts';
import { readGradedMistakes } from './misconceptions.ts';
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';

type AddRegion = (region: MemoryRegion, item: RecallItem<GatewayWitness>) => void;

type B1ContextAccess = Readonly<{
  tx: ReadTransaction;
  held: ReadonlySet<string>;
  maySend: WorkspaceSourceRecipient;
  add: AddRegion;
  matches?: (text: string) => boolean;
}>;

const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');

function safeExcerpt(value: unknown, max = 140) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

async function resolveVerified(
  tx: ReadTransaction, id: string, maySend: WorkspaceSourceRecipient, held: ReadonlySet<string>,
) {
  if (held.has(id)) return undefined;
  const opened: Parameters<SourceTrack>[] = [];
  const source = await resolveSource(tx, id, {
    recipient: 'workspace', maySend, track: (...w) => opened.push(w),
  });
  if (!source || opened.some(([f]) => held.has(f.ref.id) || !permitsRecallFact(f))) return undefined;
  const root = opened.find(([f]) => f.ref.id === id)?.[0];
  if (!root) return undefined;
  const sent = [witness(root)];
  const basis = opened.filter(([f]) => f.ref.id !== id).map(([f, m]) => toWitness(f, m ?? 'following'));
  return { source, root, sent, basis };
}

export async function collectPostureRegion(ctx: B1ContextAccess) {
  const { tx, held, maySend, add } = ctx;
  let postureCount = 0;
  for await (const row of iterateObjectCatalog(tx, {
    types: postureFactTypes, purpose, order: 'changed_desc', pageSize: 16,
  })) {
    if (postureCount >= 6) break;
    const item = await resolveVerified(tx, row.id, maySend, held);
    if (!item) continue;
    postureCount += 1;
    add('posture', {
      value: {
        kind: 'posture', type: item.root.type, id: item.root.ref.id, rev: item.root.ref.rev,
        title: item.source.title, summary: safeExcerpt(item.source.content, 180), sourceRef: item.source.sourceRef,
      },
      sent: item.sent, basis: item.basis,
    });
  }
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const correctedKeys = new Set<string>();
  let scannedCorrections = 0;
  for await (const row of iterateObjectCatalog(tx, {
    types: [workbookCorrectionType], purpose, order: 'changed_desc', pageSize: 32,
  })) {
    if (correctedKeys.size >= 128 || scannedCorrections >= 256) break;
    scannedCorrections += 1;
    if (held.has(row.id)) continue;
    const corrFact = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
    if (!corrFact || !permitsRecallFact(corrFact)) continue;
    const verified = await resolveVerified(tx, row.id, maySend, held);
    if (!verified) continue;
    const corr = tryOr(() => workbookCorrection(verified.root.value));
    if (corr && !held.has(corr.paperId) && !held.has(corr.attempt.id)) {
      correctedKeys.add(`${corr.attempt.id}:${corr.itemId}`);
    }
  }
  let pendingCount = 0;
  let scannedAttempts = 0;
  for await (const row of iterateObjectCatalog(tx, {
    types: [workbookAttemptType], purpose, order: 'changed_desc', pageSize: 24,
  })) {
    if (pendingCount >= 8 || scannedAttempts >= 32) break;
    scannedAttempts += 1;
    if (held.has(row.id)) continue;
    const fact = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
    if (!fact || !permitsRecallFact(fact)) continue;
    const graded = await readGradedMistakes(tx, fact, maySend, false);
    if (!graded || graded.sources.some(([f]) => held.has(f.ref.id))) continue;
    const pendingItems = graded.wrong
      .filter(f => !correctedKeys.has(`${fact.ref.id}:${f.questionId}`))
      .map(f => ({ itemId: f.questionId, result: f.result }));
    if (!pendingItems.length) continue;
    pendingCount += 1;
    add('posture', {
      value: {
        kind: 'pending_correction', attemptId: fact.ref.id, attemptRev: fact.ref.rev,
        paperId: workbookAttempt(fact.value).paperId, title: safeExcerpt(graded.paper.title, 80),
        pendingCount: pendingItems.length, items: pendingItems.slice(0, 8),
      },
      sent: [witness(fact)],
      basis: graded.sources.filter(([f]) => f.ref.id !== fact.ref.id).map(([f, m]) => toWitness(f, m ?? 'following')),
    });
  }
  const encounters: VocabEncounter[] = [];
  const encounterWitnesses: GatewayWitness[] = [];
  for await (const row of iterateObjectCatalog(tx, {
    types: [vocabEncounterType], purpose, order: 'changed_desc', pageSize: 32,
  })) {
    if (encounters.length >= 48) break;
    const item = await resolveVerified(tx, row.id, maySend, held);
    if (!item) continue;
    const data = optionalRecord(item.root.value);
    if (
      !data || typeof data.key !== 'string' ||
      typeof data.createdAt !== 'string' || !optionalRecord(data.signal)
    ) continue;
    encounters.push(item.root.value as VocabEncounter);
    encounterWitnesses.push(...item.sent, ...item.basis);
  }
  const streaks = deriveLapseStreaks(encounters);
  if (streaks.size) {
    const stuck = [...streaks.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([key, lapseStreak]) => ({ key, lapseStreak }));
    add('posture', {
      value: { kind: 'memorize_summary', totalEncounters: encounters.length, stuckCount: streaks.size, stuck },
      sent: encounterWitnesses.slice(0, 8),
      basis: encounterWitnesses.slice(8, 24),
    });
  }
}

export async function collectDirectivesRegion(ctx: B1ContextAccess) {
  const { tx, held, maySend, add } = ctx;
  let count = 0;
  for await (const row of iterateObjectCatalog(tx, {
    types: [standingDirectiveFactType], purpose, order: 'changed_desc', pageSize: 16,
  })) {
    if (count >= 12) break;
    const item = await resolveVerified(tx, row.id, maySend, held);
    if (!item) continue;
    const parsed = tryOr(() => standingDirective(item.root.value));
    if (!parsed) continue;
    count += 1;
    add('directives', {
      value: {
        kind: 'standing_directive', id: item.root.ref.id, rev: item.root.ref.rev,
        status: parsed.status, match: parsed.match, text: safeExcerpt(parsed.text, 200),
        ...(parsed.lastFiredAt ? { lastFiredAt: parsed.lastFiredAt } : {}),
        fireCount: parsed.fireCount, sourceRef: item.source.sourceRef,
      },
      sent: item.sent, basis: item.basis,
    });
  }
}

const MAX_PROPOSAL_SCAN_DEPTH = 12;
const MAX_PROPOSAL_SCAN_NODES = 512;

export function collectProposalFactIds(raw: unknown): {
  readonly ids: readonly string[];
  readonly truncated: boolean;
} {
  const ids = new Set<string>();
  const visited = new WeakSet<object>();
  let nodes = 0;
  let truncated = false;
  const walk = (value: unknown, depth: number) => {
    if (truncated || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (isSourceFactId(value)) ids.add(value);
      return;
    }
    if (typeof value !== 'object' || visited.has(value)) return;
    nodes += 1;
    if (nodes > MAX_PROPOSAL_SCAN_NODES || depth > MAX_PROPOSAL_SCAN_DEPTH) {
      truncated = true;
      return;
    }
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
        if (truncated) return;
      }
      return;
    }
    for (const [key, val] of Object.entries(value)) {
      if (isSourceFactId(key)) ids.add(key);
      walk(val, depth + 1);
      if (truncated) return;
    }
  };
  walk(raw, 0);
  return { ids: [...ids], truncated };
}

export async function collectProgressRegion(ctx: B1ContextAccess) {
  const { tx, held, maySend, add } = ctx;
  const paused = (await readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)), Date.now())).active;
  if (paused) return;
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const { rows: pending } = await listPendingProposals(tx, 24);
  let proposalCount = 0;
  for (const row of pending) {
    if (proposalCount >= 8) break;
    if (row.purpose !== purpose) continue;
    const scanned = collectProposalFactIds(row.input);
    if (scanned.truncated) continue;
    const targets = scanned.ids;
    if (targets.some(id => held.has(id))) continue;
    const witnesses: GatewayWitness[] = [];
    let allAuthorized = true;
    for (const id of targets) {
      const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
      if (!fact || !permitsRecallFact(fact)) {
        allAuthorized = false;
        break;
      }
      witnesses.push(witness(fact));
    }
    if (!allAuthorized || !witnesses.length) continue;
    proposalCount += 1;
    add('progress', {
      value: {
        kind: 'pending_proposal', proposalId: row.id, commandType: row.type, status: 'pending',
        targetIds: targets.slice(0, 4),
      },
      sent: witnesses.slice(0, 2), basis: witnesses.slice(2),
    });
  }
  const { rows: works } = await listWorkByFamily(tx, {
    families: ['research', 'maintenance', 'prep', 'synthesis'], states: ['ready', 'running', 'waiting'], limit: 8,
  });
  for (const work of works) {
    if (isSourceFactId(work.slot_key)) {
      if (held.has(work.slot_key)) continue;
      const fact = await readAvailable(() => read.fact(factId(work.slot_key), { mode: 'following' }));
      if (!fact || !permitsRecallFact(fact)) continue;
      add('progress', {
        value: { kind: 'background_work', workId: work.id, state: work.state, targetId: work.slot_key },
        sent: [witness(fact)],
      });
    }
  }
  const receiptLabels = [silentMaintenanceLabel, ...Object.values(silentCompletionLabels)];
  const effects = await listEffectRows(tx, { labels: receiptLabels, state: 'done', order: 'ended_desc', limit: 12 });
  let receiptCount = 0;
  for (const candidate of effects.flatMap(silentActionCandidates)) {
    if (receiptCount >= 6 || candidate.purpose !== purpose || !candidate.basis.length) continue;
    if (candidate.basis.some(b => held.has(b.id))) continue;
    const witnesses: GatewayWitness[] = [];
    let ok = true;
    for (const basis of candidate.basis) {
      const opened = await readAvailable(() => read.reopen({ ...basis, mode: 'pinned' }));
      if (!opened || !permitsRecallFact(opened)) {
        ok = false;
        break;
      }
      witnesses.push(toWitness(opened, 'pinned'));
    }
    if (!ok) continue;
    receiptCount += 1;
    add('progress', {
      value: {
        kind: 'background_receipt', actionKind: candidate.kind, at: new Date(candidate.at).toISOString(),
        basisIds: candidate.basis.map(b => b.id).slice(0, 4),
      },
      sent: witnesses.slice(0, 2), basis: witnesses.slice(2),
    });
  }
}

export async function collectHistoryDomainRecords(
  ctx: B1ContextAccess, includeChronicle: boolean, includeReflections: boolean,
) {
  const { tx, held, maySend, add, matches } = ctx;
  if (includeChronicle) {
    let classCount = 0;
    for await (const row of iterateObjectCatalog(tx, {
      types: [classroomType], purpose, order: 'changed_desc', pageSize: 16,
    })) {
      if (classCount >= 8) break;
      const item = await resolveVerified(tx, row.id, maySend, held);
      if (!item) continue;
      const room = tryOr(() => classroomFact(item.root.value));
      if (!room) continue;
      if (matches && !matches(room.topic) && !matches(String(item.source.content ?? ''))) continue;
      classCount += 1;
      add('chronicle', {
        value: {
          kind: 'classroom', id: item.root.ref.id, rev: item.root.ref.rev,
          topic: safeExcerpt(room.topic, 100), status: room.status,
          handoutRev: room.handout?.rev ?? null,
          ...(room.finishedAt ? { finishedAt: room.finishedAt } : {}),
          sourceRef: item.source.sourceRef,
        },
        sent: item.sent, basis: item.basis,
      });
    }
    let corrCount = 0;
    for await (const row of iterateObjectCatalog(tx, {
      types: [workbookCorrectionType], purpose, order: 'changed_desc', pageSize: 16,
    })) {
      if (corrCount >= 8) break;
      const item = await resolveVerified(tx, row.id, maySend, held);
      if (!item) continue;
      const corr = tryOr(() => workbookCorrection(item.root.value));
      if (!corr) continue;
      const text = safeExcerpt(item.source.content, 160);
      if (matches && !matches(text) && !matches(corr.itemId)) continue;
      corrCount += 1;
      add('chronicle', {
        value: {
          kind: 'correction', id: item.root.ref.id, rev: item.root.ref.rev,
          paperId: corr.paperId, attemptId: corr.attempt.id, itemId: corr.itemId,
          verdict: corr.verdict ?? 'pending', correctedAt: corr.correctedAt,
          summary: text, sourceRef: item.source.sourceRef,
        },
        sent: item.sent, basis: item.basis,
      });
    }
  }
  if (!includeReflections) return;
  const reflectionTypes = [
    cognitiveRebuttalType, ...selfEvaluationFactTypes, learnerPreferenceType,
    ownWordsClaimType, claimType, studyMarkType, vocabCueType, vocabEncounterType,
  ];
  let count = 0;
  let scanned = 0;
  for await (const row of iterateObjectCatalog(tx, {
    types: reflectionTypes, purpose, order: 'changed_desc', pageSize: 32,
  })) {
    if (count >= 16 || scanned >= 96) break;
    scanned += 1;
    if (row.type === learnerPreferenceType) {
      const scope = optionalRecord(optionalRecord(row.data)?.scope);
      if (scope?.activity !== textbookDogEarActivity) continue;
    }
    if (row.type === claimType && !isOwnWordsClaim(row.data)) continue;
    const item = await resolveVerified(tx, row.id, maySend, held);
    if (!item) continue;
    const summaryText = safeExcerpt(item.source.content, 160);
    if (matches && !matches(item.source.title) && !matches(summaryText)) continue;
    count += 1;
    add('reflections', {
      value: {
        kind: item.source.kind ?? item.root.type, id: item.root.ref.id, rev: item.root.ref.rev,
        title: safeExcerpt(item.source.title, 80), summary: summaryText, sourceRef: item.source.sourceRef,
      },
      sent: item.sent, basis: item.basis,
    });
  }
}
