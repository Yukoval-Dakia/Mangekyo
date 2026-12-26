import type { Json } from '@mangekyo/kernel';
import { MAX_POINT_REFS } from './memory-keypoints.ts';
import { dedupeWitnesses } from './recall-budget.ts';

export type MemoryIntent = 'tutoring' | 'planning' | 'execution' | 'history' | 'management' | 'conversation' | 'reflection';
const REGIONS_BY_INTENT = {
  tutoring: ['keypoints', 'learner_model', 'experience', 'current_answer', 'preferences', 'claims', 'memory', 'course_knowledge', 'verified_playbooks'],
  planning: [
    'goal', 'scheduled_tasks', 'posture', 'directives', 'progress',
    'preferences', 'claims', 'learner_model', 'todo', 'inventory',
  ],
  execution: [
    'current_answer', 'todo', 'posture', 'directives', 'progress',
    'chronicle', 'verified_playbooks', 'experience',
  ],
  management: ['claims', 'directives'],
  history: ['chronicle', 'reflections', 'current_answer', 'claims', 'memory'],
  conversation: ['preferences', 'claims', 'memory', 'keypoints', 'experience'],
  reflection: ['learner_model', 'experience', 'chronicle', 'reflections', 'verified_playbooks', 'claims', 'keypoints'],
} as const;

export type MemoryRegion = typeof REGIONS_BY_INTENT[MemoryIntent][number];
// Named projections can only narrow the regions of their parent intent.
// Page receipts remain bound to that projection across subsequent reads.
export const recallSections = {
  preferences: ['tutoring', 'preferences'],
  keypoints: ['tutoring', 'keypoints'],
  learner_model: ['tutoring', 'learner_model'],
  current_answer: ['tutoring', 'current_answer'],
  memory: ['tutoring', 'memory'],
  posture: ['planning', 'posture'],
  directives: ['planning', 'directives'],
  progress: ['execution', 'progress'],
  discussion: ['history', 'chronicle'],
  inventory: ['history', 'chronicle'],
  reflections: ['history', 'reflections'],
} as const satisfies Record<string, readonly [MemoryIntent, MemoryRegion]>;
export type RecallSection = keyof typeof recallSections;
export type RegionPage = { region: MemoryRegion; start: number; basisDigest: string };
type Omission =
  | { region: MemoryRegion; reason: 'unknown' | 'basis_stale'; cause?: string; count?: number }
  | { region: MemoryRegion; reason: 'budget'; expand: RegionPage };
type InventoryNotice = { unauthorizedAttemptCount: number; notice: string };
export type RecallCursorMeta = {
  readonly truncated?: boolean;
  readonly incomplete?: boolean;
  readonly cursor?: string;
  readonly nextCursor?: string;
};
export type ContextBundle = {
  intent: MemoryIntent; data: Partial<Record<MemoryRegion, Json[]>>; omitted: Omission[];
} & Partial<InventoryNotice> & RecallCursorMeta;
type RecallWitness = { id: string; rev: number };
export type SentWitness<W> = W & {
  fragment?: { itemId: string; slotId: 'answer'; end?: number }
    | { field: 'answer'; start: number; end: number }
    | { field: 'steer'; step: string; index: number; start: number; end: number };
};
export type RecallItem<W> = { value: Json; sent: SentWitness<W>[]; basis?: W[]; expiresAt?: string };
export type RecallRegions<W> = Map<MemoryRegion, RecallItem<W>[]>;
type Digest = (text: string) => string;

export function recallRegions(intent: MemoryIntent, maxBytes: number, expand?: RegionPage) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16_384) throw new Error('记忆预算须在 1–16 KiB。');
  const available: readonly MemoryRegion[] = REGIONS_BY_INTENT[intent];
  if (expand && (!available.includes(expand.region) || !Number.isSafeInteger(expand.start) || expand.start < 0 || !/^[a-f0-9]{64}$/.test(expand.basisDigest))) {
    throw new Error('记忆展开位置无效。');
  }
  return expand ? [expand.region] : available;
}

