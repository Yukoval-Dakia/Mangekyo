import {
  factId, listFactIds, parseManifest, readEffectiveDerivation, revalidateManifest,
  type Db, type ModelCompetitionOutputV1,
} from '../../kernel/src/host-api.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import {
  projectFaultPatterns, type FaultBacktraceMistakeSource, type FaultMistakeCrystalSource, type FaultPatternProjection,
} from '../../modules/companion/fault-pattern.ts';
import { mistakeCrystal, mistakeCrystalType } from '../../modules/companion/mistake-crystal-def.ts';
import { isModelCompetitionOutput, modelCompetitionType } from '../../modules/learner/model-competition.ts';
import { openStudioEndpointHost, type RoutePack } from '../host-core/endpoint-kit.ts';

export type FaultPatternsResponse = {
  readonly patterns: readonly FaultPatternProjection[];
  readonly unattributed: readonly FaultBacktraceMistakeSource[];
  readonly quietMode: true;
};

type AttemptFeedback = { questionId?: string; result?: string; errorStage?: string };

function backtraces(attemptId: string, data: unknown): FaultBacktraceMistakeSource[] {
  const feedback = (data as { feedback?: AttemptFeedback[] } | null)?.feedback;
  return Array.isArray(feedback) ? feedback.flatMap(row =>
    (row?.result === 'incorrect' || row?.result === 'partial') && typeof row.questionId === 'string' ? [{
      attemptId, itemId: row.questionId, verdict: row.result, ...(typeof row.errorStage === 'string' ? { errorStage: row.errorStage } : {}),
    }] : [],
  ) : [];
}

export async function loadFaultPatternsForLearner(db: Db, conceptId?: string): Promise<FaultPatternsResponse> {
  const host = openStudioEndpointHost(db);
  return host.snapshot(async tx => {
    const [crystalIds, attemptIds] = await Promise.all([
      listFactIds(tx, {
        types: [mistakeCrystalType], purpose: storagePurpose, order: 'changed_desc', limit: 60,
        ...(conceptId ? { jsonField: ['conceptId', conceptId] } : {}),
      }),
      conceptId ? [] : listFactIds(tx, { types: [workbookAttemptType], purpose: storagePurpose, order: 'created_desc', limit: 80 }),
    ]);
    const crystals: FaultMistakeCrystalSource[] = [];
    const attributed = new Set<string>();
    for (const id of crystalIds) {
      const snap = await host.readOrNull(tx, storagePurpose, id, { mode: 'following' });
      if (!snap || snap.type !== mistakeCrystalType) continue;
      let crystal: ReturnType<typeof mistakeCrystal>;
      try { crystal = mistakeCrystal(snap.value); } catch { continue; }
      if (crystal.withdrawn) continue;
      const evidence = await Promise.all(crystal.sourceRefs.map(async ref => {
        const source = await host.readOrNull(tx, storagePurpose, ref.id, { mode: 'pinned', rev: ref.rev });
        if (source?.type !== workbookAttemptType || source.accessEpoch !== ref.accessEpoch) return null;
        return backtraces(ref.id, source.value).find(row => row.itemId === ref.itemId) ?? null;
      }));
      if (evidence.some(row => row === null)) continue;
      for (const ref of crystal.sourceRefs) attributed.add(`${ref.id}:${ref.rev}:${ref.itemId}`);
      crystals.push({
        id: snap.ref.id, conceptId: crystal.conceptId, patternKey: crystal.patternKey, rule: crystal.rule,
        backtraces: evidence.filter(row => row !== null),
      });
    }

    const conceptTitles: Record<string, string> = {};
    const competitions: Record<string, ModelCompetitionOutputV1> = {};
    for (const id of new Set(crystals.map(crystal => crystal.conceptId))) {
      const concept = await host.readOrNull(tx, storagePurpose, factId(id), { mode: 'following' });
      const data = concept?.value as { title?: unknown; canonicalName?: unknown } | undefined;
      const title = data?.title ?? data?.canonicalName;
      if (typeof title === 'string' && title.trim()) conceptTitles[id] = title;
      const existing = await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: id, requireCurrent: true });
      if (!existing || !isModelCompetitionOutput(existing.value)) continue;
      const manifest = parseManifest(existing.manifest);
      const original = await revalidateManifest(tx, manifest);
      if (original.kind !== 'valid' || original.freshness !== 'current') continue;
      const verdict = manifest.purpose === storagePurpose ? original : await revalidateManifest(tx, manifest, storagePurpose);
      if (verdict.kind === 'valid' && verdict.freshness === 'current') competitions[id] = existing.value;
    }

    const unattributed: FaultBacktraceMistakeSource[] = [];
    for (const id of attemptIds) {
      const snap = await host.readOrNull(tx, storagePurpose, id, { mode: 'following' });
      if (!snap || snap.type !== workbookAttemptType) continue;
      unattributed.push(...backtraces(id, snap.value).filter(row => !attributed.has(`${id}:${snap.ref.rev}:${row.itemId}`)));
    }

    return { patterns: projectFaultPatterns({ mistakeCrystals: crystals, conceptTitles, competitions }), unattributed, quietMode: true };
  });
}

export function faultPatternRoutePack(db: Db): RoutePack {
  return kit => kit.get('/api/fault-patterns', (_params, url) => loadFaultPatternsForLearner(db, url.searchParams.get('conceptId')?.trim() || undefined));
}
