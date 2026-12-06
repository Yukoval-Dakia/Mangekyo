import type { CalculationArtifact } from '../../../executors/teaching/agent-tools.ts';
import { classifyArtifact, type StoredCalcArtifact } from '../../../executors/teaching/calc-artifacts.ts';
import type { PersistedCalcArtifact } from '../../../executors/teaching/learning-tools.ts';
import { applyFactWrites } from '../../../kernel/src/commands/writes.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { mountedArtifactType } from '../../../modules/activity/shadow-observation.ts';
import * as cb from '../../../modules/content/calc-artifact-binding.ts';
import { purpose as teachingPurpose, RequestError, stableId, studioLearner, ulidExact } from '../core/index.ts';
import { asRecord, isPositiveInt, parseUlid, sha256Canonical, type FactReader } from './shared.ts';

export const calcArtifactFactType = cb.calcArtifactFactType;
export { resolveSavePageWithCalcArtifacts } from '../../../executors/teaching/calc-artifacts.ts';
export class CalcBindingUnavailableError extends Error { override name = 'CalcBindingUnavailableError'; }

const unavailableErrorNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError']);
const canonicalJson = (value: unknown) => k.canonicalJsonString(value, { omitUndefined: true });
const isCalcUnavailableError = (error: unknown) =>
  !k.isExternalSourceTransientError(error) && (k.isFactUnavailable(error) ||
    (error instanceof Error && (unavailableErrorNames.has(error.name) || unavailableErrorNames.has(error.constructor?.name ?? ''))));
const parseFrozenBindings = (raw: unknown): readonly cb.CalcArtifactBinding[] | undefined =>
  Array.isArray(raw) && raw.length ? Object.freeze(raw.map(entry => cb.parseCalcArtifactBinding(entry))) : undefined;
export const calcOutputDigest = async (data: unknown) => sha256Canonical(data, { omitUndefined: true });
export const calcBindingsNeeded = (view: k.JsonObject, rawBindings: unknown) =>
  rawBindings !== undefined || cb.extractCalcHandlesFromView(view).length > 0;

async function verifyTransitiveWitnesses(read: FactReader, data: unknown, visited = new Set<string>()): Promise<void> {
  if (Array.isArray(data)) {
    for (const item of data) await verifyTransitiveWitnesses(read, item, visited);
    return;
  }
  if (!data || typeof data !== 'object') return;
  const row = data as Record<string, unknown>;
  const epoch = typeof row.accessEpoch === 'string' || typeof row.accessEpoch === 'number' ? row.accessEpoch : row.epoch;
  if (typeof row.id === 'string' && ulidExact.test(row.id) && isPositiveInt(row.rev) && (typeof epoch === 'string' || typeof epoch === 'number')) {
    const key = `${row.id}:${row.rev}:${epoch}`;
    if (!visited.has(key)) {
      visited.add(key);
      const dep = await read.fact(k.factId(row.id), { mode: 'pinned', rev: row.rev as k.Revision });
      if (dep.accessEpoch !== String(epoch)) throw new CalcBindingUnavailableError(`验算工件上游依据 ${row.id} 访问代次已变更。`);
      await verifyTransitiveWitnesses(read, dep.value, visited);
    }
  }
  for (const value of Object.values(row)) await verifyTransitiveWitnesses(read, value, visited);
}

function attachBindings(view: k.JsonObject, rawBindings: unknown): readonly cb.CalcArtifactBinding[] {
  if (!Array.isArray(rawBindings) || !rawBindings.length) throw new CalcBindingUnavailableError('验算绑定列表为空或缺失。');
  try { return cb.attachCalcBindingsToInteractionView(view, rawBindings as cb.CalcArtifactBinding[]).calcBindings.map(cb.parseCalcArtifactBinding); }
  catch (error) {
    if (error instanceof cb.CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError) throw error;
    throw new CalcBindingUnavailableError(error instanceof Error ? error.message : '验算工件绑定校验失败。');
  }
}

