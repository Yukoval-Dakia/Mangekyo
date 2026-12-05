import { AUTHORITY_TIER_RANK, type AuthorityTier } from './exam-spec.ts';

export const SOURCE_RECONCILER_VERSION = 'source_reconciler@1' as const;

export type SourceMaterialKind =
  | 'official_syllabus'
  | 'textbook'
  | 'teacher_ppt'
  | 'coaching_handout'
  | 'learner_note';

export type SourceTermEntry = {
  readonly symbol?: string | undefined;
  readonly term: string;
  readonly definition: string;
};

export type ChapterSourceSection = {
  readonly heading: string;
  readonly summary: string;
  readonly terms?: readonly SourceTermEntry[] | undefined;
  readonly scopeStatus?: 'required' | 'optional' | 'excluded' | undefined;
  readonly scopeNote?: string | undefined;
};

export type ChapterSourceMaterial = {
  readonly id: string;
  readonly title: string;
  readonly kind: SourceMaterialKind;
  readonly authorityTier?: AuthorityTier | undefined;
  readonly sections: readonly ChapterSourceSection[];
};

export type ReconciledSpineSection = {
  readonly sectionKey: string;
  readonly canonicalHeading: string;
  readonly authoritativeSourceId: string;
  readonly contributingSourceIds: readonly string[];
  readonly unifiedSummary: string;
  readonly variantHeadings: readonly string[];
};

export type NotationConflict = {
  readonly term: string;
  readonly authoritativeSourceId: string;
  readonly recommendedSymbol: string | null;
  readonly recommendedDefinition: string;
  readonly variants: readonly {
    readonly sourceId: string;
    readonly sourceTitle: string;
    readonly symbol: string | null;
    readonly definition: string;
  }[];
};

export type ScopeConflict = {
  readonly heading: string;
  readonly authoritativeSourceId: string;
  readonly authoritativeScope: 'required' | 'optional' | 'excluded';
  readonly conflictingSourceId: string;
  readonly conflictingScope: 'required' | 'optional' | 'excluded';
  readonly note: string;
};

export type SourceReconciliationResult = {
  readonly methodVersion: typeof SOURCE_RECONCILER_VERSION;
  readonly chapterTitle: string;
  readonly status: 'reconciled' | 'single_source';
  readonly sourceOrder: readonly {
    readonly id: string;
    readonly title: string;
    readonly kind: SourceMaterialKind;
    readonly priority: number;
  }[];
  readonly spine: readonly ReconciledSpineSection[];
  readonly notationDiffs: readonly NotationConflict[];
  readonly scopeDiffs: readonly ScopeConflict[];
};

const KIND_PRIORITY: Readonly<Record<SourceMaterialKind, number>> = {
  official_syllabus: 5,
  textbook: 4,
  teacher_ppt: 3,
  coaching_handout: 2,
  learner_note: 1,
};

function priorityOf(material: Pick<ChapterSourceMaterial, 'kind' | 'authorityTier'>): number {
  if (material.authorityTier) return AUTHORITY_TIER_RANK[material.authorityTier];
  return KIND_PRIORITY[material.kind];
}

