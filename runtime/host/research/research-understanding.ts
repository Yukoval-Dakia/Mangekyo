import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import {
  commandId, createAuthorizedFactReader, factId, isFactUnavailable, listLiveFactRows, listWorkRows, parseManifest,
  readCommandsLog, readFactRevHistory, readFactsWithRevs, revalidateManifest, stableId, type Db, type FactSnapshot,
  type Json, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { runEffect } from '../../../kernel/src/work/effects.ts';
import { cancelWork, failWork, finishWork, readReadyWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import { readActiveTodos } from '../../../kernel/src/work/todo-reads.ts';
import { completeTodo, endDispatchedTodo, readTodo, type TodoSpec } from '../../../kernel/src/work/todos.ts';
import type { ForegroundDigest } from '@mangekyo/module-activity/views/foreground-digest';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  activityEvidenceTypes, admittedActivityFragments, bindLinkedCitationRead, citeQuestion, hasLinkedAttempt,
  questionOrigin, turnEvidenceType,
} from '@mangekyo/module-companion/views/activity-evidence';
import { ClaimInputError, claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import {
  conversationExtractionInstructions, extractedUnderstanding, extractionGoal, extractionInstructions, extractionKey,
  extractorProfile, extractUnderstandings, opensCitation, publishUnderstandingCommand, reviewUnderstanding,
  type ActivityCitation,
} from '@mangekyo/module-companion/views/understanding';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { openWorkbookQuestionSources } from '../knowledge/source-read.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { workspaceGrantChecker } from '../core/harness.ts';
import {
  claimUndoToken, confirmedTeachingMethod, learningToolsMethod, methodName, modelRecipientKey,
  purpose as teachingPurpose, slotType as teachingSlotType, studioHost, studioLearner,
} from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { undoTextbookCommand } from '../knowledge/textbook.ts';
import { listCompletedCompanionTurns, listResearchForeground, readResearchWatermark } from './research-reads.ts';
import { purposeAllows } from './research-shared.ts';
import { currentResearchSettings, researchReader, whenAvailable } from './research-sources.ts';

export const companionTeachingMethods = [methodName, confirmedTeachingMethod, learningToolsMethod];
const FOREGROUND_LIMIT = 4;

export async function newResearchWatermark(tx: ReadTransaction) {
  const {
    rows: [row],
  } = await readResearchWatermark(tx, teachingSlotType, companionTeachingMethods, researchPurpose);
  return row && BigInt(row.observed) > BigInt(row.reviewed) ? row : null;
}

export async function readResearchForeground(tx: ReadTransaction, reviewed: Tick) {
  const { rows } = await listResearchForeground<ForegroundDigest>(
    tx,
    teachingSlotType,
    methodName,
    researchPurpose,
    reviewed,
    FOREGROUND_LIMIT + 1,
  );
  const read = researchReader(tx);
  const events = [];
  for (const row of rows.slice(0, FOREGROUND_LIMIT)) {
    const { digest } = row;
    if (
      digest?.id !== row.turn_id ||
      digest.kind !== 'companion_completed' ||
      typeof digest.summary !== 'string' ||
      !digest.summary.trim() ||
      digest.summary.length > 160 ||
      !Array.isArray(digest.sourceRefs)
    )
      continue;
    let manifest;
    try {
      manifest = parseManifest(row.manifest);
    } catch {
      continue;
    }
    const inputs = manifest.inputs.filter(input => input.kind === 'fact');
    const turn = inputs.find(input => input.id === row.turn_id && input.mode === 'following');
    if (
      manifest.purpose !== teachingPurpose ||
      inputs.length !== manifest.inputs.length ||
      !turn ||
      !digest.sourceRefs.some(ref => isDeepStrictEqual(ref, turn)) ||
      !digest.sourceRefs.every(ref => inputs.some(input => isDeepStrictEqual(ref, input))) ||
      (await revalidateManifest(tx, manifest)).kind !== 'valid'
    )
      continue;
    const authorized = await whenAvailable(async () => {
      for (const input of inputs) {
        const current = await read.fact(input.id, { mode: 'following' });
        if (current.accessEpoch !== input.accessEpoch || !current.purpose.includes(researchPurpose)) return false;
        const fact =
          input.mode === 'pinned' && current.ref.rev !== input.rev
            ? await read.fact(input.id, { mode: 'pinned', rev: input.rev as Revision })
            : current;
        if (fact.ref.rev !== input.rev || !fact.purpose.includes(researchPurpose)) return false;
        if (fact.type === 'activity.studyTurn') {
          const submission = studyTurn(fact.value);
          if (submission.allowBackgroundUnderstanding || (input === turn && submission.workspaceRevision)) return false;
        }
      }
      return true;
    });
    if (authorized) {
      events.push({
        event_id: row.id,
        kind: digest.kind,
        fact_ref: turn.id,
        fact_rev: turn.rev,
        payload: {
          digest: digest.summary,
          source_refs: digest.sourceRefs.slice(0, FOREGROUND_LIMIT),
          source_count: digest.sourceRefs.length,
        },
      });
    }
  }
  const coverage =
    rows.length === 0 ? 'empty' : events.length === 0 ? 'unavailable' : events.length < rows.length ? 'partial' : 'available';
  return { events: events.reverse(), coverage } as const;
}

const WINDOW_MS = 86_400_000;
type WorkspaceWitness = { id: string; rev: number; epoch: string; type: string; mode: 'pinned' | 'following' };
const claimWitness = (fact: FactSnapshot) => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export type UnderstandingTransport = {
  route: string;
  cost: 0;
  maySend?: WorkspaceSourceRecipient;
  sample(request: { instructions: string; input: string; providerEffectId: string }): Promise<string>;
};

const mayResearch: WorkspaceSourceRecipient = fact =>
  fact.type === turnEvidenceType ? turnAllowsBackgroundUnderstanding(fact) : purposeAllows(fact.purpose, researchPurpose);

export const backgroundExtractionRecipient: WorkspaceSourceRecipient = fact =>
  fact.purpose.includes(researchPurpose) &&
  (fact.type === workbookAttemptType || (fact.type === turnEvidenceType && turnAllowsBackgroundUnderstanding(fact)));

async function openUnderstandingActivity(
  tx: ReadTransaction,
  id: string,
  activePurpose = researchPurpose,
  recipient?: WorkspaceSourceRecipient,
  item?: string,
) {
  const maySend = recipient ?? mayResearch;
  const allows: WorkspaceSourceRecipient = Object.assign((fact: FactSnapshot) => mayResearch(fact) && maySend(fact), {
    ...(maySend.recipientId ? { recipientId: maySend.recipientId } : {}),
  });
  const fact = await whenAvailable(() => createAuthorizedFactReader(tx, activePurpose, allows).fact(factId(id), { mode: 'following' }));
  if (!fact) return null;
  const [factRow] = await readFactsWithRevs(tx, { ids: [id], includeRetracted: true, includeTombstoned: true, limit: 1 });
  if (!factRow) return null;
  const revs = await readFactRevHistory(tx, {
    factIds: [id],
    ...(factRow.type === textbookPageType ? {} : { rev: factRow.currentRev }),
  });
  const revByNum = new Map(revs.map(r => [r.rev, r]));
  let cur = revByNum.get(factRow.currentRev);
  if (!cur) return null;
  const cmdIds = [...new Set(revs.map(r => r.commandId))];
  const cmdById = new Map((cmdIds.length ? await readCommandsLog(tx, { ids: cmdIds }) : []).map(c => [c.id, c]));
  if (factRow.type === textbookPageType) {
    while (true) {
      const cmd = cmdById.get(cur.commandId);
      const cmdIn = cmd && (typeof cmd.input === 'string' ? JSON.parse(cmd.input) : cmd.input);
      const prevRev =
        cmd?.type === undoTextbookCommand
          ? Number((cmdIn as { input?: { priorRev?: unknown } } | null)?.input?.priorRev)
          : cur.rev - 1;
      if (!Number.isInteger(prevRev) || prevRev >= cur.rev) break;
      const prev = revByNum.get(prevRev);
      if (!prev || prev.kind !== 'value' || !isDeepStrictEqual(prev.data, cur.data)) break;
      cur = prev;
    }
  }
  const origin = cmdById.get(cur.commandId);
  const provenance = { author: origin?.type === undoTextbookCommand ? null : cur.author, born: factRow.createdTick };
  if (provenance.author !== 'learner') return null;
  const ref = claimWitness(fact);
  const basis: WorkspaceWitness[] = [{ id: ref.id, rev: ref.rev, epoch: ref.accessEpoch, type: fact.type, mode: 'following' }];
  const track = (source: FactSnapshot, mode: 'following' | 'pinned' = 'following') => {
    if (source.ref.id !== ref.id || source.ref.rev !== ref.rev) {
      basis.push({ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type, mode });
    }
  };
  if (
    fact.type === textbookPageType &&
    !(await resolveSource(tx, id, { recipient: 'workspace', purpose: activePurpose, maySend: allows, track }, 'following'))
  ) {
    return null;
  }
  const explicit: WorkspaceSourceRecipient = Object.assign((dep: FactSnapshot) => dep.purpose.includes(researchPurpose) && maySend(dep), {
    ...(maySend.recipientId ? { recipientId: maySend.recipientId } : {}),
  });
  const opened =
    item && recipient && fact.purpose.includes(researchPurpose) && fact.purpose.includes(activePurpose) && hasLinkedAttempt(fact)
      ? await openWorkbookQuestionSources(tx, fact, { purpose: researchPurpose, maySend: explicit, track }, item)
      : undefined;
  if (item && !opened) return null;
  const dependencies = basis.slice(1);
  if (opened && activePurpose !== researchPurpose) {
    basis.splice(1);
    if (!(await openWorkbookQuestionSources(tx, fact, { purpose: activePurpose, maySend, track }, item!))) return null;
  }
  if (dependencies.length) {
    const ids = new Set(dependencies.map(w => w.id));
    const types = [...new Set(dependencies.map(w => w.type))];
    const live = await listLiveFactRows(tx, { types, purpose: researchPurpose });
    const allowed = live.filter(
      row => ids.has(row.id) && (!opened || (row.purpose.includes(researchPurpose) && row.purpose.includes(activePurpose))),
    );
    if (allowed.length !== ids.size) return null;
  }
  const basisDigest = dependencies.length ? sha256(JSON.stringify(dependencies)) : undefined;
  const activity = admittedActivityFragments(fact, item);
  if (!activity) return null;
  if (
    (fact.type === workbookAttemptType || fact.type === posttestSubmissionType) &&
    !(await readActivitySubmissionBirth(tx, fact.ref, fact.type))
  )
    return null;
  const fragments = activity.quoteOnly
    ? activity.fragments.map(f => ({ ...f, text: textSlice(f.text, 0, 1200).content }))
    : activity.fragments;
  return { ...activity, fact, ref, basis, basisDigest, fragments, paper: opened?.paper, ...provenance };
}

export async function openUnderstandingCitations(
  tx: ReadTransaction,
  refs: readonly ActivityCitation[],
  activePurpose?: string,
  maySend?: WorkspaceSourceRecipient,
) {
  const recipient = maySend ?? (activePurpose === 'storage' ? () => true : undefined);
  const sources = await Promise.all(
    refs.map(ref => openUnderstandingActivity(tx, ref.id, activePurpose, recipient, ref.question_evidence ? ref.anchor : undefined)),
  );
  return sources.flatMap((source, i) => {
    const ref = refs[i]!;
    if (
      source &&
      JSON.stringify(citeQuestion(source, ref.anchor, ref.question_evidence?.recipient ?? '')) !== JSON.stringify(ref.question_evidence)
    ) {
      return [];
    }
    return source && source.basisDigest === ref.basis_digest && opensCitation(source, ref) ? [source] : [];
  });
}

export async function discoverUnderstandingTodos(
  tx: ReadTransaction,
  reviewed: Tick,
  settingsRevision: number,
  now: number,
  recipient?: WorkspaceSourceRecipient,
  budgetCap = 0,
) {
  const [factRows, doneList] = await Promise.all([
    readFactsWithRevs(tx, { types: activityEvidenceTypes, includeTombstoned: true }),
    listCompletedCompanionTurns(tx, teachingSlotType, companionTeachingMethods),
  ]);
  const doneById = new Map(doneList.map(d => [d.id, d.effectiveTick]));
  const eligibleFacts = factRows.filter(f =>
    (f.purpose.includes(researchPurpose) || f.purpose.includes('all')) &&
    (f.type !== turnEvidenceType || (
      doneById.has(f.id) &&
      (f.data as { allowBackgroundUnderstanding?: unknown } | null)?.allowBackgroundUnderstanding === true &&
      f.purpose.includes(researchPurpose)
    )),
  );
  const qsOf = (data: unknown) => {
    const qs = (data as { paper?: { questions?: unknown } } | null)?.paper?.questions;
    return Array.isArray(qs) ? qs.filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object')) : [];
  };
  const depIds = new Set<string>();
  for (const f of eligibleFacts) {
    if (f.type !== workbookAttemptType) continue;
    const pid = (f.data as { paperId?: unknown } | null)?.paperId;
    if (typeof pid === 'string') depIds.add(pid);
    for (const q of qsOf(f.data)) {
      const qid = (q.sourceQuestionRef as { id?: unknown } | undefined)?.id;
      if (typeof qid === 'string') depIds.add(qid);
    }
  }
  const changedDeps = depIds.size
    ? new Set<string>((await readFactsWithRevs(tx, {
        ids: [...depIds], afterChangedTick: reviewed, includeRetracted: true, includeTombstoned: true,
      })).map(d => d.id))
    : new Set<string>();
  const reviewedTick = BigInt(reviewed);
  const candidates: { id: string; anchor: string | null; sortTick: bigint; dedupKey: string }[] = [];
  for (const f of eligibleFacts) {
    const doneTick = f.type === turnEvidenceType ? doneById.get(f.id) : undefined;
    const changed = BigInt(f.changedTick);
    const sortTick = doneTick !== undefined && BigInt(doneTick) > changed ? BigInt(doneTick) : changed;
    const qs = f.type === workbookAttemptType ? qsOf(f.data) : [];
    const pid = (f.data as { paperId?: unknown } | null)?.paperId;
    const hasChangedDep = (typeof pid === 'string' && changedDeps.has(pid))
      || qs.some(q => typeof (q.sourceQuestionRef as { id?: unknown } | undefined)?.id === 'string'
        && changedDeps.has((q.sourceQuestionRef as { id: string }).id));
    const anchors: (string | null)[] = [
      null, ...qs.filter(q => Object.hasOwn(q, 'sourceQuestionRef')).map(q => (q.id == null ? null : String(q.id))),
    ];
    for (const anchor of anchors) {
      if (sortTick <= reviewedTick && !(anchor !== null && hasChangedDep)) continue;
      const revPart = f.type === turnEvidenceType ? 1 : f.currentRev;
      const dedupKey = `understanding:${f.id}:${revPart}${anchor !== null ? `:question:${anchor}` : ''}`;
      candidates.push({ id: f.id, anchor, sortTick, dedupKey });
    }
  }
  const existingDedup = candidates.length
    ? new Set((await listWorkRows(tx, { family: 'todo', dedupKeys: [...new Set(candidates.map(c => c.dedupKey))] })).map(w => w.dedupKey))
    : new Set<string | null>();
  const cmpAnchor = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
  const rows = candidates
    .filter(c => !existingDedup.has(c.dedupKey))
    .sort((a, b) =>
      a.sortTick !== b.sortTick ? (a.sortTick < b.sortTick ? -1 : 1)
        : a.id !== b.id ? (a.id < b.id ? -1 : 1) : cmpAnchor(a.anchor, b.anchor),
    );
  const todos: TodoSpec[] = [];
  for (const row of rows) {
    const source = await openUnderstandingActivity(tx, row.id, researchPurpose, recipient, row.anchor ?? undefined);
    if (!source) continue;
    todos.push({
      dedupKey: extractionKey(source.ref.id, source.quoteOnly ? 1 : source.ref.rev, row.anchor ?? undefined),
      trigger: { kind: 'immediate' },
      workerProfile: extractorProfile,
      goal: extractionGoal,
      refs: [],
      sourceFactRev: {
        id: source.ref.id,
        revision: source.ref.rev,
        accessEpoch: source.ref.accessEpoch,
        ...(row.anchor ? { anchor: row.anchor } : {}),
      },
      autonomyTier: 2,
      budgetCap,
      settingsRevision,
      expiresAtMs: now + WINDOW_MS,
    });
    if (todos.length === 12) break;
  }
  return todos;
}

export async function eligibleExtraction(
  tx: ReadTransaction,
  spec: TodoSpec,
  recipient?: WorkspaceSourceRecipient,
  budgetCap = 0,
  callerPurpose = researchPurpose,
) {
  const { id, revision, accessEpoch, anchor: item } = spec.sourceFactRev;
  if (
    spec.workerProfile !== extractorProfile ||
    spec.goal !== extractionGoal ||
    spec.budgetCap !== budgetCap ||
    spec.autonomyTier !== 2 ||
    spec.expiresAtMs <= Date.now()
  )
    return null;
  const source = await openUnderstandingActivity(tx, id, callerPurpose, recipient, item);
  if (
    !source ||
    source.ref.rev !== revision ||
    source.ref.accessEpoch !== accessEpoch ||
    spec.dedupKey !== extractionKey(id, source.quoteOnly ? 1 : revision, item)
  )
    return null;
  if (
    source.kind === 'conversation' &&
    (!source.quoteOnly || !(await listCompletedCompanionTurns(tx, teachingSlotType, companionTeachingMethods, id)).length)
  )
    return null;
  return source;
}

export async function readRadarTodo(tx: ReadTransaction, maySend: WorkspaceSourceRecipient, id?: string) {
  const recipient = maySend.recipientId;
  if (!recipient) return;
  const settings = await currentResearchSettings(tx);
  if (!settings?.enabled) return;
  const grantCurrent = workspaceGrantChecker();
  const teachingRecipient: WorkspaceSourceRecipient = fact => {
    if (fact.type !== turnEvidenceType || !fact.purpose.includes(teachingPurpose) || !maySend(fact)) return false;
    const turn = studyTurn(fact.value);
    return Boolean(
      turn.accountRevision &&
        turn.providerId &&
        turn.protocol &&
        turn.workspaceRevision &&
        modelRecipientKey(turn.providerId, turn.baseUrl, turn.protocol, turn.model, turn.workspaceRevision) === recipient,
    );
  };
  for await (const { spec, ...work } of readActiveTodos(tx, extractorProfile, id)) {
    const source = spec.sourceFactRev;
    if (
      spec.settingsRevision !== settings.revision ||
      spec.trigger.kind !== 'immediate' ||
      spec.refs.length ||
      source.anchor ||
      spec.parentTodoId
    ) {
      continue;
    }
    const eligible = await eligibleExtraction(tx, spec, teachingRecipient, 0, teachingPurpose);
    if (eligible?.kind !== 'conversation' || !(await grantCurrent(studyTurn(eligible.fact.value)))) continue;
    return {
      fact: eligible.fact,
      basis: { ...work, source, settingsRev: settings.revision, settingsEpoch: settings.accessEpoch, recipient, id: source.id },
      view: { state: 'available', item: { kind: extractorProfile, state: work.state } },
    };
  }
  return undefined;
}

async function existingUnderstandings(tx: ReadTransaction, sourceId: string, recipient?: WorkspaceSourceRecipient) {
  const [candidates, stickyRows] = await Promise.all([
    listLiveFactRows(tx, { types: [memoryAssertionType], purpose: researchPurpose, order: 'changed_desc' }),
    listLiveFactRows(tx, { types: [memoryAssertionType], stickyOnly: true }),
  ]);
  const stickyIds = new Set(stickyRows.map(r => r.id));
  const rows = candidates
    .filter(row => {
      if (stickyIds.has(row.id)) return false;
      const d = row.data as { version?: unknown; sticky?: unknown; scope?: { kind?: unknown; object?: unknown } } | null;
      return d?.version === 2 && d?.sticky === false && (d.scope?.kind === 'general' || d.scope?.object === sourceId);
    })
    .slice(0, 6);
  const entries = [];
  for (const row of rows) {
    const fact = await whenAvailable(() =>
      createAuthorizedFactReader(tx, researchPurpose, recipient ?? mayResearch).fact(row.id, { mode: 'following' }),
    );
    if (!fact) continue;
    const data = extractedUnderstanding(fact.value);
    if (data.ttl && data.ttl <= new Date().toISOString()) continue;
    const sources = await openUnderstandingCitations(tx, data.evidence_refs, researchPurpose, recipient);
    if (sources.length !== data.evidence_refs.length) continue;
    const review = reviewUnderstanding(fact.ref.id, data, sources);
    entries.push({ ref: claimWitness(fact), data, directions: review.kind === 'value' ? review.value.findings : null });
  }
  return entries;
}

async function learnerGovernedSince(tx: ReadTransaction, tick: string, sourceId: string) {
  const rows = await readFactsWithRevs(tx, {
    types: [claimType, memoryAssertionType, 'learner.preference'],
    includeRetracted: true,
    includeTombstoned: true,
  });
  const since = BigInt(tick);
  return rows.some(row => {
    if (row.author === 'learner' && BigInt(row.changedTick) > since) return true;
    if (row.type !== claimType) return false;
    const refs = (row.data as { evidence_refs?: unknown } | null)?.evidence_refs;
    return Array.isArray(refs) && (refs[0] as { id?: unknown } | undefined)?.id === sourceId;
  });
}

export function openUnderstandingExtraction(db: Db, companion: LoadedModule, transport: UnderstandingTransport | undefined) {
  if (!transport) return undefined;
  if (!transport.route.trim() || transport.cost !== 0 || typeof transport.sample !== 'function') {
    throw new Error('个性化抽取只接受已授权的零成本模型传输。');
  }
  const host = studioHost(db);
  const scope = { learner: studioLearner };
  const { maySend, route } = transport;
  const cancelTodoWork = (ref: WorkRef, todoId: string) => cancelWork(db, ref, tx => endDispatchedTodo(tx, todoId, 'cancelled'));
  const failTodoWork = (ref: WorkRef, todoId: string) => failWork(db, ref, tx => endDispatchedTodo(tx, todoId, 'failed'));

  return async function execute(ref: WorkRef, todoId: string, settingsCurrent: (tx: ReadTransaction, rev: number) => Promise<boolean>) {
    const prepare = async (tx: ReadTransaction) => {
      const todo = await readTodo(tx, todoId);
      if (todo?.state !== 'dispatched' || !(await readReadyWork(tx, ref)) || !(await settingsCurrent(tx, todo.spec.settingsRevision))) {
        return null;
      }
      const source = await eligibleExtraction(tx, todo.spec, maySend, 0, researchPurpose);
      if (!source || (await learnerGovernedSince(tx, source.born, source.ref.id))) return null;
      const prior = source.quoteOnly ? [] : await existingUnderstandings(tx, source.ref.id, maySend);
      const target = prior.map(e => ({
        id: e.ref.id,
        kind: e.data.kind,
        text: e.data.text,
        scope: e.data.scope,
        ttl: e.data.ttl,
        directions: e.directions,
      }));
      const input = JSON.stringify({
        source: { ref: source.ref, kind: source.kind, fragments: source.fragments },
        considered_at: new Date(todo.spec.expiresAtMs - WINDOW_MS).toISOString(),
        ...(!source.quoteOnly ? { existing: target } : {}),
      });
      return { todo, source, prior, input };
    };
    const prepared = await host.snapshot(prepare);
    if (!prepared) {
      const current = await host.snapshot(tx => readTodo(tx, todoId));
      if (current?.state === 'completed') await finishWork(db, ref);
      else await cancelTodoWork(ref, todoId);
      return;
    }
    const matches = async (tx: ReadTransaction) => {
      const cur = await prepare(tx);
      if (
        cur?.input !== prepared.input ||
        cur.source.basisDigest !== prepared.source.basisDigest ||
        JSON.stringify(cur.prior) !== JSON.stringify(prepared.prior)
      ) {
        throw new ClaimInputError('抽取活动或既有理解已变更。');
      }
    };
    try {
      const { todo, source, prior, input } = prepared;
      const readOutput = (raw: string) => extractUnderstandings(raw, source, todo.spec.expiresAtMs - WINDOW_MS, prior);
      const instructions = source.quoteOnly ? conversationExtractionInstructions : extractionInstructions;
      const effect = await withActivityProgressPulse(() =>
        runEffect(
          db,
          {
            ...scope,
            ownerKind: 'derivation',
            ownerId: todoId,
            stepKey: 'extraction-v1',
            label: 'model:' + route,
            input: { instructions, input, ...(source.basisDigest ? { basis: source.basisDigest } : {}) },
          },
          (effId, checkDispatch) =>
            host.startLockedEffect(
              async tx => {
                await checkDispatch(tx);
                await matches(tx);
                const response = transport.sample({ instructions, input, providerEffectId: effId });
                void response.catch(() => {});
                return response;
              },
              async response => readOutput(await response),
            ),
          matches,
        ),
      );
      if (effect.kind !== 'done') {
        await failTodoWork(ref, todoId);
        return;
      }
      const parsed = readOutput(
        JSON.stringify({
          entries: (effect.result as ReturnType<typeof extractUnderstandings>).map(({ target, data }) => ({ target, ...data })),
        }),
      );
      if (!parsed.length) {
        await cancelTodoWork(ref, todoId);
        return;
      }
      const command = commandId(stableId('publish-understanding-v1', todoId));
      const entries = parsed.map(({ target, data }, idx) => {
        const previous = target && prior.find(e => e.ref.id === target);
        const id = factId(
          target ??
            stableId(
              'extracted-understanding-v1',
              source.ref.id,
              String(source.ref.rev),
              ...(todo.spec.sourceFactRev.anchor ? [todo.spec.sourceFactRev.anchor] : []),
              String(idx),
            ),
        );
        return {
          id,
          prior: previous ? previous.ref : null,
          data: {
            ...data,
            version: 2 as const,
            sticky: false,
            evidence_refs: [
              ...(previous ? previous.data.evidence_refs : []),
              ...data.evidence_refs.map(r =>
                source.basisDigest ? { ...r, basis_digest: source.basisDigest, ...questionOrigin(source, r.anchor, route) } : r,
              ),
            ],
            undo_token: previous ? previous.data.undo_token : factId(claimUndoToken(command, id)),
          },
        };
      });
      await host.boundHandler(
        [companion],
        createStudioCommandHooks({
          afterFactsChanged: async (tx, tick) => {
            const current = await readTodo(tx, todoId);
            const citations = entries.flatMap(e => e.data.evidence_refs);
            if (
              current?.revision !== todo.revision ||
              !(await readReadyWork(tx, ref)) ||
              !(await settingsCurrent(tx, todo.spec.settingsRevision)) ||
              !(await eligibleExtraction(tx, todo.spec, maySend, 0, researchPurpose)) ||
              (await openUnderstandingCitations(tx, citations, researchPurpose, maySend)).length !== citations.length ||
              (await learnerGovernedSince(tx, source.born, source.ref.id)) ||
              !(await completeTodo(tx, tick, ref, current, entries[0]!.id))
            ) {
              throw new ClaimInputError('抽取工作已失效。');
            }
          },
        }),
        undefined,
        {
          bindCommandRead: (tx, _, base) =>
            bindLinkedCitationRead(base, async citation => {
              if (citation.question_evidence && citation.question_evidence.recipient !== route) return undefined;
              if (!(await openUnderstandingCitations(tx, [citation], researchPurpose, maySend)).length) return undefined;
              return { teaching: !!(await openUnderstandingCitations(tx, [citation], 'teaching', maySend)).length };
            }),
        },
      )({
        ...scope,
        id: command,
        type: publishUnderstandingCommand,
        actor: 'companion',
        purpose: researchPurpose,
        input: { entries: entries as unknown as Json },
      });
      await finishWork(db, ref);
    } catch (error) {
      if (
        !(
          error instanceof ClaimInputError ||
          isFactUnavailable(error) ||
          (error instanceof Error && error.message === 'Effect identity already used with different input')
        )
      ) {
        throw error;
      }
      await cancelTodoWork(ref, todoId);
    }
  };
}
