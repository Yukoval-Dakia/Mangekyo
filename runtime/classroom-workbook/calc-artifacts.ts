import { applyFactWrites } from '../../kernel/src/commands/writes.ts';
import { lockLearner } from '../../kernel/src/db/learner.ts';
import {
  commandId, factId, type Db, type FactId, type Json, type JsonObject, type Revision,
} from '../../kernel/src/host-api.ts';
import { classifyArtifact, type StoredCalcArtifact } from '../../executors/teaching/calc-artifacts.ts';
import type { CalculationArtifact } from '../../executors/teaching/agent-tools.ts';
import type { PersistedCalcArtifact } from '../../executors/teaching/learning-tools.ts';
import { calcArtifactFactType, extractCalcHandlesFromView } from '../../modules/content/calc-artifact-binding.ts';
import { purpose as teachingPurpose, stableId, studioLearner } from '../host-core/identity.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { calcOutputDigest } from './presentation-store.ts';

export { calcArtifactFactType };
export { resolveSavePageWithCalcArtifacts } from '../../executors/teaching/calc-artifacts.ts';

export async function persistTurnCalcArtifacts(
  db: Db,
  turnId: string,
  step: number,
  artifacts: readonly CalculationArtifact[],
): Promise<readonly PersistedCalcArtifact[]> {
  if (!artifacts.length) return [];
  const results: PersistedCalcArtifact[] = [];
  const frozenAtIso = new Date().toISOString();

  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      for (const [idx, art] of artifacts.entries()) {
        const classified = classifyArtifact(art);
        const safeTag = art.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || `art${idx + 1}`;
        const handle = `@calc_s${step}_${idx + 1}_${safeTag}`.slice(0, 64);
        const payload: StoredCalcArtifact & { readonly turnId: string } = {
          kind: 'calc_artifact',
          turnId,
          handle,
          name: art.name,
          mediaKind: classified.mediaKind,
          mediaType: classified.mediaType,
          content: classified.content,
          ...(classified.table ? { table: classified.table } : {}),
          previewSummary: classified.previewSummary,
        };
        const outputSha256 = await calcOutputDigest(payload);
        const id = factId(stableId('calc-artifact', turnId, String(step), String(idx), outputSha256));
        const existing = await tx.query<{ current_rev: number }>(
          'SELECT current_rev FROM facts WHERE learner_id=$1 AND id=$2',
          [studioLearner, id],
        );
        let rev = existing.rows[0]?.current_rev ?? 0;
        if (rev === 0) {
          await applyFactWrites(
            tx,
            tick,
            [{ kind: 'create', id, factType: calcArtifactFactType, data: payload as unknown as Json, purpose: ['storage', teachingPurpose] }],
            { actor: 'companion', purpose: teachingPurpose, commandId: commandId(stableId('calc-artifact-cmd', turnId, String(step), String(idx), outputSha256)) },
            type => ({ type, schema: { parse: (v: Json) => v } }),
          );
          rev = 1;
        }
        results.push({
          handle,
          artifactId: id,
          artifactRev: rev as Revision,
          outputSha256,
          producer: 'python_calculation_sandbox',
          mediaKind: classified.mediaKind,
          frozenAtIso,
          mediaType: classified.mediaType,
          url: `/api/calc-artifacts/${id}`,
          previewSummary: classified.previewSummary,
        });
      }
    });
  });

  return results;
}

export async function readCalcArtifactById(db: Db, idRaw: string): Promise<{
  readonly id: FactId;
  readonly rev: number;
  readonly mediaType: string;
  readonly mediaKind: string;
  readonly name: string;
  readonly outputSha256: string;
  readonly buffer?: Buffer;
  readonly json?: JsonObject;
}> {
  let id: FactId;
  try { id = factId(idRaw); } catch { throw new RequestError(400, '计算产物标识无效。'); }
  const row = await db.snapshot({ learner: studioLearner }, async tx => {
    const { rows: [r] } = await tx.query<{ current_rev: number; purpose: string[]; data: unknown }>(
      `SELECT f.current_rev, f.purpose, r.data
       FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.id=$2 AND f.type=$3 AND f.retracted_rev IS NULL AND r.kind='value'
         AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`,
      [studioLearner, id, calcArtifactFactType],
    );
    return r;
  });
  if (!row) throw new RequestError(404, '找不到该计算产物。');
  if (!row.purpose.includes('teaching') && !row.purpose.includes('storage') && !row.purpose.includes('all')) {
    throw new RequestError(403, '该计算产物未授权访问。');
  }
  const data = (row.data ?? {}) as Partial<StoredCalcArtifact>;
  const outputSha256 = await calcOutputDigest(row.data);
  if (data.mediaType === 'image/png' && typeof data.content === 'string') {
    return {
      id,
      rev: row.current_rev,
      mediaType: 'image/png',
      mediaKind: data.mediaKind ?? 'png_plot',
      name: data.name ?? 'plot.png',
      outputSha256,
      buffer: Buffer.from(data.content, 'base64'),
    };
  }
  return {
    id,
    rev: row.current_rev,
    mediaType: 'application/json',
    mediaKind: data.mediaKind ?? 'series_json',
    name: data.name ?? 'artifact.json',
    outputSha256,
    json: {
      id,
      rev: row.current_rev,
      handle: data.handle ?? null,
      name: data.name ?? 'artifact',
      mediaKind: data.mediaKind ?? 'series_json',
      outputSha256,
      content: data.content ?? '',
      ...(data.table ? { table: data.table as unknown as Json } : {}),
      ...(data.previewSummary ? { previewSummary: data.previewSummary } : {}),
    },
  };
}

export function enrichMountArgsWithCalcBindings(
  args: Record<string, unknown>,
  persistedByHandle: ReadonlyMap<string, PersistedCalcArtifact>,
): Record<string, unknown> {
  if (args.calcBindings !== undefined || !persistedByHandle.size || !args.view || typeof args.view !== 'object') {
    return args;
  }
  let handles: readonly string[] = [];
  try {
    handles = extractCalcHandlesFromView(args.view as JsonObject);
  } catch {
    return args;
  }
  if (!handles.length) return args;
  const bindings = handles
    .map(h => persistedByHandle.get(h))
    .filter((a): a is PersistedCalcArtifact => Boolean(a))
    .map(a => ({
      handle: a.handle,
      artifactId: a.artifactId,
      artifactRev: a.artifactRev,
      outputSha256: a.outputSha256,
      producer: a.producer,
      mediaKind: a.mediaKind,
      frozenAtIso: a.frozenAtIso,
    }));
  return bindings.length ? { ...args, calcBindings: bindings } : args;
}
