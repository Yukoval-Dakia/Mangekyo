import {
  createPropagationHooks, derivationId, isFactUnavailable, revalidateManifest, stableId, storeSettledValue,
  type DbTransaction, type FactId, type GatherContext, type GatherInput, type Json,
} from '@mangekyo/kernel';
import type { IntakeQuestionCard } from '@mangekyo/module-capture/facts/intake-question-cards';
import deriver from './derivers/captured-paper-grade.ts';

const hooks = createPropagationHooks([]);

export function createCapturedPaperGradeHost(options: {
  lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  purpose: string;
  gather: (gather: (ctx: GatherContext) => ReturnType<typeof deriver.gather>) => Promise<{
    manifest: Parameters<typeof revalidateManifest>[1];
    plan: GatherInput<Json> | { kind: 'waiting' };
  }>;
}) {
  const { lockedTx, purpose } = options;
  return async (documentId: FactId, expectedRev: number) => {
    try {
      const gathered = await options.gather(ctx => deriver.gather(ctx, { documentId }));
      if (gathered.plan.kind !== 'input') return;
      const result = await deriver.derive(gathered.plan.data as Parameters<typeof deriver.derive>[0]);
      if (result.kind !== 'value' || result.value.intake.rev !== expectedRev ||
          (!result.value.items.length && !result.value.references.length)) return;
      const { manifest } = gathered;
      const inputs = manifest.inputs.map(input => JSON.stringify(input)).sort();
      const basis = stableId(deriver.name, deriver.version, purpose, documentId, ...inputs);
      return await lockedTx(async tx => {
        const valid = await revalidateManifest(tx, manifest);
        if (valid.kind !== 'valid' || valid.freshness !== 'current') return;
        const current = (await tx.query<{ id: string; basis: string | null }>(
          `SELECT d.id, d.scope_keys->>'basis' AS basis FROM slot_state s JOIN derivations d
           ON (d.learner_id,d.id)=(s.learner_id,s.current_id) WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3`,
          [tx.learner, deriver.slot, documentId])).rows[0];
        if (current?.basis === basis) return result.value;
        await tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
          kind: 'publish', previous: current ? derivationId(current.id) : null,
          slotType: deriver.slot, key: documentId, id: derivationId(stableId(basis, tick)), deriver: deriver.name,
          scope: { documentId, basis },
          manifest, value: result,
        }, hooks));
        return result.value;
      });
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
      return undefined;
    }
  };
}

function cardsWithCapturedGrades<T extends { questionCards: readonly IntakeQuestionCard[] }>(
  view: T, grades: Awaited<ReturnType<ReturnType<typeof createCapturedPaperGradeHost>>>,
): T {
  if (!grades) return view;
  const byDraft = new Map(grades.items.map(grade => [grade.draftId, grade]));
  const references = new Map(grades.references.map(reference => [reference.draftId, reference.rev]));
  return { ...view, questionCards: view.questionCards.map(card => {
    const grade = byDraft.get(card.draftId);
    const referenceRev = references.get(card.draftId);
    return { ...card, ...(referenceRev === undefined ? {} : { referenceRev }),
      ...(grade === undefined ? {} : { historicalGrade: { verdict: grade.verdict, basis: grade.basis },
        defaultSelected: grade.verdict === 'incorrect' }) };
  }) };
}

export async function gradeIntakeView<T extends { questionCards: readonly IntakeQuestionCard[] }>(
  load: Promise<T>, grade: (view: T) => ReturnType<ReturnType<typeof createCapturedPaperGradeHost>>,
): Promise<T> {
  const view = await load;
  try { return cardsWithCapturedGrades(view, await grade(view)); }
  catch {
    console.error('拍卷判分暂不可用，请重新打开题卡。');
    return view;
  }
}
