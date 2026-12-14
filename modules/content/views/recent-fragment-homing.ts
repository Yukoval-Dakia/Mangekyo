import { permitsConceptEvidence } from './concept-evolution-compression.ts';
import { extractDiscipline } from './knowledge-graph-overview.ts';
import { isPlainObject, requireIso, safeSlice } from './parse.ts';

export const HOMING_WINDOW_MS = 72 * 60 * 60 * 1000;
export const fragmentTypes: readonly string[] = ['activity.textMaterial', 'activity.intakeDocument', 'capture.source'];
type FragmentFact = {
  id: string; type: string; purpose?: readonly string[]; data: unknown;
  archived?: boolean; revoked?: boolean; tombstoned?: boolean; purposePreset?: unknown; d06Tier?: unknown;
};
export type FragmentConcept = {
  id: string; title: string; aliases?: readonly string[]; discipline?: string | undefined;
  linkedIds: ReadonlySet<string>; absorbedIds: ReadonlySet<string>;
};
export type HomedFragment = {
  id: string; title: string; kind: string; factType: string; capturedAt: string; excerpt: string; href: string;
};
const fields = (value: unknown) => isPlainObject(value) ? value : {};
const label = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const key = (value: string) => value.normalize('NFKC').toLowerCase().trim();
const kinds = new Map([
  ['photo', '照片'], ['image', '照片'], ['pdf', '文档'], ['voice', '口述'], ['audio', '口述'], ['url', '链接'], ['text', '文字'],
]);

function permitsLearningFragment(fact: FragmentFact, asOfMs: number) {
  const { purpose, purposePreset, d06Tier } = fact;
  if (!purpose || fact.archived || fact.revoked || fact.tombstoned) return false;
  if (!permitsConceptEvidence({ purpose, purposePreset, d06Tier })) return false;
  if (!permitsConceptEvidence({ purpose }, fact.data)) return false;
  const data = fields(fact.data);
  if (fact.type === 'activity.intakeDocument' && data.purposePreset !== 'learning') return false;
  if (data.expiresAt !== undefined && !(Date.parse(label(data.expiresAt)) > asOfMs)) return false;
  return data.expiresAtMs === undefined || (typeof data.expiresAtMs === 'number' && data.expiresAtMs > asOfMs);
}

/** 原件与交入凭据是一份材料。先核对双方用途，再允许读取标题和正文。 */
export function learningMaterialIds(facts: Iterable<FragmentFact>, asOfMs: number, held?: ReadonlySet<string>) {
  const allowed = new Set<string>();
  const denied = new Set<string>();
  const documents = new Map<string, string>();
  const originals = new Set<string>();
  for (const fact of facts) {
    if (!fragmentTypes.includes(fact.type)) continue;
    const ok = !held?.has(fact.id) && permitsLearningFragment(fact, asOfMs);
    if (fact.type === 'activity.intakeDocument') {
      const id = label(fields(fact.data).materialId);
      if (!id) continue;
      if (ok) documents.set(fact.id, id);
      else denied.add(id);
    } else if (ok) {
      allowed.add(fact.id);
      if (fact.type === 'activity.textMaterial') originals.add(fact.id);
    }
  }
  for (const id of denied) allowed.delete(id);
  for (const [doc, id] of documents) if (allowed.has(id) && originals.has(id)) allowed.add(doc);
  return allowed;
}

export function recentCapture(data: unknown, asOfMs: number) {
  const value = fields(data);
  const raw = value.capturedAt ?? value.savedAt ?? value.createdAt ?? value.recordedAt;
  if (typeof raw !== 'string') return;
  try {
    const at = Date.parse(requireIso(raw, '交入时间'));
    if (at >= asOfMs - HOMING_WINDOW_MS && at <= asOfMs) return new Date(at).toISOString();
  } catch { return; }
  return undefined;
}

export function fragmentPreview(raw: unknown) {
  const data = fields(raw);
  const unit = fields(data.unit);
  const title = label(data.title) || label(unit.title);
  const blocks = Array.isArray(unit.blocks) ? unit.blocks : [];
  const source = blocks.map(block => fields(fields(block).body))
    .find(body => body.layer === 'source' && body.status === 'known' && label(body.text));
  const text = label(data.text) || label(data.excerpt) || label(source?.text);
  return { title, text };
}

export function recentLearningFragments(facts: ReadonlyMap<string, FragmentFact>, asOfMs: number, held?: ReadonlySet<string>) {
  const allowed = learningMaterialIds(facts.values(), asOfMs, held);
  const documents = new Map<string, FragmentFact>();
  for (const id of allowed) {
    const fact = facts.get(id)!;
    if (fact.type === 'activity.intakeDocument') documents.set(label(fields(fact.data).materialId), fact);
  }
  const result: { item: HomedFragment; documentId?: string; discipline?: string | undefined }[] = [];
  for (const id of allowed) {
    const fact = facts.get(id)!;
    if (fact.type === 'activity.intakeDocument') continue;
    const doc = documents.get(id);
    if (doc && fact.type !== 'activity.textMaterial') continue;
    const data = fields(fact.data);
    const intake = fields(doc?.data);
    const capturedAt = recentCapture(data, asOfMs);
    if (!capturedAt || data.handledAt || intake.handledAt || data.processedByLearner === true) continue;
    const original = fields(intake.original);
    const kind = label(original.mediaType).startsWith('image/') ? '照片'
      : kinds.get(label(original.kind ?? data.kind)) ?? (doc ? '文档' : '文字');
    const preview = fragmentPreview(data);
    const title = safeSlice(preview.title || label(intake.title) || kind, 120);
    const excerpt = safeSlice(preview.text || label(fields(intake.extraction).text), 240);
    const item = { id, title, kind, factType: fact.type, capturedAt, excerpt, href: '/materials/saved/' + encodeURIComponent(id) };
    result.push({ item, discipline: extractDiscipline(data) ?? extractDiscipline(intake), ...(doc && { documentId: doc.id }) });
  }
  return result.sort((a, b) => a.item.capturedAt.localeCompare(b.item.capturedAt) || a.item.id.localeCompare(b.item.id));
}

/** 显式关联优先。标题只在学科相容、唯一命中时补位，不以正文猜测归属。 */
export function matchRecentFragments(concepts: readonly FragmentConcept[], fragments: ReturnType<typeof recentLearningFragments>) {
  const groups = new Map<string, HomedFragment[]>();
  for (const { item, documentId, discipline } of fragments) {
    const includes = (ids: ReadonlySet<string>) => ids.has(item.id) || Boolean(documentId && ids.has(documentId));
    const linked = concepts.filter(c => includes(c.linkedIds));
    const candidates = (linked.length ? linked : concepts).filter(c => {
      if (discipline && c.discipline && key(discipline) !== key(c.discipline)) return false;
      if (linked.length) return true;
      const title = key(item.title);
      return [c.title, ...c.aliases ?? []].some(name => {
        const term = key(name);
        return term && (title === term || (term.length >= 2 && title.includes(term)));
      });
    });
    if (!linked.length && candidates.length !== 1) continue;
    for (const c of candidates) {
      if (includes(c.absorbedIds)) continue;
      const items = groups.get(c.id) ?? [];
      items.push(item);
      groups.set(c.id, items);
    }
  }
  return groups;
}

export function projectRecentHomedFragments(items: readonly HomedFragment[] | undefined) {
  return items && items.length >= 2 ? { items } : null;
}
