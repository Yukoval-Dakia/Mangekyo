import { canonicalJsonString, stableId } from '@mangekyo/kernel';
import { permitsExamTaperSuggestion, type ExamTaperPolicy } from '@mangekyo/module-plan/views/exam-taper';
import type { PlanCandidate } from '@mangekyo/module-plan/views/today';
import { dayDistance, localDay } from '@mangekyo/module-plan/views/validation';
import { isVerifiedOffering, type Offering, type VerifiedOffering } from './offering.ts';

type Placement = Offering['placement'];
type Rendition = Offering['artifact']['primary'];
type Reference = Pick<Offering, 'id' | 'revision'>;
type Protection = 'reading' | 'selection' | 'editing' | 'dragging' | 'playing' | 'answering' | 'deep-focus' | 'unsaved';
type Exit = 'locked' | 'unavailable' | 'expired' | 'unsupported' | 'attention' | 'paused' | 'exam' | 'offline';
type Item = Reference & {
  placement: Placement; rendition: Rendition; expiresAt: number; mode: 'active' | 'manual';
};
type Slot = { anchor: Placement['anchor']; item: Item } | { anchor: Placement['anchor']; exit: Exit };
type BaseItem = { key: string; anchor: Placement['anchor']; locked: boolean };
const permanent = ['today', 'classroom', 'companion', 'materials', 'me', 'intake', 'safety', 'undo', 'cost', 'pause'] as const;

// Only existing base keys may be pinned or reordered. A preview is scoped to the unchanged base.
export function previewBaseChange(
  base: readonly BaseItem[], order: readonly string[], pin: readonly string[],
  confirmation?: { actor: 'learner'; previewRevision: string },
) {
  const keys = new Map(base.map(item => [item.key, item]));
  if (order.length !== base.length || new Set(order).size !== base.length ||
      pin.some(key => !keys.has(key))) return { state: 'blocked' } as const;
  const proposed: BaseItem[] = [];
  for (const [index, key] of order.entries()) {
    const item = keys.get(key);
    if (!item || (item.locked && base[index]?.key !== key) || item.anchor !== base[index]?.anchor)
      return { state: 'blocked' } as const;
    proposed.push({ ...item, locked: item.locked || pin.includes(key) });
  }
  const previewRevision = stableId('surface-defaults', canonicalJsonString({ base, proposed }));
  if (confirmation?.actor === 'learner' && confirmation.previewRevision === previewRevision)
    return { state: 'confirmed', base: proposed } as const;
  return { state: 'preview', previewRevision, proposed } as const;
}

export type SurfacePlan = {
  version: 1; planRevision: string; permanent: typeof permanent;
  base: readonly BaseItem[]; slots: readonly Slot[];
};

export type SurfaceInput = {
  now: number; timeZone: string; taper: ExamTaperPolicy | null; carePaused: boolean;
  base: readonly BaseItem[]; protected: readonly Protection[];
  device: { online: boolean; supports: readonly Rendition['kind'][] };
  event: 'arrival' | 'refresh' | 'task-end' | 'timer' | 'idle' | 'stream' | 'restore' | 'open';
  previous?: SurfacePlan;
  candidates: readonly VerifiedOffering[];
  attention: {
    modelAvailable: boolean; budgetAvailable: boolean;
    leases: readonly (Reference & { until: number; review?: PlanCandidate })[];
    requested?: Reference;
    subscriptions: readonly (Reference & { origin: 'learner'; at: number })[];
  };
};

const matches = (a: Reference, b: Reference) => a.id === b.id && a.revision === b.revision;
const day = (time: number, zone: string) => localDay(new Date(time).toISOString(), zone);

