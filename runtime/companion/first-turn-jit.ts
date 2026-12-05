import { createHash } from 'node:crypto';
import { providerEndpoint, type TeachingProvider } from '@mangekyo/executor-llm-transport';
import { firstTurnJitMessages, type FirstTurnJitRoute, type FirstTurnJitSlots, type FirstTurnJitTokenizer, type JitEvidence } from '../../executors/teaching/first-turn-jit.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { factId, readAvailable, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import type { studyTurn } from '../../modules/activity/values.ts';
import { workbookAttempt, workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { workspaceInput } from '../../modules/activity/workspace-values.ts';
import { listMemoryHolds } from '../../modules/companion/memory-keypoints.ts';
import { openWorkbookQuestionSources } from '../classroom-workbook/workbook-diagnosis.ts';
import type { WorkspaceWitness } from '../host-core/context.ts';
import { purpose, purposeReader, studioHost, toWitness } from '../host-core/identity.ts';
import { textSlice } from '../host-core/reading.ts';
import { pickPlaybookRecall, readPlaybookRecall } from '../knowledge/playbook-recall.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { studioWorkbookEvidence } from '../research/retention-workbook.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';

export type StudioJitCounter = FirstTurnJitRoute & {
  readonly id: string;
  readonly providerId: string;
  readonly tokenizer: FirstTurnJitTokenizer;
};
type RouteSettings = TeachingProvider & { activeProviderId: string; protocol: FirstTurnJitRoute['protocol']; model: string };
type Turn = ReturnType<typeof studyTurn>;
type Access = { maySend: WorkspaceSourceRecipient; authorize(tx: ReadTransaction): Promise<void> };

const boundTokens = (t: string) => Math.max(1, Math.ceil([...t].reduce((n, c) => n + (c.charCodeAt(0) > 0x7f ? 1.5 : 0.35), 0)));
const defaultTokenizer: FirstTurnJitTokenizer = { countTextTokens: t => boundTokens(t) + 4, countInputTokens: f => f.reduce((s, m) => s + boundTokens(m.content) + 12, 8) };

export function studioJitCounter(counters: readonly StudioJitCounter[], settings: RouteSettings) {
  const endpoint = providerEndpoint(settings);
  return counters.length ? counters.find(c => c.providerId === settings.activeProviderId && c.model === settings.model && c.protocol === settings.protocol && c.endpoint === endpoint)
    : { id: 'default-char-bound-v1', providerId: settings.activeProviderId, model: settings.model, protocol: settings.protocol, endpoint, tokenizer: defaultTokenizer };
}

const witness = (fact: Parameters<WorkspaceSourceRecipient>[0], mode: WorkspaceWitness['mode'] = 'following'): WorkspaceWitness =>
  toWitness(fact, mode);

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
  const attempt = await open(current.id), question = attempt?.attempt.paper.questions[0];
  if (!attempt || attempt.fact.ref.rev !== current.rev || !question || attempt.attempt.paper.questions.length !== 1 ||
      attempt.attempt.paper.assessmentRelease || question.kind === 'rubric') return;
  const { rows } = await tx.query<{ id: string }>(
    `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     JOIN facts turn ON turn.learner_id=f.learner_id AND turn.id=$5
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND f.id<>$3
       AND f.created_tick<$4 AND r.tick<turn.created_tick AND r.data->>'paperId'=$6
       AND r.data->'feedback' @> $7::jsonb AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all']
     ORDER BY f.created_tick DESC, f.id LIMIT 4`,
    [tx.learner, workbookAttemptType, current.id, attempt.birth.tick, turn, attempt.paper.id, JSON.stringify([{ questionId: question.id, result: 'incorrect' }])],
  );
  for (const { id } of rows) {
    const older = await open(id);
    if (!older || !older.birth.unchanged || older.paper.rev !== attempt.paper.rev) continue;
    const answer = older.attempt.answers[question.id];
    if (answer === null || answer === undefined || String(answer).trim() === '') continue;
    return {
      evidence: { ref: id, rev: older.fact.ref.rev, text: '同版题目旧答判错：' + textSlice(String(answer), 0, 36).content },
      basis: [...attempt.basis, ...older.basis],
    };
  }
  return undefined;
}