export async function readExistingMountCalcBindings(tx: k.ReadTransaction, mountId: k.FactId, view: k.JsonObject, rawBindings: unknown): Promise<readonly cb.CalcArtifactBinding[] | undefined> {
  const status = (await k.listFactsStatus(tx, [mountId], mountedArtifactType))[0];
  const value = status && status.retractedRev === null ? (await k.readCurrentFactValues(tx, [mountId]))[0]?.value : undefined;
  const stored = parseFrozenBindings(asRecord(value).calcBindings);
  if (!calcBindingsNeeded(view, rawBindings)) {
    if (stored !== undefined) throw new CalcBindingUnavailableError('同一作品位的验算绑定与已保存内容不一致。');
    return undefined;
  }
  if (!stored || canonicalJson(attachBindings(view, rawBindings)) !== canonicalJson(stored)) throw new CalcBindingUnavailableError('同一作品位的验算绑定与已保存内容不一致。');
  return stored;
}

export async function freezeCalcBindingsForMount(read: FactReader, view: k.JsonObject, rawBindings: unknown, requireSandbox = false): Promise<readonly cb.CalcArtifactBinding[]> {
  if (requireSandbox && !cb.extractCalcHandlesFromView(view).length) throw new CalcBindingUnavailableError('请运行 Python 验算，在图解中引用计算所得的 @calc_ 句柄。');
  const out: cb.CalcArtifactBinding[] = [];
  for (const binding of attachBindings(view, rawBindings)) {
    let fact: k.FactSnapshot;
    try {
      fact = await read.fact(binding.artifactId, { mode: 'pinned', rev: binding.artifactRev });
      await verifyTransitiveWitnesses(read, fact.value);
    } catch (error) {
      if (isCalcUnavailableError(error)) throw new CalcBindingUnavailableError(`验算工件 ${binding.artifactId} 不可读或未授权。`);
      throw error;
    }
    if (requireSandbox && (fact.type !== calcArtifactFactType || asRecord(fact.value).handle !== binding.handle)) throw new CalcBindingUnavailableError('该句柄与沙箱产物不符。');
    if (await calcOutputDigest(fact.value) !== binding.outputSha256) throw new CalcBindingUnavailableError(`验算工件 ${binding.artifactId} 的输出摘要与事实不符。`);
    out.push(binding);
  }
  return Object.freeze(out);
}

export async function readCalcBindingCurrents(read: FactReader, bindings: readonly cb.CalcArtifactBinding[]): Promise<readonly cb.CalcArtifactCurrentSnapshot[]> {
  const out: cb.CalcArtifactCurrentSnapshot[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (seen.has(binding.artifactId)) continue;
    seen.add(binding.artifactId);
    try {
      const fact = await read.fact(binding.artifactId, { mode: 'following' });
      await verifyTransitiveWitnesses(read, fact.value);
      out.push(Object.freeze({ artifactId: k.factId(binding.artifactId), artifactRev: fact.ref.rev, outputSha256: await calcOutputDigest(fact.value) }));
    } catch (error) {
      if (isCalcUnavailableError(error) || error instanceof CalcBindingUnavailableError) continue;
      throw error;
    }
  }
  return Object.freeze(out);
}

export async function verifyStoredCalcBindings(read: FactReader, rawBindings: unknown): Promise<{ bindings: readonly cb.CalcArtifactBinding[]; verification: cb.CalcBindingsFreezeVerification } | undefined> {
  const bindings = parseFrozenBindings(rawBindings);
  return bindings ? { bindings, verification: cb.verifyCalcBindingsFrozen(bindings, await readCalcBindingCurrents(read, bindings)) } : undefined;
}

