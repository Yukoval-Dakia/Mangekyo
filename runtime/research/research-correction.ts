import { applyFactWrites } from '../../kernel/src/commands/writes.ts';
import { commandId, createCommandReadContext, factId, stableId, type Db, type DbTransaction, type FactId, type Json, type ReadTransaction, type Tick } from '../../kernel/src/host-api.ts';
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

async function findUnexposedNumbersVariant(
  tx: ReadTransaction,
  originalQuestionId: FactId,
): Promise<{ readonly variantId: FactId; readonly edgeId: FactId } | null> {
  const { rows } = await tx.query<{ edge_id: string; from_id: string; to_id: string }>(
    `SELECT f.id AS edge_id,
            r.data->'from'->'sourceUse'->>'id' AS from_id,
            r.data->'to'->'sourceUse'->>'id' AS to_id
     FROM facts f
     JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
     WHERE f.learner_id = $1 AND f.type = 'content.knowledgeEdge' AND f.retracted_rev IS NULL
       AND f.purpose && ARRAY['teaching','all']
       AND r.data->>'kind' = 'variant_of'
       AND r.data->'variant'->>'relation' = 'numbers_only'
       AND COALESCE(r.data->'variant'->>'spoilsNext', 'none') = 'none'
       AND (r.data->'from'->'sourceUse'->>'id' = $2 OR r.data->'to'->'sourceUse'->>'id' = $2)
     ORDER BY f.created_tick DESC, f.id ASC
     LIMIT 12`,
    [tx.learner, originalQuestionId],
  );
  if (!rows.length) return null;
  const candidateIds = rows.map(row => (row.from_id === originalQuestionId ? row.to_id : row.from_id)).filter(Boolean);
  if (!candidateIds.length) return null;
  const { rows: exposedRows } = await tx.query<{ qid: string }>(
    `SELECT DISTINCT COALESCE(r.data->>'questionId', r.data->'variantQuestion'->>'id') AS qid
     FROM facts f
     JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
     WHERE f.learner_id = $1 AND f.retracted_rev IS NULL AND f.type = $2`,
    [tx.learner, posttestIssuanceType],
  );
  const exposed = new Set(exposedRows.map(r => r.qid));
  for (const row of rows) {
    const candidateId = row.from_id === originalQuestionId ? row.to_id : row.from_id;
    if (!candidateId || candidateId === originalQuestionId || exposed.has(candidateId)) continue;
    const { rows: [valid] } = await tx.query<{ id: string }>(
      `SELECT id FROM facts WHERE learner_id=$1 AND id=$2 AND retracted_rev IS NULL AND purpose && ARRAY['teaching','all']`,
      [tx.learner, candidateId],
    );
    if (valid) return { variantId: factId(candidateId), edgeId: factId(row.edge_id) };
  }
  return null;
}

/** Default production CorrectionRetestAuthority backed by verified IQDB numbers_only variants. */
export function createDefaultCorrectionAuthority(): CorrectionRetestAuthority {
  return {
    async probe(tx, input) {
      const found = await findUnexposedNumbersVariant(tx, input.correction.originalQuestion.id);
      return found ? 'ready' : 'no_unexposed_variant';
    },
    async issue(tx, input) {
      const found = await findUnexposedNumbersVariant(tx, input.correction.originalQuestion.id);
      if (!found) return 'no_unexposed_variant';
      const issuanceId = factId(stableId('correction-posttest', input.correction.source.id, String(input.correction.source.rev), found.variantId));
      const existing = await tx.query<{ id: string }>('SELECT id FROM facts WHERE learner_id=$1 AND id=$2', [tx.learner, issuanceId]);
      if (!existing.rows.length) {
        const tick = await tx.withLearnerWrite(async t => {
          await applyFactWrites(
            tx,
            t,
            [{
              kind: 'create',
              id: issuanceId,
              factType: posttestIssuanceType,
              data: {
                kind: 'correction_retest',
                questionId: found.variantId,
                edgeId: found.edgeId,
                originalQuestionId: input.correction.originalQuestion.id,
                correctionSourceId: input.correction.source.id,
                through: input.through,
              } as Json,
              purpose: [storagePurpose, 'teaching', 'background-research'],
            }],
            { actor: 'companion', purpose: 'background-research', commandId: commandId(stableId('issue-correction-posttest', issuanceId)) },
            type => ({ type, schema: { parse: (v: Json) => v } }),
          );
          return t;
        });
        void tick;
      }
      return { issuanceId };
    },
  };
}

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
