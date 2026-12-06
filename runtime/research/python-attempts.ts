import { pythonAttemptsLimit, type PythonAttemptRow, type PythonAttemptsRead } from '../../executors/teaching/agent-tools.ts';
import { parsePythonAttemptSelection } from '../../executors/teaching/python-attempt-selection.ts';
import { factId, readAvailable, type EvidenceEventV1, type ReadTransaction, type Tick } from '../../kernel/src/index.ts';
import { workbookExamPacingEvent, workbookExamPacingItems } from '../../modules/activity/evidence-slice.ts';
import { readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { posttestSubmissionType, retentionPaperType } from '../../modules/activity/retention-posttest.ts';
import { currentWorkbookScore, workbookAttemptView } from '../../modules/activity/workbook-assessment-values.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { buildPythonAttemptsResult, checkPythonAttemptMeta, projectPythonAttemptRow } from '../../modules/learner/retention-slice.ts';
import { requireService, type StudioCrossDomainServices } from '../host-core/context.ts';
import { purposeReader } from '../host-core/identity.ts';
import type { SourceTrack, WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { isResearchUnavailable, trySync } from './research-shared.ts';
import { openControlledSubmission } from './retention-workbook.ts';
import { readWorkspaceAppealGrades } from './workspace-read.ts';

type ReleasedAssessmentOutcome = Parameters<typeof workbookExamPacingEvent>[3];
type AttemptIssueCode = Extract<PythonAttemptsRead, { ok: true }>['issues'][number]['code'];

export async function readPythonAttempts(tx: ReadTransaction, args: Record<string, unknown>, access: {
  maySend: WorkspaceSourceRecipient; known: (id: string) => boolean; track: SourceTrack;
  recordExam?: (event: EvidenceEventV1) => void; includeExamItems?: boolean; cutoff?: Tick; services?: StudioCrossDomainServices;
}): Promise<PythonAttemptsRead> {
  const scope = parsePythonAttemptSelection(args);
  if (!scope) {
    return { ok: false, code: 'invalid_args', field: 'attempts', message: `请传 1–${pythonAttemptsLimit} 个不重复的作答 refs（{id, rev?}）。只统计一份卷时可传 paper_id。` };
  }
  const { paperId: scopePaperId, attempts } = scope;
  const read = purposeReader(tx, access.maySend);
  const deniedCode = (id: string) => (access.known(id) ? ('access_revoked' as const) : ('not_found' as const));
  const open = async (id: string, types: readonly string[]) => {
    const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
    if (!fact) return { code: deniedCode(id) };
    return types.includes(fact.type) ? { fact } : { code: 'not_found' as const };
  };
  if (scopePaperId) {
    const paper = await open(scopePaperId, [workbookPaperType, retentionPaperType]);
    if ('code' in paper) return { ok: false, code: paper.code, field: 'paper_id', message: '请使用当前可读的试卷。' };
  }
  const openWorkbookQuestionSources = requireService(access.services, 'openWorkbookQuestionSources');
  const readReleasedAssessment = requireService(access.services, 'readReleasedAssessment');

  async function resolveAttempt(ref: (typeof attempts)[number]): Promise<{ row: PythonAttemptRow } | { code: AttemptIssueCode }> {
    const opened = await open(ref.id, [workbookAttemptType, posttestSubmissionType]);
    if ('code' in opened) return { code: opened.code };
    const attempt = trySync(() => workbookAttempt(opened.fact.value));
    if (!attempt) return { code: 'unknown' };
    const controlled = opened.fact.type === posttestSubmissionType;
    const metaError = checkPythonAttemptMeta(controlled, scopePaperId, attempt.paperId, ref.rev, opened.fact.ref.rev);
    if (metaError) return { code: metaError };
    const collected: Parameters<SourceTrack>[] = [];
    const sources = { maySend: access.maySend, track: (...fact: Parameters<SourceTrack>) => collected.push(fact) };
    let paperId = attempt.paperId;
    let formal: ReleasedAssessmentOutcome;
    let appeals: Awaited<ReturnType<typeof readWorkspaceAppealGrades>> | undefined;
    if (controlled) {
      const birth = await readActivitySubmissionBirth(tx, opened.fact.ref, posttestSubmissionType);
      if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return { code: 'unknown' };
      try {
        const { source } = await openControlledSubmission(tx, {
          async fact(id, opts) {
            const f = await read.fact(id, opts);
            sources.track(f, opts.mode);
            return f;
          },
        }, attempt, birth.tick);
        paperId = source.ref.id;
        if (scopePaperId && paperId !== scopePaperId) return { code: 'not_found' };
      } catch (error) {
        if (!isResearchUnavailable(error)) throw error;
        return { code: deniedCode(ref.id) };
      }
    } else {
      const frozen = await openWorkbookQuestionSources(tx, opened.fact, sources) as { paper: Parameters<typeof workbookExamPacingEvent>[2] } | undefined;
      if (!frozen) return { code: deniedCode(ref.id) };
      if (attempt.paper.assessmentRelease) formal = await readReleasedAssessment(tx, attempt, opened.fact, sources, access.cutoff) as ReleasedAssessmentOutcome;
      appeals = await readWorkspaceAppealGrades(tx, opened.fact, sources.maySend, sources.track, access.cutoff);
      access.recordExam?.(workbookExamPacingEvent(opened.fact.ref, attempt, frozen.paper, formal, appeals));
      if (access.includeExamItems && access.recordExam) {
        for (const item of workbookExamPacingItems(opened.fact.ref, attempt, frozen.paper, formal, appeals)) access.recordExam(item);
      }
    }
    for (const fact of collected) access.track(...fact);
    access.track(opened.fact, 'following');
    return {
      row: projectPythonAttemptRow({
        id: ref.id, paperId, submittedAt: attempt.submittedAt, controlled,
        feedback: workbookAttemptView(ref.id, attempt, [], formal?.result, appeals).feedback,
        effectiveDurationMs: attempt.effectiveDurationMs,
        formalScore: formal?.state === 'complete' ? currentWorkbookScore(attempt.paper, formal.result, formal.score, appeals) : null,
      }),
    };
  }

  const rows: PythonAttemptRow[] = [];
  const issues: Extract<PythonAttemptsRead, { ok: true }>['issues'] = [];
  for (const [index, ref] of scope.attempts.entries()) {
    const resolved = await resolveAttempt(ref);
    if ('row' in resolved) rows.push(resolved.row);
    else issues.push({ index, code: resolved.code });
  }
  return buildPythonAttemptsResult(rows, issues);
}