export async function prepareFirstTurnJit(
  db: Db,
  learner: ReadTransaction['learner'],
  turn: string,
  submission: Turn,
  settings: RouteSettings,
  counter: StudioJitCounter,
  access: Access,
) {
  let opened: Awaited<ReturnType<typeof collect>> | undefined;
  async function collect(tx: ReadTransaction) {
    const selection = submission.currentObject;
    const current = selection && await readCurrentLearningObject(tx, selection, access.maySend);
    if (selection && (!current || current.basisDigest !== selection.basisDigest)) return;
    const older = current && selection?.kind === 'attempt' ? await oldMistake(tx, turn, current.root, access.maySend) : undefined;
    const read = purposeReader(tx, access.maySend), extraBasis: WorkspaceWitness[] = [];
    const concepts = new Set(current?.basis.map(ref => ref.id) ?? []);
    if (current && selection?.kind === 'attempt') {
      const evidence = studioWorkbookEvidence(purpose, access.maySend);
      const attemptFact = await readAvailable(() => read.fact(factId(current.root.id), { mode: 'following' }));
      if (attemptFact?.type === workbookAttemptType) {
        const attempt = workbookAttempt(attemptFact.value);
        const tracked = { async fact(...args: Parameters<typeof read.fact>) {
          const fact = await read.fact(...args);
          extraBasis.push(witness(fact, args[1].mode === 'pinned' ? 'pinned' : 'following'));
          return fact;
        } };
        const cutoff = await studioHost(db).clock(tx);
        for (const itemId of new Set(attempt.feedback.map(item => item.questionId))) {
          if (!itemId) continue;
          const ids = await readAvailable(async () => {
            const opened = await evidence.openRetentionTarget(tx, tracked, factId(attempt.paperId), itemId);
            return evidence.readItemDimensions(tx, tracked, opened.question.sourceQuestionRef, cutoff);
          });
          for (const id of ids ?? []) concepts.add(id);
        }
      }
    }
    const held = await listMemoryHolds(tx);
    const { rows } = await tx.query<{ id: string }>(
      `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       JOIN facts t ON t.learner_id=f.learner_id AND t.id=$2
       WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.tick<t.created_tick
         AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all'] AND f.type = ANY($3::text[])
       ORDER BY r.tick DESC, f.id LIMIT 24`,
      [tx.learner, turn, ['companion.mistakeCrystal', 'learner.playbook', 'companion.claim', 'learner.preference']],
    );
    let misconception: JitEvidence | undefined, refusal: JitEvidence | undefined, claimRule: JitEvidence | undefined, prefRule: JitEvidence | undefined;
    const playbookCandidates: { evidence: JitEvidence; basis: WorkspaceWitness[]; antiPattern: boolean; pinned: boolean; legacy: boolean; trial: boolean }[] = [];
    for (const row of rows) {
      const fact = await readAvailable(() => read.fact(factId(row.id), { mode: 'following' }));
      if (!fact) continue;
      const d = (fact.value ?? {}) as Record<string, unknown>;
      const isNonHoldableRefusal = fact.type === 'companion.claim' && d.category === 'refusal';
      if (!isNonHoldableRefusal && held.has(fact.ref.id)) continue;
      const ev = (t: string, len = 32): JitEvidence => ({ ref: fact.ref.id, rev: fact.ref.rev, text: textSlice(t, 0, len).content });
      if (!misconception && fact.type === 'companion.mistakeCrystal' && !d.withdrawn && typeof d.rule === 'string' && d.rule.trim()) {
        misconception = ev(d.rule, 36);
        extraBasis.push(witness(fact));
      } else if (fact.type === 'learner.playbook') {
        const recall = await readPlaybookRecall(fact, Date.now(), ref => held.has(ref.id)
          ? Promise.resolve(undefined) : read.reopen({ ...ref, mode: 'following' }), tx, [...concepts]);
        if (!recall) continue;
        const { antiPattern, legacy, pinned, title, steps, counters, basis, trial } = recall;
        const label = title && title !== fact.ref.id ? title : '';
        const text = [pinned ? '你的偏好' : trial ? '试用教法' : '', antiPattern ? '避免' : '', label, ...(antiPattern && counters.length ? counters : steps).slice(0, 2)]
          .filter(Boolean).join('：');
        playbookCandidates.push({ evidence: ev(text, 28), basis: [witness(fact), ...basis.map(source => witness(source))], antiPattern, pinned, legacy, trial });
      } else if (fact.type === 'companion.claim' && d.action !== 'forget' && d.authority === 'directive' && d.valid_until == null && typeof d.text === 'string' && d.text.trim()) {
        if (!refusal && d.category === 'refusal') {
          refusal = ev(d.text, 24);
          extraBasis.push(witness(fact));
        } else if (!claimRule && d.category !== 'refusal') {
          claimRule = ev(d.text, 28);
          extraBasis.push(witness(fact));
        }
      } else if (!prefRule && fact.type === 'learner.preference' && typeof d.text === 'string' && d.text.trim()) {
        prefRule = ev(d.text, 28);
        extraBasis.push(witness(fact));
      }
    }
    const selected = pickPlaybookRecall(playbookCandidates);
    const playbooks = selected.map(item => {
      extraBasis.push(...item.basis);
      return item.evidence;
    });
    const rule: JitEvidence | undefined = claimRule && prefRule
      ? { ref: prefRule.ref, rev: prefRule.rev, text: textSlice(`${prefRule.text}；${claimRule.text}`, 0, 48).content }
      : (prefRule ?? claimRule);
    const slots: FirstTurnJitSlots = {
      ...(current && { anchor: { version: { ref: current.root.id, rev: current.root.rev, text: current.view.alias + ' · ' + textSlice(current.view.title, 0, 40).content } } }),
      ...(misconception && { misconception }),
      ...(older && { bridge: { oldMistake: older.evidence } }),
      ...((playbooks.length || refusal) && { pedagogy: { ...(playbooks.length && { playbooks }), ...(refusal && { refusal }) } }),
      ...(rule && { rules: { rule } }),
    };
    const basis = [...new Map([...(current?.basis ?? []), ...(older?.basis ?? []), ...extraBasis].map(item => [canonicalJsonString(workspaceInput(item)), item])).values()];
    const frame = firstTurnJitMessages({ version: 1 as const, slots, tokenizer: counter.tokenizer }, settings);
    const digest = createHash('sha256').update(canonicalJsonString(frame)).digest('hex');
    return { context: { version: 1 as const, slots, tokenizer: counter.tokenizer }, receipt: JSON.stringify({ digest, basis }),
      basis, current, exposedPlaybooks: selected.filter(item => !item.antiPattern).map(item => item.evidence) };
  }
  const receipt = await recordLocalRead(db, {
    learner,
    ownerKind: 'session',
    ownerId: turn,
    stepKey: 'jit-v1',
    label: 'local:first-turn-jit',
    input: {
      version: 1, purpose, providerId: settings.activeProviderId, endpoint: counter.endpoint,
      protocol: settings.protocol, model: settings.model, reasoningEffort: settings.reasoningEffort ?? 'high',
      workspaceRevision: submission.workspaceRevision!, accountRevision: submission.accountRevision!, counter: counter.id,
    },
  }, async tx => (opened = await collect(tx))?.receipt ?? '', access.authorize);
  if (!receipt) return;
  opened ??= await db.snapshot({ learner }, async tx => {
    await access.authorize(tx);
    return collect(tx);
  });
  if (opened?.receipt !== receipt) return;
  return opened;
}

export async function jitWitnessesCurrent(tx: ReadTransaction, basis: readonly WorkspaceWitness[], maySend: WorkspaceSourceRecipient) {
  const read = purposeReader(tx, maySend);
  return readAvailable(async () => {
    for (const item of basis) await read.reopen({ ...workspaceInput(item), type: item.type });
    return true;
  }).then(Boolean);
}
