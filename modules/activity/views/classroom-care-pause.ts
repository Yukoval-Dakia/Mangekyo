import { listLiveFactRows, readEffectiveDerivation, type FactId, type ReadTransaction } from '@mangekyo/kernel';

export async function readClassroomCarePause(tx: ReadTransaction, slotType: string, sessionId: FactId) {
  const turns = (await listLiveFactRows(tx, { types: ['activity.studyTurn'] })).filter(
    r => (r.data as { sessionId?: unknown } | null)?.sessionId === sessionId,
  );
  const derivs = await Promise.all(turns.map(r => readEffectiveDerivation(tx, { slotType, slotKey: r.id, requireCurrent: true })));
  const paused = (v: unknown) => Boolean(v && typeof v === 'object' && 'carePause' in (v as Record<string, unknown>));
  const any = derivs.some(d => paused(d?.value));
  const start = turns.some((r, i) => r.id === sessionId && paused(derivs[i]?.value));
  return { rows: [{ any, start }] };
}
