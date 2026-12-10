import { listEffectRows, listSlotStates, readFactsWithRevs, readSlotDerivations, type ReadTransaction } from '@mangekyo/kernel';

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);

export async function listRecentStudyConversations(tx: ReadTransaction, slotType: string) {
  const turns = await readFactsWithRevs(tx, { types: ['activity.studyTurn'], includeTombstoned: true });
  const latest = new Map<string, bigint>();
  for (const t of turns) {
    const d = rec(t.data);
    if (!d || (d.caseId !== 'companion' && d.caseId !== 'riding') || 'classroom' in d || typeof d.sessionId !== 'string') continue;
    const tick = BigInt(t.createdTick);
    if ((latest.get(d.sessionId) ?? -1n) < tick) latest.set(d.sessionId, tick);
  }
  const sessionIds = [...latest.entries()]
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .slice(0, 100)
    .map(([id]) => id);
  if (!sessionIds.length) {
    return { rows: [] as { id: string; isCrisis: boolean; generatedTitle: string | null; firstReply: string | null }[] };
  }
  const [slots, derivs, effects] = await Promise.all([
    listSlotStates(tx, { slotTypes: [slotType], slotKeys: sessionIds }),
    readSlotDerivations(tx, { slotTypes: [slotType], slotKeys: sessionIds }),
    listEffectRows(tx, {
      ownerKind: 'session',
      ownerIds: sessionIds,
      stepKey: 'session-title:v1',
      label: 'companion:session-title',
      state: 'done',
    }),
  ]);
  const slotByKey = new Map(slots.map(s => [s.slotKey, s]));
  const derivById = new Map(derivs.map(d => [d.id, d]));
  const titleBySession = new Map(effects.map(e => [e.ownerId, rec(e.result)?.title != null ? String(rec(e.result)!.title) : null]));
  return {
    rows: sessionIds.map(id => {
      const slot = slotByKey.get(id);
      const val = rec(derivById.get(slot?.currentId ?? slot?.lastId ?? '')?.value);
      return {
        id,
        isCrisis: Boolean(val && 'carePause' in val),
        generatedTitle: titleBySession.get(id) ?? null,
        firstReply: val?.reply != null ? String(val.reply) : null,
      };
    }),
  };
}