export function recallPacket<W extends RecallWitness>(
  intent: MemoryIntent, regions: readonly MemoryRegion[], results: RecallRegions<W>, maxBytes: number, digest: Digest,
  page?: RegionPage, extraOmissions?: readonly { cause: string; count: number }[], automatic = false,
  inventoryNotice?: InventoryNotice, toolRead = false,
) {
  // The receipt retains all opened witnesses. Send only the semantic group and bounded references.
  const visible = new Map(results);
  visible.set('keypoints', (results.get('keypoints') ?? []).flatMap(item => {
    const group = item.value as Record<string, Json> | null;
    if (!Array.isArray(group?.keypoints) || !group.keypoints.length) return [];
    const keypoints = group.keypoints.map(point => {
      if (point && typeof point === 'object' && 'sourceRefs' in point && Array.isArray(point.sourceRefs)) {
        return { ...point, sourceRefs: point.sourceRefs.slice(0, MAX_POINT_REFS) };
      }
      return point;
    });
    const value: Record<string, Json> = { keypoints };
    if (group.graph) value.graph = group.graph;
    if (group.stats) value.stats = group.stats;
    return [{ ...item, value }];
  }));
  const metadata = (extraOmissions ?? []).map(({ cause, count }): Omission => ({ region: 'keypoints', reason: 'unknown', cause, count }));
  const packMax = maxBytes - (automatic && metadata.length ? Buffer.byteLength(JSON.stringify(metadata)) : 0);
  const bundle: ContextBundle = { intent, ...inventoryNotice, data: {}, omitted: [] };
  const selected: RecallItem<W>[] = [];

  const digests = new Map<MemoryRegion, string>();
  const regionPage = (region: MemoryRegion, start: number): RegionPage => {
    if (!digests.has(region)) {
      const witnesses = (visible.get(region) ?? []).map(item =>
        toolRead ? [item.sent, item.basis ?? [], item.value] : [item.sent, item.basis ?? []]);
      digests.set(region, digest(JSON.stringify(witnesses)));
    }
    return { region, start, basisDigest: digests.get(region)! };
  };
  if (page && regionPage(page.region, page.start).basisDigest !== page.basisDigest) {
    bundle.omitted.push({ region: page.region, reason: 'basis_stale' });
  } else {
    for (const region of regions) {
      const candidates = visible.get(region) ?? [];
      const start = page?.start ?? 0;
      bundle.omitted.push(start >= candidates.length
        ? { region, reason: 'unknown', ...(region === 'keypoints' && { cause: 'no_eligible_keypoints' }) }
        : { region, reason: 'budget', expand: regionPage(region, start) });
    }
    for (const region of regions) {
      if (automatic && region !== 'keypoints') continue;
      const candidates = visible.get(region) ?? [];
      const items: Json[] = [];
      for (let i = page?.start ?? 0; i < candidates.length; i += 1) {
        const entry = candidates[i]!;
        const rest = bundle.omitted.filter(item => item.region !== region);
        if (i + 1 < candidates.length) rest.push({ region, reason: 'budget', expand: regionPage(region, i + 1) });
        const data = { ...bundle.data, [region]: [...items, entry.value] };
        if (Buffer.byteLength(JSON.stringify({ ...bundle, data, omitted: rest })) > packMax) break;
        items.push(entry.value);
        bundle.data = data;
        bundle.omitted = rest;
        selected.push(entry);
      }
    }
  }

  for (const entry of metadata) {
    if ((!automatic && !toolRead) || Buffer.byteLength(JSON.stringify({ ...bundle, omitted: [...bundle.omitted, entry] })) <= maxBytes)
      bundle.omitted.push(entry);
  }
  if (automatic || toolRead) {
    while (Buffer.byteLength(JSON.stringify(bundle)) > maxBytes && bundle.omitted.length) bundle.omitted.pop();
  }
  const context = JSON.stringify(bundle);
  const sent = selected.flatMap(item => item.sent);
  const witnesses = (items: readonly RecallItem<W>[]) => dedupeWitnesses(items.flatMap(i => [...(i.basis ?? []), ...i.sent]));
  const basis = witnesses(selected);
  const bulletCount = Array.isArray(bundle.data.keypoints)
    ? bundle.data.keypoints.reduce((sum: number, group) => {
      const entries = (group as { keypoints?: readonly unknown[] } | undefined)?.keypoints;
      return sum + (Array.isArray(entries) ? entries.length : 0);
    }, 0) : 0;
  const receipt = {
    digest: digest(context), opened: witnesses([...results.values()].flat()), basis, sent,
    expiresAt: selected.flatMap(i => i.expiresAt ? [i.expiresAt] : []).sort()[0] ?? null,
    bytes: Buffer.byteLength(context), bulletCount,
  };
  return {
    bundle, context, receipt,
    audit: automatic || toolRead
      ? { digest: receipt.digest, refs: basis, omitted: bundle.omitted, bytes: receipt.bytes, bulletCount }
      : receipt,
  };
}
