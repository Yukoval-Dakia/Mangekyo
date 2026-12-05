import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  derivationId, listFactIds, parseManifest, readEffectiveDerivation, readSlotStatus, revalidateManifest, storeSettledValue,
  type Db, type FactId, type Manifest, type ModelCompetitionOutputV1, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { projectFaultPatterns, type FaultBacktraceMistakeSource, type FaultMistakeCrystalSource, type FaultPatternProjection } from '../../modules/companion/fault-pattern.ts';
import { helpExposureType } from '../../modules/activity/help-exposure-values.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { mistakeCrystal, mistakeCrystalType } from '../../modules/companion/mistake-crystal-def.ts';
import modelCompetitionDeriverModule, { type ModelCompetitionAttemptRef, type ModelCompetitionGatherData } from '../../modules/learner/derivers/model-competition.ts';
import { isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType } from '../../modules/learner/model-competition.ts';
import { openStudioEndpointHost, type RoutePack } from '../host-core/endpoint-kit.ts';
import { purpose, stableId, studioLearner } from '../host-core/identity.ts';

export type FaultPatternsResponse = { readonly patterns: readonly FaultPatternProjection[]; readonly quietMode: true };

async function collectVerticalHelpKeys(tx: ReadTransaction): Promise<Set<string>> {
  const { rows } = await tx.query<{ data: unknown }>(
    `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value' LIMIT 200`,
    [tx.learner, helpExposureType],
  );
  const exposed = new Set<string>();
  for (const row of rows) {
    const d = row.data as { kind?: string; mount?: { activityId?: string; item?: { itemId?: string } }; step?: { kind?: string } } | null;
    if (d?.kind === 'displayed' && d.mount?.activityId && d.mount.item?.itemId && d.step?.kind !== 'lateral_intuition') {
      exposed.add(`${d.mount.activityId}:${d.mount.item.itemId}`);
    }
  }
  return exposed;
}

