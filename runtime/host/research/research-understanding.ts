import { schedule_agent_job, quietReason } from './schedule-agent-job.ts';
import { isDeepStrictEqual } from 'node:util';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import {
  commandId, createAuthorizedFactReader, factId, isFactUnavailable, listLiveFactRows, listWorkRows, parseManifest,
  readFactsWithRevs, revalidateManifest, stableId, type Db, type FactSnapshot,
  type Json, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { ForegroundDigest } from '@mangekyo/module-activity/views/foreground-digest';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { runEffect } from '@mangekyo/kernel/host-api';
import { cancelWork, failWork, finishWork, readReadyWork, type WorkRef } from '@mangekyo/kernel/host-api';
import { completeTodo, endDispatchedTodo, readTodo, type TodoSpec } from '@mangekyo/kernel/host-api';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  activityEvidenceTypes, bindLinkedCitationRead,
  questionOrigin, turnEvidenceType,
} from '@mangekyo/module-companion/views/activity-evidence';
import { extractionGovernance } from './extraction-governance.ts';
import { ClaimInputError } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import {
  conversationExtractionInstructions, extractedUnderstanding, extractionGoal, extractionInstructions, extractionKey,
  extractorProfile, extractUnderstandings, publishUnderstandingCommand, reviewUnderstanding,
} from '@mangekyo/module-companion/views/understanding';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import {
  claimUndoToken, confirmedTeachingMethod, learningToolsMethod, methodName,
  purpose as teachingPurpose, slotType as teachingSlotType, studioHost, studioLearner,
} from '../core/identity.ts';
import { listCompletedCompanionTurns } from '../knowledge/companion-turn-reads.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { listResearchForeground, readResearchWatermark } from './research-reads.ts';
import { purposeAllows } from './research-shared.ts';
import { researchReader, whenAvailable } from '../knowledge/research-settings.ts';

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
const claimWitness = (fact: FactSnapshot) => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });

export type UnderstandingTransport = {
  route: string;
  cost: 0;
  maySend?: WorkspaceSourceRecipient;
  sample(request: { instructions: string; input: string; providerEffectId: string; signal?: AbortSignal }): Promise<string>;
};

const mayResearch: WorkspaceSourceRecipient = fact =>
  fact.type === turnEvidenceType ? turnAllowsBackgroundUnderstanding(fact) : purposeAllows(fact.purpose, researchPurpose);

export const backgroundExtractionRecipient: WorkspaceSourceRecipient = fact =>
  fact.purpose.includes(researchPurpose) &&
  (fact.type === workbookAttemptType || (fact.type === turnEvidenceType && turnAllowsBackgroundUnderstanding(fact)));

import { eligibleExtraction, openUnderstandingActivity, openUnderstandingCitations } from '../knowledge/understanding-read.ts';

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

async function existingUnderstandings(
  tx: ReadTransaction, sourceId: string, governance: Awaited<ReturnType<typeof extractionGovernance>>,
  recipient?: WorkspaceSourceRecipient,
) {
  const [candidates, stickyRows] = await Promise.all([
    listLiveFactRows(tx, { types: [memoryAssertionType], purpose: researchPurpose, order: 'changed_desc' }),
    listLiveFactRows(tx, { types: [memoryAssertionType], stickyOnly: true }),
  ]);
  const stickyIds = new Set(stickyRows.map(r => r.id));
  const rows = candidates
    .filter(row => {
      if (stickyIds.has(row.id) || governance.blocked.has(row.id)) return false;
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
    if (data.belief?.forgotten || !governance.allows(data.text, data.kind === 'preference')) continue;
    const sources = await openUnderstandingCitations(tx, data.evidence_refs, researchPurpose, recipient);
    if (sources.length !== data.evidence_refs.length ||
        sources.some((item, i) => !governance.allowsCitation(item, data.evidence_refs[i]!.anchor))) continue;
    const review = reviewUnderstanding(fact.ref.id, data, sources);
    entries.push({ ref: claimWitness(fact), data, directions: review.kind === 'value' ? review.value.findings : null });
  }
  return entries;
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

  return async function execute(
    ref: WorkRef, todoId: string, settingsCurrent: (tx: ReadTransaction, rev: number) => Promise<boolean>,
    signal = new AbortController().signal,
  ) {
    const prepare = async (tx: ReadTransaction) => {
      const todo = await readTodo(tx, todoId);
      if (todo?.state !== 'dispatched' || !(await readReadyWork(tx, ref)) || !(await settingsCurrent(tx, todo.spec.settingsRevision))) {
        return null;
      }
      const activity = await eligibleExtraction(tx, todo.spec, maySend, 0, researchPurpose);
      if (!activity) return null;
      const governance = await extractionGovernance(tx, activity);
      if (!governance.fragments.length) return null;
      const source = { ...activity, fragments: governance.fragments };
      const prior = source.quoteOnly ? [] : await existingUnderstandings(tx, source.ref.id, governance, maySend);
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
            schedule_agent_job.execute(db, {
              skillId: 'understanding', basisDigest: source.basisDigest ?? JSON.stringify(source.ref), signal, check: matches,
            }, active => host.startLockedEffect(
              async tx => {
                await checkDispatch(tx);
                await matches(tx);
                active.throwIfAborted();
                const response = transport.sample({ instructions, input, providerEffectId: effId, signal: active });
                void response.catch(() => {});
                return { response };
              },
              async ({ response }) => readOutput(await response),
            ), result => result.length > 0),
          matches,
        ),
      );
      if (effect.kind !== 'done') {
        await failTodoWork(ref, todoId);
        return;
      }
      const parsed = readOutput(
        JSON.stringify({
          entries: (effect.result as ReturnType<typeof extractUnderstandings>).map(({ target, data, retention }) => ({
            target, ...data, retention,
          })),
        }),
      );
      const command = commandId(stableId('publish-understanding-v1', todoId));
      const candidates = parsed.map(({ target, data, retention }, idx) => {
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
          preference: data.kind === 'preference' || retention === 'preference',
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
      const permitted = (rules: Awaited<ReturnType<typeof extractionGovernance>>) =>
        ({ id, data, preference }: typeof candidates[number]) => {
          const anchor = data.evidence_refs.at(-1)!.anchor;
          return !rules.blocked.has(id) && rules.fragments.some(f => f.anchor === anchor) &&
            rules.allows(data.text, preference, anchor);
        };
      const allowed = candidates.filter(permitted(await host.snapshot(tx => extractionGovernance(tx, source))));
      if (!allowed.length) {
        await cancelTodoWork(ref, todoId);
        return;
      }
      const entries = allowed.map(({ preference: _preference, ...entry }) => entry);
      await host.boundHandler(
        [companion],
        createStudioCommandHooks({
          afterFactsChanged: async (tx, tick) => {
            signal.throwIfAborted();
            const current = await readTodo(tx, todoId);
            const citations = entries.flatMap(e => e.data.evidence_refs);
            const rules = await extractionGovernance(tx, source);
            const reopened = await openUnderstandingCitations(tx, citations, researchPurpose, maySend);
            if (
              current?.revision !== todo.revision ||
              !(await readReadyWork(tx, ref)) ||
              !(await settingsCurrent(tx, todo.spec.settingsRevision)) ||
              !(await eligibleExtraction(tx, todo.spec, maySend, 0, researchPurpose)) ||
              reopened.length !== citations.length || !allowed.every(permitted(rules)) ||
              reopened.some((item, i) => !rules.allowsCitation(item, citations[i]!.anchor)) ||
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
          signal.aborted || quietReason(error) || error instanceof ClaimInputError ||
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