function normalizeKey(raw: string): string {
  return raw.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function charBigrams(raw: string): Set<string> {
  const norm = normalizeKey(raw);
  const out = new Set<string>();
  if (norm.length <= 2) {
    if (norm) out.add(norm);
    return out;
  }
  for (let i = 0; i < norm.length - 1; i += 1) {
    out.add(norm.slice(i, i + 2));
  }
  return out;
}

function headingSimilarity(left: string, right: string): number {
  const a = charBigrams(left);
  const b = charBigrams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const token of a) {
    if (b.has(token)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

/**
 * Reconciles >= 2 heterogeneous chapter materials (syllabus, textbook, PPT, handouts, notes)
 * into a unified spine + notation/definition & scope conflict tables using provenance precedence.
 */
export function reconcileChapterSources(
  chapterTitle: string,
  materials: readonly ChapterSourceMaterial[],
): SourceReconciliationResult {
  const ordered = [...materials].sort((a, b) => priorityOf(b) - priorityOf(a));
  const sourceOrder = ordered.map(m => ({
    id: m.id,
    title: m.title,
    kind: m.kind,
    priority: priorityOf(m),
  }));
  if (ordered.length < 2) {
    const only = ordered[0];
    return {
      methodVersion: SOURCE_RECONCILER_VERSION,
      chapterTitle,
      status: 'single_source',
      sourceOrder,
      spine: only
        ? only.sections.map((sec, idx) => ({
            sectionKey: `sec-${idx + 1}`,
            canonicalHeading: sec.heading,
            authoritativeSourceId: only.id,
            contributingSourceIds: [only.id],
            unifiedSummary: sec.summary,
            variantHeadings: [],
          }))
        : [],
      notationDiffs: [],
      scopeDiffs: [],
    };
  }

  type Group = {
    canonicalHeading: string;
    authoritativeSourceId: string;
    authoritativeScope: 'required' | 'optional' | 'excluded';
    unifiedSummary: string;
    contributing: Set<string>;
    variantHeadings: Set<string>;
    scopes: { sourceId: string; scope: 'required' | 'optional' | 'excluded'; note?: string | undefined }[];
  };

  const groups: Group[] = [];
  const termBuckets = new Map<string, {
    canonicalTerm: string;
    entries: { sourceId: string; sourceTitle: string; priority: number; symbol: string | null; definition: string }[];
  }>();

  for (const material of ordered) {
    const prio = priorityOf(material);
    for (const sec of material.sections) {
      let target = groups.find(
        g => normalizeKey(g.canonicalHeading) === normalizeKey(sec.heading)
          || headingSimilarity(g.canonicalHeading, sec.heading) >= 0.55,
      );
      const scope = sec.scopeStatus ?? 'required';
      if (!target) {
        target = {
          canonicalHeading: sec.heading,
          authoritativeSourceId: material.id,
          authoritativeScope: scope,
          unifiedSummary: sec.summary,
          contributing: new Set([material.id]),
          variantHeadings: new Set(),
          scopes: [{ sourceId: material.id, scope, ...(sec.scopeNote ? { note: sec.scopeNote } : {}) }],
        };
        groups.push(target);
      } else {
        target.contributing.add(material.id);
        if (sec.heading.trim() !== target.canonicalHeading.trim()) {
          target.variantHeadings.add(sec.heading.trim());
        }
        target.scopes.push({ sourceId: material.id, scope, ...(sec.scopeNote ? { note: sec.scopeNote } : {}) });
      }

      for (const termEntry of sec.terms ?? []) {
        const key = normalizeKey(termEntry.term);
        if (!key) continue;
        const bucket = termBuckets.get(key) ?? { canonicalTerm: termEntry.term.trim(), entries: [] };
        bucket.entries.push({
          sourceId: material.id,
          sourceTitle: material.title,
          priority: prio,
          symbol: termEntry.symbol?.trim() || null,
          definition: termEntry.definition.trim(),
        });
        termBuckets.set(key, bucket);
      }
    }
  }

  const spine: ReconciledSpineSection[] = groups.map((g, idx) => ({
    sectionKey: `sec-${idx + 1}`,
    canonicalHeading: g.canonicalHeading,
    authoritativeSourceId: g.authoritativeSourceId,
    contributingSourceIds: [...g.contributing],
    unifiedSummary: g.unifiedSummary,
    variantHeadings: [...g.variantHeadings],
  }));

  const notationDiffs: NotationConflict[] = [];
  for (const bucket of termBuckets.values()) {
    const bySource = new Map<string, (typeof bucket.entries)[number]>();
    for (const entry of bucket.entries) {
      if (!bySource.has(entry.sourceId)) bySource.set(entry.sourceId, entry);
    }
    const unique = [...bySource.values()].sort((a, b) => b.priority - a.priority);
    if (unique.length < 2) continue;
    const symbols = new Set(unique.map(u => u.symbol ?? ''));
    const defs = new Set(unique.map(u => normalizeKey(u.definition)));
    if (symbols.size > 1 || defs.size > 1) {
      const top = unique[0]!;
      notationDiffs.push({
        term: bucket.canonicalTerm,
        authoritativeSourceId: top.sourceId,
        recommendedSymbol: top.symbol,
        recommendedDefinition: top.definition,
        variants: unique.map(u => ({
          sourceId: u.sourceId,
          sourceTitle: u.sourceTitle,
          symbol: u.symbol,
          definition: u.definition,
        })),
      });
    }
  }

  const scopeDiffs: ScopeConflict[] = [];
  for (const g of groups) {
    for (const sc of g.scopes) {
      if (sc.sourceId === g.authoritativeSourceId) continue;
      if (sc.scope !== g.authoritativeScope) {
        scopeDiffs.push({
          heading: g.canonicalHeading,
          authoritativeSourceId: g.authoritativeSourceId,
          authoritativeScope: g.authoritativeScope,
          conflictingSourceId: sc.sourceId,
          conflictingScope: sc.scope,
          note: sc.note ?? `权威来源口径为「${g.authoritativeScope}」，但次级资料标为「${sc.scope}」。`,
        });
      }
    }
  }

  return {
    methodVersion: SOURCE_RECONCILER_VERSION,
    chapterTitle,
    status: 'reconciled',
    sourceOrder,
    spine,
    notationDiffs,
    scopeDiffs,
  };
}

export type ReadingDifference = {
  readonly kind: 'material_conflict' | 'scope_difference';
  readonly conditions: readonly [string, string];
  readonly action: string;
};

export function selectReadingSource<T extends {
  material: Parameters<typeof priorityOf>[0]; heading: string; alignedHeading: string; key: string;
}>(candidates: readonly T[]): T | undefined {
  const similarities = candidates.map(item => ({ item, similarity: headingSimilarity(item.alignedHeading, item.heading) }));
  return similarities.filter(({ similarity }) => similarity >= 0.55)
    .sort((a, b) => priorityOf(b.item.material) - priorityOf(a.item.material) ||
      b.similarity - a.similarity ||
      a.item.key.localeCompare(b.item.key))[0]?.item;
}

const units = new Map<string, readonly [string, number]>([
  ['m/s', ['speed', 1]], ['km/h', ['speed', 5 / 18]], ['m/s2', ['acceleration', 1]],
  ['m', ['length', 1]], ['cm', ['length', 0.01]], ['mm', ['length', 0.001]], ['km', ['length', 1000]],
  ['kg', ['mass', 1]], ['g', ['mass', 0.001]], ['s', ['time', 1]], ['min', ['time', 60]], ['h', ['time', 3600]],
]);
const readingText = (value: string) => value.normalize('NFKC').replace(/−/g, '-').replace(/\s+/g, ' ').trim();
const scalar = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([\p{L}/²\d]+)?$/u;

function readingClaim(quote: string) {
  // Require an explicit scope, conditions and one closed claim in the pinned text.
  const text = readingText(quote.trim().replace(/\r?\n/g, ';'));
  const explicit = /^(?:范围|考纲)\s*:\s*([^;]+);\s*(?:条件|适用条件)\s*:\s*([^;]+);\s*([^=;]+?)\s*=\s*([^;]+?)\s*[。.]?$/u;
  const prose = /^在(?:《([^》]+)》|([^,;]+?))范围内,\s*当([^,;]+)时,\s*([^,;=]+?)(?:等于|为|=)([^,;]+?)\s*[。.]?$/u;
  const marked = explicit.exec(text);
  const sentence = marked ? null : prose.exec(text);
  const [scope, condition, rawObject, value] = marked ? marked.slice(1) :
    sentence ? [sentence[1] ?? sentence[2], ...sentence.slice(3)] : [];
  if (!scope?.trim() || !condition?.trim() || !rawObject || !value) return;
  const object = rawObject.replace(/\s*\([\p{L}][\p{L}\d_]{0,7}\)\s*$/u, '').trim();
  return object ? { scope: scope.trim(), condition: condition.trim(), object, value: value.trim() } : undefined;
}

function canonicalQuantity(raw: string) {
  const match = scalar.exec(raw);
  if (!match) return;
  const unit = match[2] ? units.get(match[2]) : ['scalar', 1] as const;
  const amount = Number(match[1]) * (unit?.[1] ?? NaN);
  return unit && Number.isFinite(amount) ? { dimension: unit[0], amount } : undefined;
}
function incompatibleValues(left: string, right: string) {
  const a = canonicalQuantity(left), b = canonicalQuantity(right);
  if (a && b && a.dimension === b.dimension) {
    return Math.abs(a.amount - b.amount) > 1e-9 * Math.max(Math.abs(a.amount), Math.abs(b.amount), 1);
  }
  const opposites = new Map([['成立', '不成立'], ['包含', '不包含'], ['必考', '不考'], ['required', 'excluded']]);
  return opposites.get(left) === right || opposites.get(right) === left;
}
function differentQualifiers(left: string, right: string, dimensions: readonly string[]) {
  const [dimension, value, extra] = left.split('=');
  const [other, otherValue, otherExtra] = right.split('=');
  return Boolean(dimension && dimension === other && dimensions.includes(dimension) && value && otherValue &&
    extra === undefined && otherExtra === undefined);
}
/** Only proven differences between claims in exact, aligned quotations. */
export function compareReadingPassages(
  left: { readonly conceptId: string; readonly quote: string }, right: typeof left,
): ReadingDifference | null {
  if (!left.conceptId || left.conceptId !== right.conceptId || left.quote.length > 4000 || right.quote.length > 4000) return null;
  const a = readingClaim(left.quote);
  const b = readingClaim(right.quote);
  if (!a || !b || a.object !== b.object || !incompatibleValues(a.value, b.value)) return null;
  const conditions = [`${a.scope} · ${a.condition}`, `${b.scope} · ${b.condition}`] as const;
  if (a.condition === b.condition && a.scope === b.scope) {
    return { kind: 'material_conflict', conditions, action: '按当前题设核对两处原文和适用条件。' };
  }
  if ((a.condition === b.condition || differentQualifiers(a.condition, b.condition, ['介质', '模式', '模型', '情形'])) &&
      (a.scope === b.scope || differentQualifiers(a.scope, b.scope, ['地区', '考试地区', '日期', '考试日期', '考纲', '版本', '纳入范围']))) {
    return { kind: 'scope_difference', conditions, action: '按当前学习目标选用对应范围的资料。' };
  }
  return null;
}