/** Passively derives quiet `learner/model-competition@1` on demand and projects unified FaultPatterns. */
export async function loadFaultPatternsForLearner(db: Db, conceptId?: string): Promise<FaultPatternsResponse> {
  const host = openStudioEndpointHost(db);
  const gathered = await host.snapshot(async tx => {
    const read = host.read(tx, storagePurpose);
    const [crystalIds, attemptIds, verticalHelp, tickRes] = await Promise.all([
      listFactIds(tx, { types: [mistakeCrystalType] }),
      listFactIds(tx, { types: [workbookAttemptType] }),
      collectVerticalHelpKeys(tx),
      tx.query<{ max_tick: string }>(
        `SELECT COALESCE(MAX(changed_tick), 0)::text AS max_tick FROM facts WHERE learner_id=$1 AND type = ANY($2::text[])`,
        [tx.learner, [workbookAttemptType, mistakeCrystalType, helpExposureType]],
      ),
    ]);
    const maxEvidenceTick = BigInt(tickRes.rows[0]?.max_tick ?? '0');
    const crystals: FaultMistakeCrystalSource[] = [];
    const conceptAttemptIds = new Map<string, Set<FactId>>();
    const sigByAttempt = new Map<string, Record<string, { signature: string; label: string }>>();

    for (const id of crystalIds.slice(0, 60)) {
      const snap = await read.fact(id, { mode: 'following' }).catch(() => null);
      if (!snap || snap.type !== mistakeCrystalType) continue;
      let parsed: ReturnType<typeof mistakeCrystal>;
      try { parsed = mistakeCrystal(snap.value); } catch { continue; }
      if (parsed.withdrawn || (conceptId && parsed.conceptId !== conceptId)) continue;
      crystals.push({ id: snap.ref.id, conceptId: parsed.conceptId, patternKey: parsed.patternKey, rule: parsed.rule, sourceCount: parsed.sourceRefs.length });
      const set = conceptAttemptIds.get(parsed.conceptId) ?? new Set<FactId>();
      for (const ref of parsed.sourceRefs) {
        set.add(ref.id);
        const byItem = sigByAttempt.get(ref.id) ?? {};
        byItem[ref.itemId] = { signature: parsed.patternKey, label: parsed.rule };
        sigByAttempt.set(ref.id, byItem);
      }
      conceptAttemptIds.set(parsed.conceptId, set);
    }

    const backtraces: FaultBacktraceMistakeSource[] = [];
    const refsById = new Map<FactId, ModelCompetitionAttemptRef>();
    for (const id of attemptIds.slice(0, 80)) {
      const snap = await read.fact(id, { mode: 'following' }).catch(() => null);
      if (!snap || snap.type !== workbookAttemptType) continue;
      const data = snap.value as { paperId?: string; feedback?: { questionId?: string; result?: string; errorStage?: string }[] } | null;
      if (!data?.paperId || !Array.isArray(data.feedback)) continue;
      const independentByItem: Record<string, boolean> = {};
      for (const fb of data.feedback) {
        if (!fb?.questionId) continue;
        independentByItem[fb.questionId] = !verticalHelp.has(`${data.paperId}:${fb.questionId}`);
        if (fb.result === 'incorrect' && fb.errorStage) {
          backtraces.push({ attemptId: snap.ref.id, ...(conceptId ? { conceptId } : {}), errorStage: fb.errorStage, mechanismSummary: `${fb.errorStage} 环节偏差` });
        }
      }
      const sigMap = sigByAttempt.get(snap.ref.id);
      refsById.set(snap.ref.id, { id: snap.ref.id, rev: snap.ref.rev as Revision, independentByItem, ...(sigMap ? { signatureByItem: sigMap } : {}) });
    }

    const competitions: Record<string, ModelCompetitionOutputV1> = {};
    const pendingWrites: { conceptId: string; value: ModelCompetitionOutputV1; manifest: Manifest }[] = [];
    for (const cid of new Set<string>([...(conceptId ? [conceptId] : []), ...conceptAttemptIds.keys()])) {
      const lastId = (await readSlotStatus(tx, modelCompetitionType, cid))?.lastId;
      const existing = lastId ? await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: cid, id: lastId, requireCurrent: true }) : undefined;
      if (existing && isModelCompetitionOutput(existing.value)) {
        const cachedManifest = parseManifest(existing.manifest);
        const verdict = cachedManifest.purpose === purpose ? await revalidateManifest(tx, cachedManifest, purpose) : null;
        if (verdict?.kind === 'valid' && verdict.freshness === 'current' && BigInt(cachedManifest.gatherTick) >= maxEvidenceTick) {
          competitions[cid] = existing.value;
          continue;
        }
      }
      const refs = [...(conceptAttemptIds.get(cid) ?? refsById.keys())].map(aid => refsById.get(aid)).filter((r): r is ModelCompetitionAttemptRef => r !== undefined);
      const { manifest, plan } = await gatherSnapshot({ ...db, snapshot: (_, run) => run(tx) }, { learner: studioLearner, purpose }, ctx => modelCompetitionDeriverModule.gather(ctx, { conceptId: cid, attemptRefs: refs }));
      if (plan.kind !== 'input') continue;
      const outcome = await modelCompetitionDeriverModule.derive(plan.data as ModelCompetitionGatherData);
      if (outcome.kind !== 'value' || !isModelCompetitionOutput(outcome.value)) continue;
      competitions[cid] = outcome.value;
      pendingWrites.push({ conceptId: cid, value: outcome.value, manifest });
    }
    return { crystals, backtraces, competitions, pendingWrites };
  });

  if (gathered.pendingWrites.length > 0) {
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const item of gathered.pendingWrites) {
        const last = (await readSlotStatus(tx, modelCompetitionType, item.conceptId))?.lastId;
        await storeSettledValue(tx, tick, {
          slotType: modelCompetitionType, key: item.conceptId, id: derivationId(stableId('model-competition', item.conceptId, tick)),
          deriver: modelCompetitionDeriver, scope: { conceptId: item.conceptId }, value: item.value,
          manifest: item.manifest, kind: 'publish' as const, previous: last ? derivationId(last) : null,
        }, { async onSlotChanged() {} });
      }
    })).catch(() => {});
  }
  return { patterns: projectFaultPatterns({ ...(conceptId ? { conceptId } : {}), mistakeCrystals: gathered.crystals, backtraceMistakes: gathered.backtraces, competitions: gathered.competitions }), quietMode: true };
}

/** Route pack for unified FaultPattern + quiet competing mental models (mounted in Stage 2). */
export function faultPatternRoutePack(db: Db): RoutePack {
  return kit => kit.get('/api/fault-patterns', (_params, url) => loadFaultPatternsForLearner(db, url.searchParams.get('conceptId')?.trim() || undefined));
}
