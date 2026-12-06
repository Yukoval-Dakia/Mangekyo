import { applyFactWrites } from '../../../kernel/src/commands/writes.ts';
import {
  commandId, createCommandReadContext, factId, readAvailable, stableId,
  type Db, type DbTransaction, type FactId, type Json, type ReadTransaction, type Tick,
} from '../../../kernel/src/host-api.ts';
import { cancelWork, readReadyWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import { completeTodo, deferDispatchedTodo, emitTodo, readTodo, type TodoDeferral, type TodoSpec } from '../../../kernel/src/work/todos.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import { memoWorkbookFacts } from '../../../modules/activity/workbook-context-read.ts';
import { openWorkbookCorrectionTarget, recordWorkbookCorrection, workbookCorrection, workbookCorrectionType } from '../../../modules/activity/workbook-correction.ts';
import { readRecordedCorrectionHost, unavailableVariantPoolReason } from './research-triage-engine.ts';
import { correctionRetestDue, scheduleCorrectionRetest, type RecordedCorrection } from '../../../modules/learner/correction-check.ts';
import { studioHost, teachingRead } from '../core/identity.ts';
import { factExists, listLiveFacts } from './research-shared.ts';
import { whenAvailable } from './research-sources.ts';

type NotDispatched = 'coverage_unknown' | 'no_unexposed_variant';
type ScheduledCorrection = { correction: RecordedCorrection; through: string };
export const correctionRetestDeriver = 'studio/correction-retest-v1';
export type CorrectionRetestAuthority = {
  probe(tx: ReadTransaction, input: ScheduledCorrection): Promise<'ready' | NotDispatched>;
  issue(tx: DbTransaction, input: ScheduledCorrection): Promise<{ issuanceId: FactId } | NotDispatched>;
};

async function findUnexposedNumbersVariant(tx: ReadTransaction, originalQuestionId: FactId): Promise<{ readonly variantId: FactId; readonly edgeId: FactId } | null> {
  const matching = (await listLiveFacts(tx, { types: ['content.knowledgeEdge'], purpose: 'teaching', jsonField: ['kind', 'variant_of'], order: 'created_desc' }))
    .flatMap(({ id: edgeId, value }) => {
      const d = value as { from?: { sourceUse?: { id?: string } }; to?: { sourceUse?: { id?: string } }; variant?: { relation?: string; spoilsNext?: string } } | null;
      if (d?.variant?.relation !== 'numbers_only' || (d.variant.spoilsNext ?? 'none') !== 'none') return [];
      const fromId = d.from?.sourceUse?.id;
      const toId = d.to?.sourceUse?.id;
      const candidateId = fromId === originalQuestionId ? toId : toId === originalQuestionId ? fromId : undefined;
      return candidateId && candidateId !== originalQuestionId ? [{ edgeId, candidateId }] : [];
    }).slice(0, 12);
  if (!matching.length) return null;
  const exposed = new Set((await listLiveFacts(tx, { types: [posttestIssuanceType] }))
    .map(r => (r.value as { questionId?: string; variantQuestion?: { id?: string } } | null))
    .flatMap(d => (typeof (d?.questionId ?? d?.variantQuestion?.id) === 'string' ? [String(d?.questionId ?? d?.variantQuestion?.id)] : [])));
  const read = teachingRead(tx);
  for (const { edgeId, candidateId } of matching) {
    if (!exposed.has(candidateId) && await readAvailable(() => read.fact(factId(candidateId), { mode: 'following' }))) {
      return { variantId: factId(candidateId), edgeId };
    }
  }
  return null;
}

export function createDefaultCorrectionAuthority(): CorrectionRetestAuthority {
  return {
    probe: async (tx, input) => (await findUnexposedNumbersVariant(tx, input.correction.originalQuestion.id)) ? 'ready' : 'no_unexposed_variant',
    async issue(tx, input) {
      const found = await findUnexposedNumbersVariant(tx, input.correction.originalQuestion.id);
      if (!found) return 'no_unexposed_variant';
      const issuanceId = factId(stableId('correction-posttest', input.correction.source.id, String(input.correction.source.rev), found.variantId));
      if (!await factExists(tx, issuanceId)) {
        await tx.withLearnerWrite(tick => applyFactWrites(
          tx, tick,
          [{
            kind: 'create', id: issuanceId, factType: posttestIssuanceType, purpose: [storagePurpose, 'teaching', 'background-research'],
            data: { kind: 'correction_retest', questionId: found.variantId, edgeId: found.edgeId, originalQuestionId: input.correction.originalQuestion.id, correctionSourceId: input.correction.source.id, through: input.through } as Json,
          }],
          { actor: 'companion', purpose: 'background-research', commandId: commandId(stableId('issue-correction-posttest', issuanceId)) },
          type => ({ type, schema: { parse: (v: Json) => v } }),
        ));
      }
      return { issuanceId };
    },
  };
}

const readCorrection = (tx: ReadTransaction, id: FactId) => readRecordedCorrectionHost<RecordedCorrection>(tx, id, {
  workbookCorrectionType, recordWorkbookCorrection, parseCorrection: workbookCorrection,
  openCorrectionTarget: (read, c) => openWorkbookCorrectionTarget(read, c as Parameters<typeof openWorkbookCorrectionTarget>[1]),
  memoFacts: memoWorkbookFacts, whenAvailable,
});

const dueCorrection = async (tx: ReadTransaction, spec: TodoSpec, settingsRevision: number, now: number) => {
  const basis = await readCorrection(tx, spec.sourceFactRev.id);
  return basis && (await correctionRetestDue(basis.reopen, basis.recorded, spec, settingsRevision, now))
    ? { correction: basis.recorded, through: new Date(spec.expiresAtMs).toISOString() } : null;
};

const deferred = (reason: NotDispatched, now: number): TodoDeferral => ({ status: 'not_dispatched', reason, retryAtMs: now + 60_000 });

export async function registerCorrectionRetest(tx: DbTransaction, tick: Tick, id: FactId, settingsRevision: number, settingsFactId: FactId) {
  const basis = await readCorrection(tx, id);
  const now = Date.now();
  const plan = basis && await scheduleCorrectionRetest(basis.reopen, basis.recorded, settingsRevision, now);
  return plan && emitTodo(tx, tick, plan.todo, now, async () => false, { deriver: correctionRetestDeriver, erasureBasis: basis.erasureBasis, settingsFactId });
}

export async function eligibleCorrectionRetest(
  tx: ReadTransaction, spec: TodoSpec, settingsRevision: number, now: number, authority?: CorrectionRetestAuthority,
) {
  const input = await dueCorrection(tx, spec, settingsRevision, now);
  if (!input) return false;
  const outcome = authority ? await authority.probe(tx, input) : await unavailableVariantPoolReason(tx, input.correction.originalQuestion, teachingRead, whenAvailable);
  return outcome === 'ready' ? true : deferred(outcome, now);
}

export function executeCorrectionRetest(
  db: Db, ref: WorkRef, todoId: FactId,
  settingsCurrent: (tx: ReadTransaction, revision: number) => Promise<boolean>,
  authority?: CorrectionRetestAuthority,
) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    if ((await readReadyWork(tx, ref))?.deriver !== correctionRetestDeriver) return;
    const todo = await readTodo(tx, todoId);
    if (todo?.state !== 'dispatched') return;
    const now = Date.now();
    const input = (await settingsCurrent(tx, todo.spec.settingsRevision)) && (await dueCorrection(tx, todo.spec, todo.spec.settingsRevision, now));
    if (!input) return void await cancelWork(host.boundDb(tx), ref);
    const result = (await authority?.issue(tx, input)) ?? 'coverage_unknown';
    if (typeof result === 'string') {
      await tx.withLearnerWrite(() => deferDispatchedTodo(tx, ref, todo, deferred(result, now), now));
    } else if (
      (await createCommandReadContext(tx, storagePurpose).fact(result.issuanceId, { mode: 'following' })).type !== posttestIssuanceType ||
      Date.now() >= todo.spec.expiresAtMs ||
      !(await tx.withLearnerWrite(tick => completeTodo(tx, tick, ref, todo, result.issuanceId)))
    ) {
      throw new Error('订正后测发放已失效。');
    }
  });
}
