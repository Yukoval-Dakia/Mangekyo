import {
  commandId, factId, mapKernelError, readFactCommandBirth, readRecordedCommand, undoCommand,
  type CommandHooks, type Db, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  setWorkbookResearchUse, workbookAttempt, workbookAttemptType, workbookPaperType, workbookResearchPurpose,
} from '@mangekyo/module-activity/views/workbook-values';
import { gradeRefsOf, isWorkbookUnavailable, openFrozenPaperAndSources } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { examTimeValueMethod, projectWorkbookExamTimeValue } from '@mangekyo/module-activity/views/exam-time-value';
import {
  openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle,
} from '@mangekyo/module-activity/views/learning-attempt-read';
import { practiceCustodyId, readPracticeCustody } from '@mangekyo/module-activity/views/sealed-practice';
import {
  buildPacingReminderPlaybook, pacingReminderScope, projectPacingReminder,
} from '@mangekyo/module-learner/views/exam-pacing-reminder';
import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { playbookType, proposePlaybookCommand } from '@mangekyo/module-learner/views/playbook';
import type { ExamPacingReview } from '@mangekyo/module-plan/views/exam-pacing-and-reentry';
import {
  endpointRequestId, RequestError, stableId, storageRead, studioHost, studioLearner, studioModule,
} from '../core/index.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import type { ExamPacingDeriver } from './routes.ts';
import { grantsPurpose, isPositiveInt, loadWorkbookAttempt, openFact, parseUlid, scanTypedFacts } from './shared.ts';

const reminderId = (paper: string, token: string) => factId(stableId(pacingReminderScope, paper, token));
const grantId = (token: string) => commandId(stableId('pacing-research-use', token));
const changed = () => new RequestError(409, '这次作答或提醒已变化，请刷新复盘后重试。');

// 正式判分和申诉改判独立于作答版本。仅把依据摘要留在原命令中，不给判分事实追加用途。
async function gradingBasis(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, source: FactSnapshot) {
  const { paper, paperId } = workbookAttempt(source.value);
  const release = paper.assessmentRelease;
  if (!release) return null;
  const formal = await readWorkbookAssessment(tx, release, source.ref, { submissionEpoch: source.accessEpoch });
  if (formal.state !== 'complete' || !formal.derivationId) return undefined;
  const grades = await readWorkbookAppealGrades(read, paperId, source.ref, paper.questions);
  return stableId('pacing-grades', formal.derivationId, ...gradeRefsOf(grades));
}

export async function readPacingReminder(
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, paperId: FactId, includeOtherPapers: boolean,
) {
  const target = await openFact(read, paperId);
  if (target?.type !== workbookPaperType || await readPracticeCustody(read, await practiceCustodyId(paperId))) return;
  const query = { purpose: workbookResearchPurpose, order: 'created_desc' } as const;
  const scoped = { ...query, jsonField: ['strategyId', `${pacingReminderScope}:${paperId}`] as const };
  const now = Date.now();
  for (const filter of includeOtherPapers ? [scoped, query] : [scoped]) {
    for await (const fact of scanTypedFacts(tx, read, playbookType, filter)) {
      const entry = projectPacingReminder(fact.value, now);
      if (!entry || (filter === query && entry.paperId === paperId)) continue;
      const { witness, line } = entry;
      const source = await openFact(read, witness.id);
      if (source?.type !== workbookAttemptType || !grantsPurpose(source.purpose, workbookResearchPurpose)) continue;
      if (source.ref.rev !== witness.rev || source.accessEpoch !== witness.accessEpoch) continue;
      const attempt = workbookAttempt(source.value);
      if (attempt.paperId !== entry.paperId) continue;
      const origin = factId(entry.paperId);
      if (origin !== paperId && await readPracticeCustody(read, await practiceCustodyId(origin))) continue;
      try {
        if (!await openFrozenPaperAndSources(tx, read, origin, (attempt.paperRev ?? 1) as Revision, attempt.paper)) continue;
      } catch (error) {
        if (isWorkbookUnavailable(error)) continue;
        throw error;
      }
      if (attempt.paper.assessmentRelease) {
        const birth = await readFactCommandBirth(tx, fact.ref.id, { rev: 1, commandTypes: [proposePlaybookCommand] });
        const envelope = birth?.commandInput as { input?: { gradingBasis?: string } } | undefined;
        const expected = envelope?.input?.gradingBasis;
        if (!expected || expected !== await gradingBasis(tx, read, source)) continue;
      }
      return { id: fact.ref.id, rev: fact.ref.rev, line, attemptId: witness.id, paperId: entry.paperId };
    }
  }
  return undefined;
}

// 没有逐题预计用时时，@1 无法断言“及时”。只采用 @2 已核实的回访得分。
async function recoveredSkip(db: Db, paperId: FactId, attemptId: FactId, revision: number, derive: ExamPacingDeriver) {
  const host = studioHost(db);
  const assessment = (tx: ReadTransaction): Parameters<typeof openWorkbookExamTimeValueBundle>[3] =>
    (release, ref, epochs) => readWorkbookAssessment(tx, release, ref, epochs);
  const bundle = await host.snapshot(tx => openWorkbookExamTimeValueBundle(tx, paperId, attemptId, assessment(tx)));
  if (!bundle || bundle.attemptRef.rev !== revision) return;
  const result = await derive(examTimeValueMethod, bundle.request);
  if (!('outcome' in result) || result.outcome.kind !== 'value') return;
  if (!await host.snapshot(tx => verifyWorkbookExamTimeValueBundle(tx, bundle, assessment(tx)))) return;
  const view = projectWorkbookExamTimeValue({ ...bundle, rawResult: result.outcome.value });
  const item = view.kind === 'observed' && view.items.find(row => row.state === 'recovered-skip');
  return item ? { position: item.position, summaryLabel: '先跳过，回头再做时拿到了分。' } : undefined;
}

