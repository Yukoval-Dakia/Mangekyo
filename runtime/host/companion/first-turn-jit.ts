import { createHash } from 'node:crypto';
import { providerEndpoint, type TeachingProvider } from '@mangekyo/executor-llm-transport';
import {
  firstTurnJitMessages, type FirstTurnJitRoute, type FirstTurnJitSlots, type FirstTurnJitTokenizer, type JitEvidence,
} from '@mangekyo/teaching/first-turn-jit';
import { canonicalJsonString } from '@mangekyo/kernel';
import {
  factId, listFactIds, listFactsStatus, listLiveFactRows, listRevisionProvenance, readAvailable, readFactOrigin, recordLocalRead,
  snapshotFactReaders, type Db, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import type { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { cleanRecallExcerpt, permitsRecallFact } from '../knowledge/companion-recall.ts';
import { openWorkbookQuestionSources, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { purpose, purposeReader, studioHost, toWitness } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { pickPlaybookRecall } from '@mangekyo/module-learner/views/playbook';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { activeClaimSupport, openFactWith } from '../knowledge/claim-evidence.ts';
import { openCrystalWitnesses, readPlaybookRecall } from '../knowledge/learner-context.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { readCurrentLearningObject } from '../knowledge/current-learning-object.ts';

export type StudioJitCounter = FirstTurnJitRoute & {
  readonly id: string; readonly providerId: string; readonly tokenizer: FirstTurnJitTokenizer;
};
type RouteSettings = TeachingProvider & { activeProviderId: string; protocol: FirstTurnJitRoute['protocol']; model: string };
type Turn = ReturnType<typeof studyTurn>;
type Access = { maySend: WorkspaceSourceRecipient; authorize(tx: ReadTransaction): Promise<void> };

const boundTokens = (t: string) => Math.max(1, Math.ceil([...t].reduce((n, c) => n + (c.charCodeAt(0) > 0x7f ? 1.5 : 0.35), 0)));
const defaultTokenizer: FirstTurnJitTokenizer = {
  countTextTokens: t => boundTokens(t) + 4,
  countInputTokens: f => f.reduce((s, m) => s + boundTokens(m.content) + 12, 8),
};
const jitCandidateTypes = ['companion.mistakeCrystal', 'learner.playbook', 'companion.claim', 'learner.preference'] as const;
const witness = (fact: FactSnapshot, mode: WorkspaceWitness['mode'] = 'following'): WorkspaceWitness =>
  toWitness(fact, mode);

export function studioJitCounter(counters: readonly StudioJitCounter[], settings: RouteSettings) {
  const endpoint = providerEndpoint(settings);
  return counters.length
    ? counters.find(c =>
        c.providerId === settings.activeProviderId && c.model === settings.model
        && c.protocol === settings.protocol && c.endpoint === endpoint)
    : {
        id: 'default-char-bound-v1', providerId: settings.activeProviderId, model: settings.model,
        protocol: settings.protocol, endpoint, tokenizer: defaultTokenizer,
      };
}

async function oldMistake(
  tx: ReadTransaction, turnTick: bigint, current: WorkspaceWitness, maySend: WorkspaceSourceRecipient,
  read: ReturnType<typeof purposeReader>, held: ReadonlySet<string>,
) {
  const open = (id: string, reader: ReturnType<typeof purposeReader>) => {
    const basis: WorkspaceWitness[] = [];
    return readAvailable(async () => {
      const fact = await reader.fact(factId(id), { mode: 'following' });
      if (fact.type !== workbookAttemptType) return;
      const source = await openWorkbookQuestionSources(tx, fact, { maySend, track: (ref, mode) => basis.push(witness(ref, mode)) });
      return source && { ...source, fact, basis: [witness(fact), ...basis] };
    });
  };
  const attempt = await open(current.id, read);
  const question = attempt?.attempt.paper.questions[0];
  if (
    !attempt || attempt.fact.ref.rev !== current.rev || !question || attempt.attempt.paper.questions.length !== 1
    || attempt.attempt.paper.assessmentRelease || question.kind === 'rubric'
  ) return;
  const attemptTick = BigInt(attempt.birth.tick);
  const ids = (
    await listFactIds(tx, { types: [workbookAttemptType], purpose, jsonField: ['paperId', attempt.paper.id], order: 'created_desc' })
  ).filter(id => id !== current.id && !held.has(id));
  // A run of correct answers can span the whole history. Only cache the current attempt.
  const history = purposeReader(tx, maySend);
  let checked = 0;
  for (const id of ids) {
    const older = await open(id, history);
    if (!older || !permitsRecallFact(older.fact) || older.basis.some(ref => held.has(ref.id)) ||
        BigInt(older.birth.tick) >= attemptTick ||
        !older.attempt.feedback.some(i => i.questionId === question.id && i.result === 'incorrect')) continue;
    const revOrigin = await readFactOrigin(tx, older.fact.ref.id, older.fact.ref.rev);
    if (!revOrigin || BigInt(revOrigin.tick) >= turnTick) continue;
    const answer = older.birth.unchanged && older.paper.rev === attempt.paper.rev ? older.attempt.answers[question.id] : undefined;
    if (answer != null && String(answer).trim() !== '') {
      return {
        evidence: { ref: id, rev: older.fact.ref.rev, text: '同版题目旧答判错：' + textSlice(String(answer), 0, 36).content },
        basis: [...attempt.basis, ...older.basis],
      };
    }
    if (++checked >= 4) break;
  }
  return undefined;
}

const textLimits = { misconception: 36, refusal: 24, claimRule: 28, prefRule: 28 };

function candidateSlot({ type, ref, value }: FactSnapshot, held: ReadonlySet<string>) {
  const data = (value ?? {}) as Record<string, unknown>;
  const refusal = type === 'companion.claim' && data.category === 'refusal';
  if (!refusal && held.has(ref.id)) return;
  if (type === 'learner.playbook') return { slot: 'playbook' } as const;
  const text = type === 'companion.mistakeCrystal' ? data.rule : data.text;
  if (typeof text !== 'string' || !text.trim()) return;
  if (type === 'learner.preference') return { slot: 'prefRule', text } as const;
  if (type === 'companion.mistakeCrystal' && !data.withdrawn) return { slot: 'misconception', text } as const;
  if (type === 'companion.claim' && data.authority === 'directive' && data.valid_until == null && data.action !== 'forget')
    return { slot: refusal ? 'refusal' : 'claimRule', text } as const;
  return undefined;
}

async function priorCandidates(tx: ReadTransaction, turnTick: bigint) {
  const ids = await listFactIds(tx, { types: jitCandidateTypes, purpose, order: 'changed_desc' });
  const statuses = await listFactsStatus(tx, ids);
  const refs = statuses.map(s => ({ id: s.id, rev: s.currentRev as Revision }));
  const provenance = await listRevisionProvenance(tx, refs);
  const prior = new Set(provenance.filter(p => BigInt(p.tick) < turnTick).map(p => p.id));
  if (!prior.size) return [];
  const claims = await listLiveFactRows(tx, { types: ['companion.claim'] });
  const replaced = collectSupersededClaimIds(claims).get('companion.claim');
  return ids.filter(id => prior.has(id) && !replaced?.has(id)).slice(0, 24);
}

export async function prepareFirstTurnJit(
  db: Db, learner: ReadTransaction['learner'], turn: string, submission: Turn,
  settings: RouteSettings, counter: StudioJitCounter, access: Access,
) {
  async function collectMemory(
    tx: ReadTransaction, read: ReturnType<ReturnType<typeof snapshotFactReaders>>,
    turnTick: bigint | undefined, trialConcepts: readonly string[], extraBasis: WorkspaceWitness[], held: ReadonlySet<string>,
  ) {
    const candidateIds = turnTick === undefined ? [] : await priorCandidates(tx, turnTick);
    await read.preloadFollowing(candidateIds);
    const captured: Partial<Record<keyof typeof textLimits, JitEvidence>> = {};
    // Keep only witnesses across candidates. Their source snapshots can dwarf the candidate window.
    const sources = purposeReader(tx, access.maySend);
    const playbookCandidates = [];
    async function supportFor(fact: FactSnapshot) {
      if (fact.type === 'companion.mistakeCrystal') {
        const originals = await openCrystalWitnesses(fact, sources, held);
        return originals?.every(permitsRecallFact) ? originals.map(s => witness(s, 'pinned')) : undefined;
      }
      if (fact.type !== 'companion.claim') return [];
      const support = await activeClaimSupport(tx, fact, Date.now(), submission.currentObject?.id, held);
      return support?.every(f => access.maySend(f)) ? support.map(f => witness(f)) : undefined;
    }
    for (const id of candidateIds) {
      const fact = await openFactWith(read, id);
      if (!fact) continue;
      const candidate = candidateSlot(fact, held);
      if (!candidate) continue;
      const { slot } = candidate;
      if (slot === 'misconception' && !permitsRecallFact(fact)) continue;
      if (slot === 'playbook') {
        const recall = await readPlaybookRecall(
          fact, Date.now(), async ref => held.has(ref.id) ? undefined : sources.reopen({ ...ref, mode: 'following' }),
          tx, trialConcepts,
        );
        if (recall) playbookCandidates.push({ ...recall, root: witness(fact), basis: recall.basis.map(s => witness(s)) });
        continue;
      }
      if (captured[slot]) continue;
      const support = await supportFor(fact);
      if (!support) continue;
      extraBasis.push(...support, witness(fact));
      const text = slot === 'misconception' ? cleanRecallExcerpt(candidate.text) : candidate.text;
      captured[slot] = { ref: id, rev: fact.ref.rev, text: textSlice(text, 0, textLimits[slot]).content };
    }
    return { ...captured, selected: pickPlaybookRecall(playbookCandidates) };
  }

  async function collect(tx: ReadTransaction) {
    const selection = submission.currentObject;
    const current = selection && (await readCurrentLearningObject(tx, selection, access.maySend));
    if (selection && (!current || current.basisDigest !== selection.basisDigest)) return;
    const turnOrigin = await readFactOrigin(tx, factId(turn));
    const turnTick = turnOrigin && BigInt(turnOrigin.tick);
    const readers = snapshotFactReaders(tx);
    const read = readers(purpose, access.maySend);
    const extraBasis: WorkspaceWitness[] = [];
    const held = await listMemoryHolds(tx);
    const concepts = new Set(current?.basis.map(ref => ref.id) ?? []);
    async function collectAttempt(root: WorkspaceWitness) {
      const older = turnTick === undefined ? undefined : await oldMistake(tx, turnTick, root, access.maySend, read, held);
      const fact = await openFactWith(read, factId(root.id));
      if (fact?.type !== workbookAttemptType) return older;
      const attempt = workbookAttempt(fact.value);
      const evidence = studioWorkbookEvidence(purpose, access.maySend);
      const tracked = readers(purpose, access.maySend, { onRead: (item, mode) => extraBasis.push(witness(item, mode)) });
      const cutoff = await studioHost(db).clock(tx);
      for (const itemId of new Set(attempt.feedback.map(i => i.questionId))) {
        if (!itemId) continue;
        const ids = await readAvailable(async () => {
          const target = await evidence.openRetentionTarget(tx, tracked, factId(attempt.paperId), itemId);
          return evidence.readItemDimensions(tx, tracked, target.question.sourceQuestionRef, cutoff);
        });
        ids?.forEach(id => concepts.add(id));
      }
      return older;
    }
    const older = current && selection?.kind === 'attempt' ? await collectAttempt(current.root) : undefined;
    const { selected, misconception, refusal, prefRule, claimRule } =
      await collectMemory(tx, read, turnTick, [...concepts], extraBasis, held);
    const exposedPlaybooks: JitEvidence[] = [];
    const playbooks = selected.map(({ root, pinned, trial, antiPattern, title, counters, steps, basis }) => {
      extraBasis.push(root, ...basis);
      const text = [
        pinned ? '你的偏好' : trial && '试用教法', antiPattern && '避免', title !== root.id && title,
        ...(antiPattern && counters.length ? counters : steps).slice(0, 2),
      ].filter(Boolean).join('：');
      const evidence = { ref: root.id, rev: root.rev, text: textSlice(text, 0, 28).content };
      if (!antiPattern) exposedPlaybooks.push(evidence);
      return evidence;
    });
    const rules = [prefRule, claimRule].filter(item => item !== undefined);
    const joined = textSlice(rules.map(item => item.text).join('；'), 0, 48);
    const rule = rules[0] && { ...rules[0], text: joined.content };
    const sentPreferences = (joined.nextOffset === null ? rules : rules.slice(0, 1)).flatMap(item => {
      const source = extraBasis.find(w => w.id === item.ref && w.rev === item.rev);
      return source ? [{ ...source, text: item.text }] : [];
    });
    const slots: FirstTurnJitSlots = {
      ...(current && { anchor: { version: {
        ref: current.root.id, rev: current.root.rev, text: current.view.alias + ' · ' + textSlice(current.view.title, 0, 40).content,
      } } }),
      ...(misconception && { misconception }),
      ...(older && { bridge: { oldMistake: older.evidence } }),
      ...((playbooks.length || refusal) && { pedagogy: { ...(playbooks.length && { playbooks }), ...(refusal && { refusal }) } }),
      ...(rule && { rules: { rule } }),
    };
    const witnesses = [...(current?.basis ?? []), ...(older?.basis ?? []), ...extraBasis];
    const basis = [...new Map(witnesses.map(item => [canonicalJsonString(workspaceInput(item)), item])).values()];
    const context = { version: 1 as const, slots, tokenizer: counter.tokenizer };
    const messages = firstTurnJitMessages(context, settings);
    const digest = createHash('sha256').update(canonicalJsonString(messages)).digest('hex');
    return {
      context, sentPreferences,
      receipt: JSON.stringify({ digest, basis }),
      basis,
      current,
      exposedPlaybooks,
    };
  }
  let opened: Awaited<ReturnType<typeof collect>> | undefined;
  const receipt = await recordLocalRead(
    db,
    {
      learner,
      ownerKind: 'session',
      ownerId: turn,
      stepKey: 'jit-v1',
      label: 'local:first-turn-jit',
      input: {
        version: 1,
        purpose,
        providerId: settings.activeProviderId,
        endpoint: counter.endpoint,
        protocol: settings.protocol,
        model: settings.model,
        reasoningEffort: settings.reasoningEffort ?? 'high',
        workspaceRevision: submission.workspaceRevision!,
        accountRevision: submission.accountRevision!,
        counter: counter.id,
      },
    },
    async tx => (opened = await collect(tx))?.receipt ?? '',
    access.authorize,
  );
  if (!receipt) return;
  opened ??= await db.snapshot({ learner }, async tx => {
    await access.authorize(tx);
    return collect(tx);
  });
  return opened?.receipt === receipt ? opened : undefined;
}

export const jitWitnessesCurrent = (tx: ReadTransaction, basis: readonly WorkspaceWitness[], maySend: WorkspaceSourceRecipient) =>
  readAvailable(async () => {
    const read = purposeReader(tx, maySend);
    for (const item of basis) await read.reopen({ ...workspaceInput(item), type: item.type });
    return true;
  }).then(Boolean);