function examAllows(input: SurfaceInput, value: Offering, manual: boolean, review?: PlanCandidate) {
  const { taper, now, timeZone, attention } = input;
  if (!taper) return true;
  const today = day(now, timeZone);
  if (!today || taper.stage === 'exam_day') return false;
  const days = dayDistance(today, taper.date);
  if (days === 3 && taper.stage === 'steady') {
    if (value.intent !== 'practice') return true;
    return review?.open?.id === value.target && permitsExamTaperSuggestion(taper, review);
  }
  const { preparedAt, primary, fallback } = value.artifact;
  if (value.intent === 'practice' || preparedAt === null) return false;
  const ready = day(preparedAt, timeZone);
  const readOnly = [primary, fallback].every(r => !r || (['paper', 'audio', 'transcript'].includes(r.kind) &&
    r.actions.every(a => a.kind === 'source' || a.kind === 'print' || a.kind === 'play')));
  if (!ready || !readOnly || dayDistance(ready, taper.date) < 3) return false;
  if (days === 2 && taper.stage === 'steady') return true;
  return days === 1 && taper.stage === 'quiet' && manual && attention.subscriptions.some(sub =>
    matches(sub, value) && sub.origin === 'learner' && sub.at >= 0 && sub.at < now && day(sub.at, timeZone)! < today);
}

function resolve(input: SurfaceInput, value: VerifiedOffering): Item | Exit {
  const { now, device, attention } = input;
  if (!isVerifiedOffering(value, now)) return 'unavailable';
  if (!(now >= value.validFrom && now < value.expiresAt)) return 'expired';
  if (!device.online) return 'offline';
  if (input.carePaused) return 'paused';
  const { id, revision, placement, artifact, expiresAt } = value;
  const manual = !!attention.requested && matches(attention.requested, value) && placement.anchor === 'inline';
  const lease = attention.leases.find(item => matches(value, item) && now < item.until);
  if (!examAllows(input, value, manual, lease?.review)) return 'exam';
  if (!manual && (!lease || !attention.modelAvailable || !attention.budgetAvailable)) return 'attention';
  const rendition = device.supports.includes(artifact.primary.kind) ? artifact.primary : artifact.fallback;
  if (!rendition || !device.supports.includes(rendition.kind)) return 'unsupported';
  return { id, revision, placement, rendition, expiresAt, mode: manual ? 'manual' : 'active' };
}

const priority = { high: 0, normal: 1, quiet: 2 };
function compare(a: Item, b: Item) {
  const x = a.placement, y = b.placement;
  return priority[x.prominence] - priority[y.prominence] || x.group - y.group || x.order - y.order ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function surfacePlan(input: SurfaceInput): SurfacePlan {
  const { event, base, previous } = input;
  const finish = (slots: Slot[]): SurfacePlan => {
    const plan = { version: 1, permanent, base, slots } as const;
    return { ...plan, planRevision: stableId('surface-plan', canonicalJsonString(plan)) };
  };
  if (event === 'restore') return finish([]);
  const choices = new Map(input.candidates.map(c => [c.id, resolve(input, c)]));
  const held = input.protected.length > 0;
  const safe = !held && (event === 'arrival' || event === 'refresh' || event === 'task-end');
  const locked = new Set(base.filter(b => b.locked).map(b => b.anchor));
  const items = [...choices.values()].filter((item): item is Item => typeof item !== 'string').sort(compare);
  const occupied = new Set(items.map(item => item.placement.anchor));
  const frozen: Slot[] = [];
  for (const prior of previous?.slots ?? []) {
    const { anchor } = prior;
    // At a safe point, rebuild each populated anchor without letting a retired sibling block it.
    if (safe && occupied.has(anchor)) continue;
    if (locked.has(anchor)) {
      if (!safe) frozen.push({ anchor, exit: 'locked' });
      continue;
    }
    if ('exit' in prior) {
      if (!safe) frozen.push({ anchor, exit: prior.exit });
      continue;
    }
    const next = choices.get(prior.item.id);
    // Previous slots supply identity and position only. Never copy a previous payload, even during playback.
    if (!next || typeof next === 'string' || next.revision !== prior.item.revision || next.placement.anchor !== anchor) {
      frozen.push({ anchor, exit: typeof next === 'string' ? next : 'unavailable' });
    } else if (!safe) {
      frozen.push(next.rendition.kind === prior.item.rendition.kind ? { anchor, item: next } : { anchor, exit: 'unsupported' });
    }
  }
  if (!safe && (held || event !== 'open')) return finish(frozen);
  for (const item of items) {
    const { anchor } = item.placement;
    if (locked.has(anchor) || (!safe && item.mode !== 'manual') ||
        frozen.some(s => s.anchor === anchor && (anchor === 'focus' || 'exit' in s || s.item.id === item.id))) continue;
    frozen.push({ anchor, item });
  }
  return finish(frozen);
}
