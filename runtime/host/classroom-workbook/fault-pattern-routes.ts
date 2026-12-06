import { factId, parseManifest, readEffectiveDerivation, type Db, type ModelCompetitionOutputV1 } from '../../../kernel/src/host-api.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import { workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import { projectFaultPatterns, type FaultBacktraceMistakeSource, type FaultMistakeCrystalSource, type FaultPatternProjection } from '../../../modules/companion/fault-pattern.ts';
import { mistakeCrystal, mistakeCrystalType } from '../../../modules/companion/mistake-crystal-def.ts';
import { isModelCompetitionOutput, modelCompetitionType } from '../../../modules/learner/model-competition.ts';
import { openStudioEndpointHost, type RoutePack } from '../core/index.ts';
import { manifestValidFor, openFact, scanTypedFacts } from './shared.ts';

export type FaultPatternsResponse = {
  readonly patterns: readonly FaultPatternProjection[];
  readonly unattributed: readonly FaultBacktraceMistakeSource[];
  readonly quietMode: true;
};

const backtraces = (attemptId: string, data: unknown): FaultBacktraceMistakeSource[] => {
  const feedback = (data as { feedback?: { questionId?: string; result?: string; errorStage?: string }[] } | null)?.feedback;
  return Array.isArray(feedback) ? feedback.flatMap(row =>
    (row?.result === 'incorrect' || row?.result === 'partial') && typeof row.questionId === 'string'
      ? [{ attemptId, itemId: row.questionId, verdict: row.result, ...(typeof row.errorStage === 'string' ? { errorStage: row.errorStage } : {}) }] : [],
  ) : [];
};

export async function loadFaultPatternsForLearner(db: Db, conceptId?: string): Promise<FaultPatternsResponse> {
  return openStudioEndpointHost(db).snapshot(async tx => {
    const read = openStudioEndpointHost(db).read(tx, storagePurpose);
    const crystals: FaultMistakeCrystalSource[] = [];
    const attributed = new Set<string>();
    for await (const snap of scanTypedFacts(tx, read, mistakeCrystalType, { purpose: storagePurpose, order: 'changed_desc', limit: 60, ...(conceptId ? { jsonField: ['conceptId', conceptId] as const } : {}) })) {
      let crystal: ReturnType<typeof mistakeCrystal>;
      try { crystal = mistakeCrystal(snap.value); } catch { continue; }
      if (crystal.withdrawn) continue;
      const evidence = await Promise.all(crystal.sourceRefs.map(async ref => {
        const source = await openFact(read, ref.id, { mode: 'pinned', rev: ref.rev });
        return source?.type === workbookAttemptType && source.accessEpoch === ref.accessEpoch
          ? backtraces(ref.id, source.value).find(row => row.itemId === ref.itemId) ?? null : null;
      }));
      if (evidence.some(row => row === null)) continue;
      for (const ref of crystal.sourceRefs) attributed.add(`${ref.id}:${ref.rev}:${ref.itemId}`);
      crystals.push({ id: snap.ref.id, conceptId: crystal.conceptId, patternKey: crystal.patternKey, rule: crystal.rule, backtraces: evidence.filter(row => row !== null) });
    }
    const conceptTitles: Record<string, string> = {};
    const competitions: Record<string, ModelCompetitionOutputV1> = {};
    for (const id of new Set(crystals.map(crystal => crystal.conceptId))) {
      const data = (await openFact(read, factId(id)))?.value as { title?: unknown; canonicalName?: unknown } | undefined;
      const title = data?.title ?? data?.canonicalName;
      if (typeof title === 'string' && title.trim()) conceptTitles[id] = title;
      const existing = await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: id, requireCurrent: true });
      if (existing && isModelCompetitionOutput(existing.value) && await manifestValidFor(tx, parseManifest(existing.manifest), storagePurpose, true)) {
        competitions[id] = existing.value;
      }
    }
    const unattributed: FaultBacktraceMistakeSource[] = [];
    if (!conceptId) {
      for await (const snap of scanTypedFacts(tx, read, workbookAttemptType, { purpose: storagePurpose, order: 'created_desc', limit: 80 })) {
        unattributed.push(...backtraces(snap.ref.id, snap.value).filter(row => !attributed.has(`${snap.ref.id}:${snap.ref.rev}:${row.itemId}`)));
      }
    }
    return { patterns: projectFaultPatterns({ mistakeCrystals: crystals, conceptTitles, competitions }), unattributed, quietMode: true };
  });
}

export const faultPatternRoutePack = (db: Db): RoutePack =>
  kit => kit.get('/api/fault-patterns', (_params, url) => loadFaultPatternsForLearner(db, url.searchParams.get('conceptId')?.trim() || undefined));
