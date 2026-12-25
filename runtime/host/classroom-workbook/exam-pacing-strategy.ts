import { undoLearnerCommand } from '../core/decisions.ts';
import {
  commandId, factId, mapKernelError, readFactCommandBirth, readRecordedCommand,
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
  buildPacingReminderPlaybook, pacingOpeningLine, pacingReminderScope, projectPacingReminder,
} from '@mangekyo/module-learner/views/exam-pacing-reminder';
import { readWorkbookAppealGrades, workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { playbookType, proposePlaybookCommand } from '@mangekyo/module-learner/views/playbook';
import type { ExamPacingReview } from '@mangekyo/module-plan/views/exam-pacing-and-reentry';
import { localDay } from '@mangekyo/module-plan/views/validation';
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
async function gradingBasis(
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, source: FactSnapshot, includeAppeals = true,
) {
  const { paper, paperId } = workbookAttempt(source.value);
  const release = paper.assessmentRelease;
  if (!release) return null;
  const formal = await readWorkbookAssessment(tx, release, source.ref, { submissionEpoch: source.accessEpoch });
  if (formal.state !== 'complete' || !formal.derivationId) return undefined;
  const grades = includeAppeals ? await readWorkbookAppealGrades(read, paperId, source.ref, paper.questions) : undefined;
  return stableId('pacing-grades', formal.derivationId, ...(grades ? gradeRefsOf(grades) : []));
}

export async function readPacingReminder(
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, paperId: FactId, includeOtherPapers: boolean, zone?: string | null,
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
      const { witness } = entry;
      const source = await openFact(read, witness.id);
      if (source?.type !== workbookAttemptType || !grantsPurpose(source.purpose, workbookResearchPurpose)) continue;
      if (source.ref.rev !== witness.rev || source.accessEpoch !== witness.accessEpoch) continue;
      const attempt = workbookAttempt(source.value);
      if (attempt.paperId !== entry.paperId || attempt.focusIds || !attempt.paper.assessmentRelease) continue;
      const origin = factId(entry.paperId);
      if (origin !== paperId && await readPracticeCustody(read, await practiceCustodyId(origin))) continue;
      try {
        if (!await openFrozenPaperAndSources(tx, read, origin, (attempt.paperRev ?? 1) as Revision, attempt.paper)) continue;
      } catch (error) {
        if (isWorkbookUnavailable(error)) continue;
        throw error;
      }
      const birth = await readFactCommandBirth(tx, fact.ref.id, { rev: 1, commandTypes: [proposePlaybookCommand] });
      const envelope = birth?.commandInput as { input?: { gradingBasis?: string; recoveredSkip?: boolean } } | undefined;
      const expected = envelope?.input?.gradingBasis;
      if (!expected || expected !== await gradingBasis(tx, read, source)) continue;
      const day = zone ? localDay(attempt.submittedAt, zone) : undefined;
      const line = pacingOpeningLine(day, envelope?.input?.recoveredSkip === true);
      return { id: fact.ref.id, rev: fact.ref.rev, line, attemptId: witness.id, paperId: entry.paperId };
    }
  }
  return undefined;
}

// 没有逐题预计用时时，@1 无法断言“及时”。只采用 @2 已核实的回访得分。
async function recoveredSkip(
  db: Db, paperId: FactId, attemptId: FactId, revision: number, derive: ExamPacingDeriver, includeAppeals: boolean,
) {
  const host = studioHost(db);
  const maySend = includeAppeals ? undefined : (fact: FactSnapshot) => fact.type !== workbookAppealGradeType;
  const assessment = (tx: ReadTransaction): Parameters<typeof openWorkbookExamTimeValueBundle>[3] =>
    (release, ref, epochs) => readWorkbookAssessment(tx, release, ref, epochs);
  const bundle = await host.snapshot(tx =>
    openWorkbookExamTimeValueBundle(tx, paperId, attemptId, assessment(tx), maySend ? { maySend } : {}),
  );
  if (!bundle || bundle.attemptRef.rev !== revision) return;
  const result = await derive(examTimeValueMethod, bundle.request);
  if (!('outcome' in result) || result.outcome.kind !== 'value') return;
  if (!await host.snapshot(tx => verifyWorkbookExamTimeValueBundle(tx, bundle, assessment(tx), maySend))) return;
  const view = projectWorkbookExamTimeValue({ ...bundle, rawResult: result.outcome.value });
  const item = view.kind === 'observed' && view.items.find(row => row.state === 'recovered-skip');
  return item ? { position: item.position, summaryLabel: '先跳过，回头再做时拿到了分。' } : undefined;
}

