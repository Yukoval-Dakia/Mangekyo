import { schedule_agent_job } from './schedule-agent-job.ts';
import {
  createCommandReadContext, type CommandHooks, type DbTransaction, type FactId, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import cognitiveRebuttal from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { readSavedWorkbookAssessment, readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { currentResearchSettings, researchReader, whenAvailable } from '../knowledge/research-settings.ts';

export const facultyWakeSlot = 'companion.facultyWake';
export const facultyEvents = {
  connector: 'connector.delta', attempt: 'workbook.attempt', assessed: 'on_attempt_assessed',
  material: 'intake.authorized', rebuttal: 'cognition.rebuttal', settings: 'settings',
} as const;
export type FacultyAttemptEventKind = typeof facultyEvents.attempt | typeof facultyEvents.assessed;

export async function enqueueFacultyWake(
  tx: DbTransaction, tick: Tick, event: typeof facultyEvents[keyof typeof facultyEvents], id: FactId,
) {
  await schedule_agent_job.wake(tx, tick, { slotType: facultyWakeSlot, slotKey: `${event}:${id}`, deriver: 'studio/faculty-wake-v1' });
}

export async function readFacultyAttempt(
  tx: ReadTransaction, id: FactId, kind: FacultyAttemptEventKind = facultyEvents.attempt,
) {
  const fact = await whenAvailable(() => researchReader(tx).fact(id, { mode: 'following' }));
  if (fact?.type !== workbookAttemptType || !fact.purpose.includes(researchPurpose)) return;
  const attempt = workbookAttempt(fact.value);
  const { paper } = attempt;
  let feedback = attempt.feedback;
  let pendingBank: Set<string> | undefined;
  if (kind === facultyEvents.assessed) {
    if (!paper.assessmentRelease || !paper.questions.some(q => q.kind === 'bank')) return;
    let formalResult;
    const direct = await readWorkbookAssessment(tx, paper.assessmentRelease, fact.ref).catch(() => undefined);
    if (direct && 'result' in direct && direct.result) {
      formalResult = direct.result;
    } else {
      const paperFact = await whenAvailable(() =>
        createCommandReadContext(tx, storagePurpose).fact(paper.assessmentRelease!.releaseRef.id, { mode: 'following' }),
      );
      const saved = paperFact
        ? await readSavedWorkbookAssessment(tx, paper.assessmentRelease.releaseRef, fact, paperFact).catch(() => undefined)
        : undefined;
      formalResult = saved?.result;
    }
    if (!formalResult) return;
    pendingBank = new Set(attempt.feedback.filter(item => item.result === 'pending').map(item => item.questionId));
    feedback = workbookAttemptView(fact.ref.id, attempt, [], formalResult).feedback;
  }
  const wrong = new Set(feedback.filter(item =>
    (item.result === 'incorrect' || item.result === 'partial') && (!pendingBank || pendingBank.has(item.questionId)),
  ).map(item => item.questionId));
  const mistakes = paper.questions.filter(q => wrong.has(q.id)).map(q => q.prompt);
  return {
    kind, summary: [paper.title, ...paper.questions.map(q => q.prompt)].join(' '),
    ...(mistakes.length && { mistakes: [paper.title, ...mistakes].join(' ') }),
  };
}

const factWakeKinds: ReadonlyMap<string, Exclude<typeof facultyEvents[keyof typeof facultyEvents], 'settings'>> = new Map([
  [workbookAttemptType, facultyEvents.attempt],
  [captureSourceType, facultyEvents.connector],
  [intakeFactType, facultyEvents.material],
  [cognitiveRebuttal.type, facultyEvents.rebuttal],
] as const);

export const enqueueFacultyFactWakes: NonNullable<CommandHooks['onFactsChanged']> = async (tx, tick, changes) => {
  if (!changes.some(change => factWakeKinds.has(change.factType))) return;
  if (!(await currentResearchSettings(tx))?.enabled || (await readCarePauseStatus(tx)).active) return;
  for (const change of changes) {
    const kind = factWakeKinds.get(change.factType);
    if (!kind || (change.kind !== 'create' && change.kind !== 'revise' && change.kind !== 'set_purpose')) continue;
    if (kind === facultyEvents.material && change.kind === 'revise') continue;
    if (await readFacultyWakeEvent(tx, kind, change.ref.id)) await enqueueFacultyWake(tx, tick, kind, change.ref.id);
  }
};

export async function readFacultyWakeEvent(tx: ReadTransaction, kind: string, id: FactId) {
  const held = await listMemoryHolds(tx);
  if (held.has(id)) return;
  if (kind === facultyEvents.attempt || kind === facultyEvents.assessed) {
    const event = await readFacultyAttempt(tx, id, kind);
    return event && { ...event, kind };
  }
  const fact = await whenAvailable(() => researchReader(tx).fact(id, { mode: 'following' }));
  if (!fact) return;
  if (kind === facultyEvents.connector && fact.type === captureSourceType && isExternalSourceData(fact.value)) {
    const envelope = sourceEnvelope(fact.value);
    return { kind, summary: [envelope.connectorId, envelope.unit.title].filter(Boolean).join(' ') };
  }
  if (kind === facultyEvents.material && fact.type === intakeFactType && !held.has(intakeDocument(fact.value).materialId))
    return { kind, summary: '' };
  if (kind === facultyEvents.rebuttal && fact.type === cognitiveRebuttal.type) {
    const rebuttal = cognitiveRebuttal.schema.parse(fact.value);
    if (held.has(rebuttal.conceptId) || (rebuttal.targetSubmissionId && held.has(rebuttal.targetSubmissionId))) return;
    return { kind, summary: '' };
  }
  return undefined;
}