export async function savePacingReminder(
  db: Db, hooks: CommandHooks, paperId: FactId, input: Record<string, unknown>,
  review: () => Promise<ExamPacingReview>, derive?: ExamPacingDeriver,
) {
  const attemptId = parseUlid(input.attemptId, '配速提醒缺少作答依据。');
  const revision = input.attemptRev;
  if (!isPositiveInt(revision)) throw new RequestError(400, '缺少作答版本。');
  const token = commandId(stableId('save-pacing-reminder', paperId, endpointRequestId(input)));
  const id = reminderId(paperId, token);
  const host = studioHost(db);
  const readBasis = () => host.snapshot(async tx => {
    const read = storageRead(tx);
    const { submitted } = await loadWorkbookAttempt(read, paperId, attemptId, '找不到这次作答。');
    return {
      rev: submitted.ref.rev,
      hasResearch: grantsPurpose(submitted.purpose, workbookResearchPurpose),
      basis: await gradingBasis(tx, read, submitted),
    };
  });
  const resolvePositive = async (targetRev: number) => {
    const result = await review();
    if (result.status !== 'ready') return undefined;
    return result.positiveStrategyExamples.find(row => row.attemptId === attemptId && row.attemptRev === targetRev)
      ?? (derive ? await recoveredSkip(db, paperId, attemptId, targetRev, derive) : undefined);
  };
  let snapshot = await readBasis();
  let positive = await resolvePositive(revision);
  const modules = await Promise.all([studioModule('learner'), studioModule('activity')]);
  const saveAttempt = async (
    targetRev: number, basis: string | null | undefined,
    candidate: NonNullable<typeof positive> | undefined, allowGrant: boolean,
  ) => host.lockedTx(async tx => {
    const read = storageRead(tx);
    let { submitted } = await loadWorkbookAttempt(read, paperId, attemptId, '找不到这次作答。');
    const saved = await readPacingReminder(tx, read, paperId, false);
    if (saved?.id === id && saved.attemptId === attemptId) return { kind: 'done' as const, body: { ...saved, undo_token: token } };
    if (saved || await readRecordedCommand(tx, token)) throw changed();
    if (!candidate || submitted.ref.rev !== targetRev) throw changed();
    if (basis === undefined || basis !== await gradingBasis(tx, read, submitted)) throw changed();
    const send = host.boundHandler(modules, hooks, tx);
    if (!grantsPurpose(submitted.purpose, workbookResearchPurpose)) {
      if (!allowGrant) throw changed();
      if (input.allowResearch !== true) throw new RequestError(403, '请先确认允许这次作答用于后台教研。');
      await send({
        id: grantId(token), purpose: 'storage', type: setWorkbookResearchUse,
        input: { paperId, attemptId, revision: targetRev, allowed: true },
      });
      submitted = await read.fact(attemptId, { mode: 'following' });
      const postGrantBasis = await gradingBasis(tx, read, submitted);
      if (postGrantBasis === undefined) throw changed();
      if (postGrantBasis !== basis) return { kind: 'reverify' as const, rev: submitted.ref.rev, basis: postGrantBasis };
    }
    const data = buildPacingReminderPlaybook(paperId, candidate, {
      id: attemptId, rev: submitted.ref.rev, accessEpoch: submitted.accessEpoch,
    });
    const receipt = await send({
      id: token, purpose: 'storage', type: proposePlaybookCommand, input: { id, data, gradingBasis: basis },
    });
    const ref = receipt.wrote.find(row => row.id === id);
    if (receipt.state !== 'done' || !ref) throw changed();
    return { kind: 'done' as const, body: { id, rev: ref.rev, line: data.action_how[0], undo_token: token } };
  });
  const initial = positive;
  const first = await saveAttempt(revision, snapshot.basis, positive, true);
  if (first.kind === 'done') return first.body;
  try {
    positive = await resolvePositive(first.rev);
    snapshot = await readBasis();
    const sameClaim = positive && initial &&
      positive.position === initial.position && positive.summaryLabel === initial.summaryLabel;
    if (!sameClaim || snapshot.rev !== first.rev || snapshot.basis !== first.basis) throw changed();
    const second = await saveAttempt(first.rev, snapshot.basis, positive, false);
    if (second.kind !== 'done') throw changed();
    return second.body;
  } catch (error) {
    const grant = grantId(token);
    await undoCommand(db, {
      learner: studioLearner, actor: 'learner', hooks, commandId: grant,
      requestId: stableId('undo-pacing-grant-reverify', grant),
    }).catch(() => undefined);
    throw error;
  }
}

export async function undoPacingReminder(db: Db, hooks: CommandHooks, paperId: FactId, input: Record<string, unknown>) {
  const token = commandId(parseUlid(input.undo_token, '撤回凭据无效。'));
  const id = reminderId(paperId, token);
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const record = await readRecordedCommand(tx, token);
    const envelope = record?.input as { input?: { id?: string } } | undefined;
    if (record?.type !== proposePlaybookCommand || envelope?.input?.id !== id) {
      throw new RequestError(404, '找不到可撤回的配速提醒。');
    }
    const undo = (command: typeof token) => undoCommand(host.boundDb(tx), {
      learner: studioLearner, actor: 'learner', hooks, commandId: command, requestId: stableId('undo-pacing-reminder', command),
    });
    await undo(token);
    const grant = grantId(token);
    if ((await readRecordedCommand(tx, grant))?.type === setWorkbookResearchUse) await undo(grant);
    return { status: 'undone', id };
  }).catch((error: unknown) => {
    throw mapKernelError(error, { revision_conflict: changed });
  });
}
