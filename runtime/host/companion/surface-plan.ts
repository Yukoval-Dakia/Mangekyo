import { factId, listLiveFactRows, type Db, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { readOffering } from '@mangekyo/module-companion/views/offering';
import { surfacePlan, type SurfaceInput } from '@mangekyo/module-companion/views/surface-plan';
import rule from '@mangekyo/module-plan/facts/rule';
import { deriveExamTaper } from '@mangekyo/module-plan/views/exam-taper';
import { localDay } from '@mangekyo/module-plan/views/validation';
import { RequestError, studioHost, ulidExact } from '../core/identity.ts';
import { backgroundBlock } from '../research/faculty-budget.ts';

export const surfacePlanPath = '/api/surface-plan';

export async function surfaceRhythm(tx: ReadTransaction, now: number, timeZone: string) {
  const day = localDay(new Date(now).toISOString(), timeZone);
  if (!day) throw new RequestError(400, '时区无效。');
  const block = await backgroundBlock(tx, now);
  const rows = await listLiveFactRows(tx, { types: [rule.type], purpose: 'storage' });
  const taper = deriveExamTaper(rows.map(row => rule.schema.parse(row.data)), day);
  return { taper, carePaused: block === 'care_paused', productionAllowed: !block && !taper };
}

// No lease or device assertion is accepted over this read path. Only an explicit inline retrieval is possible.
export async function getSurfacePlan(db: Db, query: URLSearchParams) {
  const id = query.get('id');
  const revision = query.get('revision');
  const timeZone = query.get('timeZone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = Date.now();
  if ([...query.keys()].some(key => !['id', 'revision', 'timeZone'].includes(key) || query.getAll(key).length !== 1) ||
      (id === null ? revision !== null : !ulidExact.test(id) || !revision || !/^[1-9]\d{0,9}$/.test(revision)) ||
      !localDay(new Date(now).toISOString(), timeZone))
    throw new RequestError(400, '呈递请求无效。');
  const base: SurfaceInput = {
    now, timeZone, taper: null, carePaused: false, event: 'open', protected: [], candidates: [],
    base: [{ key: 'today', anchor: 'focus', locked: false }, { key: 'library', anchor: 'shelf', locked: false }],
    device: { online: true, supports: ['reminder', 'evidence', 'compare', 'transcript'] },
    attention: { modelAvailable: false, budgetAvailable: false, leases: [], subscriptions: [] },
  };
  if (!id) return surfacePlan(base);
  return studioHost(db).snapshot(async tx => {
    const requested = factId(id);
    const rhythm = await surfaceRhythm(tx, now, timeZone);
    const candidate = rhythm.carePaused ? undefined : await readOffering(tx, requested, now);
    return surfacePlan({
      ...base, ...rhythm,
      candidates: candidate && base.device.supports.includes(candidate.artifact.primary.kind) ? [candidate] : [],
      attention: { ...base.attention, requested: { id: requested, revision: Number(revision) } },
    });
  });
}
