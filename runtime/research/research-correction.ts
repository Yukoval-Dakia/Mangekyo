import { createCommandReadContext, type Db, type DbTransaction, type FactId, type ReadTransaction, type Tick } from '../../kernel/src/host-api.ts';
import { cancelWork, readReadyWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { completeTodo, deferDispatchedTodo, emitTodo, readTodo, type TodoDeferral, type TodoSpec } from '../../kernel/src/work/todos.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { posttestIssuanceType } from '../../modules/activity/retention-posttest.ts';
import { memoWorkbookFacts } from '../../modules/activity/workbook-context-read.ts';
import { openWorkbookCorrectionTarget, recordWorkbookCorrection, workbookCorrection, workbookCorrectionType } from '../../modules/activity/workbook-correction.ts';
import { readRecordedCorrectionHost, unavailableVariantPoolReason } from '../../modules/companion/research-triage-engine.ts';
import { correctionRetestDue, scheduleCorrectionRetest, type RecordedCorrection } from '../../modules/learner/correction-check.ts';
import { studioHost, teachingRead } from '../host-core/identity.ts';
import { whenAvailable } from './research-sources.ts';

type NotDispatched = 'coverage_unknown' | 'no_unexposed_variant';
type ScheduledCorrection = { correction: RecordedCorrection; through: string };

export const correctionRetestDeriver = 'studio/correction-retest-v1';
export type CorrectionRetestAuthority = {
  probe(tx: ReadTransaction, input: ScheduledCorrection): Promise<'ready' | NotDispatched>;
  issue(tx: DbTransaction, input: ScheduledCorrection): Promise<{ issuanceId: FactId } | NotDispatched>;
};

const readCorrection = (tx: ReadTransaction, id: FactId) => readRecordedCorrectionHost<RecordedCorrection>(tx, id, {
  workbookCorrectionType,
  recordWorkbookCorrection,
  parseCorrection: workbookCorrection,
  openCorrectionTarget: (read, c) => openWorkbookCorrectionTarget(read, c as Parameters<typeof openWorkbookCorrectionTarget>[1]),
  memoFacts: memoWorkbookFacts,
  whenAvailable,
});

const dueCorrection = async (tx: ReadTransaction, spec: TodoSpec, settingsRevision: number, now: number) => {
  const basis = await readCorrection(tx, spec.sourceFactRev.id);
  return basis && (await correctionRetestDue(basis.reopen, basis.recorded, spec, settingsRevision, now))
    ? { correction: basis.recorded, through: new Date(spec.expiresAtMs).toISOString() }
    : null;
};

const deferred = (reason: NotDispatched, now: number): TodoDeferral =>
  ({ status: 'not_dispatched', reason, retryAtMs: now + 60_000 });

export async function registerCorrectionRetest(
  tx: DbTransaction,
  tick: Tick,
  id: FactId,
  settingsRevision: number,
  settingsFactId: FactId,
) {
  const basis = await readCorrection(tx, id);
  const now = Date.now();
  if (!basis) return null;
  const plan = await scheduleCorrectionRetest(basis.reopen, basis.recorded, settingsRevision, now);
  return plan && emitTodo(tx, tick, plan.todo, now, async () => false, {
    deriver: correctionRetestDeriver,
    erasureBasis: basis.erasureBasis,
    settingsFactId,
  });
}

export async function eligibleCorrectionRetest(
  tx: ReadTransaction,
  spec: TodoSpec,
  settingsRevision: number,
  now: number,
  authority?: CorrectionRetestAuthority,
) {
  const input = await dueCorrection(tx, spec, settingsRevision, now);
  if (!input) return false;
  const outcome = authority
    ? await authority.probe(tx, input)
    : await unavailableVariantPoolReason(tx, input.correction.originalQuestion, teachingRead, whenAvailable);
  return outcome === 'ready' ? true : deferred(outcome, now);
}

export function executeCorrectionRetest(
  db: Db,
  ref: WorkRef,
  todoId: FactId,
  settingsCurrent: (tx: ReadTransaction, revision: number) => Promise<boolean>,
  authority?: CorrectionRetestAuthority,
) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    if ((await readReadyWork(tx, ref))?.deriver !== correctionRetestDeriver) return;
    const todo = await readTodo(tx, todoId);
    if (todo?.state !== 'dispatched') return;
    const now = Date.now();
    const { spec } = todo;
    const input = (await settingsCurrent(tx, spec.settingsRevision)) && (await dueCorrection(tx, spec, spec.settingsRevision, now));
    if (!input) {
      await cancelWork(host.boundDb(tx), ref);
      return;
    }
    const result = (await authority?.issue(tx, input)) ?? 'coverage_unknown';
    if (typeof result === 'string') {
      await tx.withLearnerWrite(() => deferDispatchedTodo(tx, ref, todo, deferred(result, now), now));
    } else if (
      (await createCommandReadContext(tx, storagePurpose).fact(result.issuanceId, { mode: 'following' })).type !== posttestIssuanceType ||
      Date.now() >= spec.expiresAtMs ||
      !(await tx.withLearnerWrite(tick => completeTodo(tx, tick, ref, todo, result.issuanceId)))
    ) {
      throw new Error('订正后测发放已失效。');
    }
  });
}
