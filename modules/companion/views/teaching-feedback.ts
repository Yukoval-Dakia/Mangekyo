import { listEffectReceipts, readEffectiveDerivation, type ReadTransaction } from '@mangekyo/kernel';

export async function readCurrentTeachingFeedback<Feedback>(tx: ReadTransaction, slotType: string, id: string) {
  const [deriv, receipts] = await Promise.all([
    readEffectiveDerivation(tx, { slotType, slotKey: id, requireCurrent: true }),
    listEffectReceipts(tx, { ownerKind: 'session', ownerId: id, labels: ['local:python_attempts'] }),
  ]);
  if (!deriv) return { rows: [] as { id: string; value: Feedback; manifest: unknown }[] };
  for (const e of receipts) {
    let parsed: unknown = e.result;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = null;
      }
    }
    if (!parsed || typeof parsed !== 'object' || String((parsed as Record<string, unknown>).pythonAttemptsProjection ?? '') !== '1') {
      return { rows: [] as { id: string; value: Feedback; manifest: unknown }[] };
    }
  }
  return { rows: [{ id: deriv.id, value: deriv.value as Feedback, manifest: deriv.manifest }] };
}