export async function persistTurnCalcArtifacts(db: k.Db, turnId: string, step: number, artifacts: readonly CalculationArtifact[]): Promise<readonly PersistedCalcArtifact[]> {
  if (!artifacts.length) return [];
  const results: PersistedCalcArtifact[] = [];
  const frozenAtIso = new Date().toISOString();
  await db.tx({ learner: studioLearner }, async tx => {
    await k.lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      for (const [idx, art] of artifacts.entries()) {
        const classified = classifyArtifact(art);
        const safeTag = art.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || `art${idx + 1}`;
        const handle = `@calc_s${step}_${idx + 1}_${safeTag}`.slice(0, 64);
        const payload: StoredCalcArtifact & { readonly turnId: string } = {
          kind: 'calc_artifact', turnId, handle, name: art.name, mediaKind: classified.mediaKind, mediaType: classified.mediaType,
          content: classified.content, ...(classified.table ? { table: classified.table } : {}), previewSummary: classified.previewSummary,
        };
        const outputSha256 = await calcOutputDigest(payload);
        const id = k.factId(stableId('calc-artifact', turnId, String(step), String(idx), outputSha256));
        let rev = (await k.listFactsStatus(tx, [id]))[0]?.currentRev ?? 0;
        if (rev === 0) {
          await applyFactWrites(
            tx, tick,
            [{ kind: 'create', id, factType: calcArtifactFactType, data: payload as unknown as k.Json, purpose: ['storage', teachingPurpose] }],
            { actor: 'companion', purpose: teachingPurpose, commandId: k.commandId(stableId('calc-artifact-cmd', turnId, String(step), String(idx), outputSha256)) },
            type => ({ type, schema: { parse: (v: k.Json) => v } }),
          );
          rev = 1;
        }
        results.push({ handle, artifactId: id, artifactRev: rev as k.Revision, outputSha256, producer: 'python_calculation_sandbox', mediaKind: classified.mediaKind, frozenAtIso, mediaType: classified.mediaType, url: `/api/calc-artifacts/${id}`, previewSummary: classified.previewSummary });
      }
    });
  });
  return results;
}

export async function readCalcArtifactById(db: k.Db, idRaw: string): Promise<{
  readonly id: k.FactId; readonly rev: number; readonly mediaType: string; readonly mediaKind: string;
  readonly name: string; readonly outputSha256: string; readonly buffer?: Buffer; readonly json?: k.JsonObject;
}> {
  const id = parseUlid(idRaw, '计算产物标识无效。');
  const fact = await db.snapshot({ learner: studioLearner }, async tx => {
    const status = (await k.listFactsStatus(tx, [id], calcArtifactFactType))[0];
    if (!status || status.retractedRev !== null) return null;
    for (const use of [teachingPurpose, 'storage'] as const) {
      try { return await k.createCommandReadContext(tx, use).fact(id, { mode: 'following' }); }
      catch (error) {
        if (k.isFactNotFound(error)) return null;
        if (!k.isFactReadDenied(error)) throw error;
      }
    }
    throw new RequestError(403, '该计算产物未授权访问。');
  });
  if (!fact) throw new RequestError(404, '找不到该计算产物。');
  const data = (fact.value ?? {}) as Partial<StoredCalcArtifact>;
  const outputSha256 = await calcOutputDigest(fact.value);
  if (data.mediaType === 'image/png' && typeof data.content === 'string') {
    return { id, rev: fact.ref.rev, mediaType: 'image/png', mediaKind: data.mediaKind ?? 'png_plot', name: data.name ?? 'plot.png', outputSha256, buffer: Buffer.from(data.content, 'base64') };
  }
  return {
    id, rev: fact.ref.rev, mediaType: 'application/json', mediaKind: data.mediaKind ?? 'series_json', name: data.name ?? 'artifact.json', outputSha256,
    json: { id, rev: fact.ref.rev, handle: data.handle ?? null, name: data.name ?? 'artifact', mediaKind: data.mediaKind ?? 'series_json', outputSha256, content: data.content ?? '', ...(data.table ? { table: data.table as unknown as k.Json } : {}), ...(data.previewSummary ? { previewSummary: data.previewSummary } : {}) },
  };
}

export function enrichMountArgsWithCalcBindings(args: Record<string, unknown>, persistedByHandle: ReadonlyMap<string, PersistedCalcArtifact>): Record<string, unknown> {
  if (args.calcBindings !== undefined || !persistedByHandle.size || !args.view || typeof args.view !== 'object') return args;
  let handles: readonly string[];
  try { handles = cb.extractCalcHandlesFromView(args.view as k.JsonObject); } catch { return args; }
  const bindings = handles.map(h => persistedByHandle.get(h)).filter((a): a is PersistedCalcArtifact => Boolean(a))
    .map(({ handle, artifactId, artifactRev, outputSha256, producer, mediaKind, frozenAtIso }) => ({ handle, artifactId, artifactRev, outputSha256, producer, mediaKind, frozenAtIso }));
  return bindings.length ? { ...args, calcBindings: bindings } : args;
}