export async function savePacingReminder(
  db: Db, hooks: CommandHooks, paperId: FactId, input: Record<string, unknown>,
  review: () => Promise<ExamPacingReview>, derive?: ExamPacingDeriver,
) {
  const attemptId = parseUlid(input.attemptId, '配速提醒缺少作答依据。', 'attemptId');
  const revision = input.attemptRev;
  if (!isPositiveInt(revision)) throw new RequestError(400, '缺少作答版本。');
  const token = commandId(stableId('save-pacing-reminder', paperId, endpointRequestId(input)));
  const id = reminderId(paperId, token);
  const host = studioHost(db);
  const snapshot = await host.snapshot(async tx => {
    const read = storageRead(tx);
    const { submitted } = await loadWorkbookAttempt(read, paperId, attemptId, '找不到这次作答。');
    const hasResearch = grantsPurpose(submitted.purpose, workbookResearchPurpose);
    const basis = await gradingBasis(tx, read, submitted);
    const postGrantBasis = hasResearch ? basis : await gradingBasis(tx, read, submitted, false);
    return { hasResearch, basis, postGrantBasis };
  });
  const result = await review();
  const formalProcess = result.formalProcesses?.some(ref => ref.id === attemptId && ref.rev === revision);
  const positive = result.positiveStrategyExamples.find(row => row.attemptId === attemptId && row.attemptRev === revision)
    ?? (formalProcess && derive
      ? await recoveredSkip(db, paperId, attemptId, revision, derive, snapshot.hasResearch) : undefined);
  const modules = await Promise.all([studioModule('learner'), studioModule('activity')]);
  return host.lockedTx(async tx => {
    const read = storageRead(tx);
    let { submitted } = await loadWorkbookAttempt(read, paperId, attemptId, '找不到这次作答。');
    const saved = await readPacingReminder(tx, read, paperId, false);
    if (saved?.id === id && saved.attemptId === attemptId) return { ...saved, undo_token: token };
    if (saved || await readRecordedCommand(tx, token)) throw changed();
    const hasResearch = grantsPurpose(submitted.purpose, workbookResearchPurpose);
    if (!positive || submitted.ref.rev !== revision || hasResearch !== snapshot.hasResearch) throw changed();
    if (!snapshot.basis || snapshot.basis !== await gradingBasis(tx, read, submitted)) throw changed();
    const send = host.boundHandler(modules, hooks, tx);
    let storedBasis = snapshot.basis;
    if (!hasResearch) {
      if (input.allowResearch !== true) throw new RequestError(403, '请先确认允许这次作答用于后台教研。');
      await send({
        id: grantId(token), purpose: 'storage', type: setWorkbookResearchUse,
        input: { paperId, attemptId, revision, allowed: true },
      });
      submitted = await read.fact(attemptId, { mode: 'following' });
      const nextBasis = await gradingBasis(tx, read, submitted);
      if (!nextBasis || nextBasis !== snapshot.postGrantBasis) throw changed();
      storedBasis = nextBasis;
    }
    const data = buildPacingReminderPlaybook(paperId, positive, {
      id: attemptId, rev: submitted.ref.rev, accessEpoch: submitted.accessEpoch,
    });
    const receipt = await send({
      id: token, purpose: 'storage', type: proposePlaybookCommand,
      input: { id, data, gradingBasis: storedBasis, recoveredSkip: !('laterCreditCount' in positive) },
    });
    const ref = receipt.wrote.find(row => row.id === id);
    if (receipt.state !== 'done' || !ref) throw changed();
    return { id, rev: ref.rev, line: data.action_how[0], undo_token: token };
  });
}

export async function undoPacingReminder(db: Db, hooks: CommandHooks, paperId: FactId, input: Record<string, unknown>) {
  const token = commandId(parseUlid(input.undo_token, '没能确认要撤回的改动，请刷新后重试。', 'undo_token'));
  const id = reminderId(paperId, token);
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const record = await readRecordedCommand(tx, token);
    const envelope = record?.input as { input?: { id?: string } } | undefined;
    if (record?.type !== proposePlaybookCommand || envelope?.input?.id !== id) {
      throw new RequestError(404, '找不到可撤回的配速提醒。');
    }
    const undo = (command: typeof token) => undoLearnerCommand(host.boundDb(tx), command, ['undo-pacing-reminder'], { hooks });
    await undo(token);
    const grant = grantId(token);
    if ((await readRecordedCommand(tx, grant))?.type === setWorkbookResearchUse) await undo(grant);
    return { status: 'undone', id };
  }).catch((error: unknown) => {
    throw mapKernelError(error, { revision_conflict: changed });
  });
}
