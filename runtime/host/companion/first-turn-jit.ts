import { createHash } from 'node:crypto';
import { providerEndpoint, type TeachingProvider } from '@mangekyo/executor-llm-transport';
import {
  firstTurnJitMessages, type FirstTurnJitRoute, type FirstTurnJitSlots, type FirstTurnJitTokenizer, type JitEvidence,
} from '@mangekyo/teaching/first-turn-jit';
import { canonicalJsonString } from '@mangekyo/kernel';
import {
  factId, listFactIds, listFactsStatus, listLiveFactRows, listRevisionProvenance, readAvailable, readFactOrigin,
  type Db, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import type { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { recordLocalRead } from '@mangekyo/kernel/host-api';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { openWorkbookQuestionSources } from '../knowledge/source-read.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { purpose, purposeReader, studioHost, toWitness } from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { pickPlaybookRecall } from '@mangekyo/module-learner/views/playbook';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { activeClaimSupport } from '../knowledge/claim-evidence.ts';
import { readPlaybookRecall } from '../knowledge/learner-context.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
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
const witness = (fact: Parameters<WorkspaceSourceRecipient>[0], mode: WorkspaceWitness['mode'] = 'following'): WorkspaceWitness =>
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

async function oldMistake(tx: ReadTransaction, turn: string, current: WorkspaceWitness, maySend: WorkspaceSourceRecipient) {
  const read = purposeReader(tx, maySend);
  const open = (id: string) => {
    const basis: WorkspaceWitness[] = [];
    return readAvailable(async () => {
      const fact = await read.fact(factId(id), { mode: 'following' });
      if (fact.type !== workbookAttemptType) return;
      const source = await openWorkbookQuestionSources(tx, fact, { maySend, track: (ref, mode) => basis.push(witness(ref, mode)) });
      return source && { ...source, fact, basis: [witness(fact), ...basis] };
    });
  };
  const attempt = await open(current.id);
  const question = attempt?.attempt.paper.questions[0];
  if (
    !attempt || attempt.fact.ref.rev !== current.rev || !question || attempt.attempt.paper.questions.length !== 1
    || attempt.attempt.paper.assessmentRelease || question.kind === 'rubric'
  ) return;
  const turnOrigin = await readFactOrigin(tx, factId(turn));
  if (!turnOrigin) return;
  const [turnTick, attemptTick] = [BigInt(turnOrigin.tick), BigInt(attempt.birth.tick)];
  const ids = (
    await listFactIds(tx, { types: [workbookAttemptType], purpose, jsonField: ['paperId', attempt.paper.id], order: 'created_desc' })
  ).filter(id => id !== current.id);
  let checked = 0;
  for (const id of ids) {
    const older = await open(id);
    if (!older || BigInt(older.birth.tick) >= attemptTick || !older.attempt.feedback.some(i => i.questionId === question.id && i.result === 'incorrect'))
      continue;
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

export async function prepareFirstTurnJit(
  db: Db, learner: ReadTransaction['learner'], turn: string, submission: Turn,
  settings: RouteSettings, counter: StudioJitCounter, access: Access,
) {
  let opened: Awaited<ReturnType<typeof collect>> | undefined;
  async function collect(tx: ReadTransaction) {
    const selection = submission.currentObject;
    const current = selection && (await readCurrentLearningObject(tx, selection, access.maySend));
    if (selection && (!current || current.basisDigest !== selection.basisDigest)) return;
    const older = current && selection?.kind === 'attempt' ? await oldMistake(tx, turn, current.root, access.maySend) : undefined;
    const read = purposeReader(tx, access.maySend);
    const extraBasis: WorkspaceWitness[] = [];
    const concepts = new Set(current?.basis.map(ref => ref.id) ?? []);
    if (current && selection?.kind === 'attempt') {
      const evidence = studioWorkbookEvidence(purpose, access.maySend);
      const attemptFact = await readAvailable(() => read.fact(factId(current.root.id), { mode: 'following' }));
      if (attemptFact?.type === workbookAttemptType) {
        const attempt = workbookAttempt(attemptFact.value);
        const tracked = {
          async fact(...args: Parameters<typeof read.fact>) {
            const fact = await read.fact(...args);
            extraBasis.push(witness(fact, args[1].mode === 'pinned' ? 'pinned' : 'following'));
            return fact;
          },
        };
        const cutoff = await studioHost(db).clock(tx);
        for (const itemId of new Set(attempt.feedback.map(i => i.questionId))) {
          if (!itemId) continue;
          const ids = await readAvailable(async () => {
            const target = await evidence.openRetentionTarget(tx, tracked, factId(attempt.paperId), itemId);
            return evidence.readItemDimensions(tx, tracked, target.question.sourceQuestionRef, cutoff);
          });
          for (const id of ids ?? []) concepts.add(id);
        }
      }
    }
    const [held, turnOrigin] = await Promise.all([listMemoryHolds(tx), readFactOrigin(tx, factId(turn))]);
    const allIds = turnOrigin ? await listFactIds(tx, { types: jitCandidateTypes, purpose, order: 'changed_desc' }) : [];
    const statuses = await listFactsStatus(tx, allIds);
    const tickById = new Map(
      (
        await listRevisionProvenance(
          tx,
          statuses.map(s => ({ id: s.id, rev: s.currentRev as Revision })),
        )
      ).map(p => [p.id, BigInt(p.tick)]),
    );
    const turnTick = turnOrigin ? BigInt(turnOrigin.tick) : 0n;
    const claims = await listLiveFactRows(tx, { types: ['companion.claim'] });
    const replaced = collectSupersededClaimIds(claims).get('companion.claim');
    const candidateIds = allIds.filter(id => !replaced?.has(id) && (tickById.get(id) ?? turnTick) < turnTick).slice(0, 24);

    let misconception: JitEvidence | undefined;
    let refusal: JitEvidence | undefined;
    let claimRule: JitEvidence | undefined;
    let prefRule: JitEvidence | undefined;
    const playbookCandidates: {
      evidence: JitEvidence; basis: WorkspaceWitness[]; antiPattern: boolean; pinned: boolean; legacy: boolean; trial: boolean;
    }[] = [];
    const capture = (fact: FactSnapshot, text: string, len: number): JitEvidence => {
      extraBasis.push(witness(fact));
      return { ref: fact.ref.id, rev: fact.ref.rev, text: textSlice(text, 0, len).content };
    };
    for (const id of candidateIds) {
      const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
      if (!fact) continue;
      const d = (fact.value ?? {}) as Record<string, unknown>;
      if (!(fact.type === 'companion.claim' && d.category === 'refusal') && held.has(fact.ref.id)) continue;
      if (!misconception && fact.type === 'companion.mistakeCrystal' && !d.withdrawn && typeof d.rule === 'string' && d.rule.trim()) {
        misconception = capture(fact, d.rule, 36);
      } else if (fact.type === 'learner.playbook') {
        const recall = await readPlaybookRecall(
          fact, Date.now(), ref => (held.has(ref.id) ? Promise.resolve(undefined) : read.reopen({ ...ref, mode: 'following' })), tx, [...concepts],
        );
        if (!recall) continue;
        const { antiPattern, legacy, pinned, title, steps, counters, basis, trial } = recall;
        const text = [
          pinned ? '你的偏好' : trial ? '试用教法' : '', antiPattern ? '避免' : '', title && title !== fact.ref.id ? title : '',
          ...(antiPattern && counters.length ? counters : steps).slice(0, 2),
        ].filter(Boolean).join('：');
        playbookCandidates.push({
          evidence: { ref: fact.ref.id, rev: fact.ref.rev, text: textSlice(text, 0, 28).content },
          basis: [witness(fact), ...basis.map(s => witness(s))], antiPattern, pinned, legacy, trial,
        });
      } else if (
        fact.type === 'companion.claim' && d.action !== 'forget' && d.authority === 'directive' && d.valid_until == null
        && typeof d.text === 'string' && d.text.trim()
      ) {
        if (d.category === 'refusal' ? refusal : claimRule) continue;
        const support = await activeClaimSupport(tx, fact, Date.now(), selection?.id, held);
        if (!support || !support.every(f => access.maySend(f))) continue;
        extraBasis.push(...support.map(f => witness(f)));
        if (d.category === 'refusal') refusal = capture(fact, d.text, 24);
        else claimRule = capture(fact, d.text, 28);
      } else if (!prefRule && fact.type === 'learner.preference' && typeof d.text === 'string' && d.text.trim()) {
        prefRule = capture(fact, d.text, 28);
      }
    }
    const selected = pickPlaybookRecall(playbookCandidates);
    for (const item of selected) extraBasis.push(...item.basis);
    const playbooks = selected.map(item => item.evidence);
    const rule: JitEvidence | undefined =
      claimRule && prefRule
        ? { ref: prefRule.ref, rev: prefRule.rev, text: textSlice(`${prefRule.text}；${claimRule.text}`, 0, 48).content }
        : (prefRule ?? claimRule);
    const sentPreferences = [prefRule, claimRule].flatMap(item => {
      if (!item || !rule) return [];
      if (item === claimRule && prefRule && rule.text !== prefRule.text + '；' + item.text) return [];
      const source = extraBasis.find(w => w.id === item.ref && w.rev === item.rev);
      return source ? [{ ...source, text: item.text }] : [];
    });
    const slots: FirstTurnJitSlots = {
      ...(current && {
        anchor: { version: { ref: current.root.id, rev: current.root.rev, text: current.view.alias + ' · ' + textSlice(current.view.title, 0, 40).content } },
      }),
      ...(misconception && { misconception }),
      ...(older && { bridge: { oldMistake: older.evidence } }),
      ...((playbooks.length || refusal) && { pedagogy: { ...(playbooks.length && { playbooks }), ...(refusal && { refusal }) } }),
      ...(rule && { rules: { rule } }),
    };
    const basis = [
      ...new Map(
        [...(current?.basis ?? []), ...(older?.basis ?? []), ...extraBasis].map(item => [canonicalJsonString(workspaceInput(item)), item]),
      ).values(),
    ];
    const context = { version: 1 as const, slots, tokenizer: counter.tokenizer };
    const digest = createHash('sha256')
      .update(canonicalJsonString(firstTurnJitMessages(context, settings)))
      .digest('hex');
    return {
      context, sentPreferences,
      receipt: JSON.stringify({ digest, basis }),
      basis,
      current,
      exposedPlaybooks: selected.filter(i => !i.antiPattern).map(i => i.evidence),
    };
  }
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
