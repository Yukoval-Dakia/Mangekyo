import { AUTHORITY_TIER_RANK, type AuthorityTier } from './exam-spec.ts';
import { getOrInit } from './content-guard.ts';
import { charBigramJaccard, compact, normalizeTextKey } from './parse.ts';

export const SOURCE_RECONCILER_VERSION = 'source_reconciler@1' as const;
export type SourceMaterialKind = 'official_syllabus' | 'textbook' | 'teacher_ppt' | 'coaching_handout' | 'learner_note';
type Scope = 'required' | 'optional' | 'excluded';
export type SourceTermEntry = { readonly symbol?: string | undefined; readonly term: string; readonly definition: string };
export type ChapterSourceSection = {
  readonly heading: string; readonly summary: string; readonly terms?: readonly SourceTermEntry[] | undefined;
  readonly scopeStatus?: Scope | undefined; readonly scopeNote?: string | undefined;
};
export type ChapterSourceMaterial = {
  readonly id: string; readonly title: string; readonly kind: SourceMaterialKind;
  readonly authorityTier?: AuthorityTier | undefined; readonly sections: readonly ChapterSourceSection[];
};
export type ReconciledSpineSection = {
  readonly sectionKey: string; readonly canonicalHeading: string; readonly authoritativeSourceId: string;
  readonly authoritativeScope?: Scope | undefined;
  readonly contributingSourceIds: readonly string[]; readonly unifiedSummary: string; readonly variantHeadings: readonly string[];
};
export type NotationConflict = {
  readonly term: string; readonly authoritativeSourceId: string;
  readonly recommendedSymbol: string | null; readonly recommendedDefinition: string;
  readonly variants: readonly { readonly sourceId: string; readonly sourceTitle: string; readonly symbol: string | null; readonly definition: string }[];
};
export type ScopeConflict = {
  readonly heading: string; readonly authoritativeSourceId: string; readonly authoritativeScope: Scope;
  readonly conflictingSourceId: string; readonly conflictingScope: Scope; readonly note: string;
};
export type SourceReconciliationResult = {
  readonly methodVersion: typeof SOURCE_RECONCILER_VERSION; readonly chapterTitle: string;
  readonly status: 'reconciled' | 'single_source';
  readonly sourceOrder: readonly { readonly id: string; readonly title: string; readonly kind: SourceMaterialKind; readonly priority: number }[];
  readonly spine: readonly ReconciledSpineSection[]; readonly notationDiffs: readonly NotationConflict[];
  readonly scopeDiffs: readonly ScopeConflict[];
};

const KIND_PRIORITY: Readonly<Record<SourceMaterialKind, number>> = {
  official_syllabus: 5, textbook: 4, teacher_ppt: 3, coaching_handout: 2, learner_note: 1,
};
const priorityOf = (m: Pick<ChapterSourceMaterial, 'kind' | 'authorityTier'>) =>
  m.authorityTier ? AUTHORITY_TIER_RANK[m.authorityTier] : KIND_PRIORITY[m.kind];

/** Reconciles heterogeneous chapter materials into a unified spine + notation & scope conflict tables. */
export function reconcileChapterSources(chapterTitle: string, materials: readonly ChapterSourceMaterial[]): SourceReconciliationResult {
  const ordered = [...materials].sort((a, b) => priorityOf(b) - priorityOf(a));
  const sourceOrder = ordered.map(m => ({ id: m.id, title: m.title, kind: m.kind, priority: priorityOf(m) }));
  if (ordered.length < 2) {
    const only = ordered[0];
    return {
      methodVersion: SOURCE_RECONCILER_VERSION, chapterTitle, status: 'single_source', sourceOrder,
      spine: only ? only.sections.map((sec, idx) => ({
        sectionKey: `sec-${idx + 1}`, canonicalHeading: sec.heading, authoritativeSourceId: only.id,
        ...compact({ authoritativeScope: sec.scopeStatus }),
        contributingSourceIds: [only.id], unifiedSummary: sec.summary, variantHeadings: [],
      })) : [],
      notationDiffs: [], scopeDiffs: [],
    };
  }
  const groups: {
    canonicalHeading: string; authoritativeSourceId: string; authoritativeScope?: Scope;
    authoritativeScopeSourceId?: string; unifiedSummary: string;
    contributing: Set<string>; variantHeadings: Set<string>; scopes: { sourceId: string; scope: Scope; note?: string | undefined }[];
  }[] = [];
  const termBuckets = new Map<string, { canonicalTerm: string; bySource: Map<string, { sourceId: string; sourceTitle: string; priority: number; symbol: string | null; definition: string }> }>();

  for (const material of ordered) {
    const priority = priorityOf(material);
    for (const sec of material.sections) {
      const target = groups.find(g => normalizeTextKey(g.canonicalHeading) === normalizeTextKey(sec.heading) || charBigramJaccard(g.canonicalHeading, sec.heading) >= 0.55);
      const scopeEntry = sec.scopeStatus
        ? { sourceId: material.id, scope: sec.scopeStatus, ...compact({ note: sec.scopeNote || undefined }) }
        : undefined;
      if (!target) {
        groups.push({
          canonicalHeading: sec.heading, authoritativeSourceId: material.id,
          ...(scopeEntry ? { authoritativeScope: scopeEntry.scope, authoritativeScopeSourceId: material.id } : {}),
          unifiedSummary: sec.summary, contributing: new Set([material.id]), variantHeadings: new Set(),
          scopes: scopeEntry ? [scopeEntry] : [],
        });
      } else {
        target.contributing.add(material.id);
        if (sec.heading.trim() !== target.canonicalHeading.trim()) target.variantHeadings.add(sec.heading.trim());
        if (scopeEntry) {
          if (!target.authoritativeScope) {
            target.authoritativeScope = scopeEntry.scope;
            target.authoritativeScopeSourceId = material.id;
          }
          target.scopes.push(scopeEntry);
        }
      }
      for (const entry of sec.terms ?? []) {
        const k = normalizeTextKey(entry.term);
        if (!k) continue;
        const bucket = getOrInit(termBuckets, k, () => ({ canonicalTerm: entry.term.trim(), bySource: new Map() }));
        if (!bucket.bySource.has(material.id)) {
          bucket.bySource.set(material.id, {
            sourceId: material.id, sourceTitle: material.title, priority,
            symbol: entry.symbol?.trim() || null, definition: entry.definition.trim(),
          });
        }
      }
    }
  }
  const spine: ReconciledSpineSection[] = groups.map((g, idx) => ({
    sectionKey: `sec-${idx + 1}`, canonicalHeading: g.canonicalHeading, authoritativeSourceId: g.authoritativeSourceId,
    ...compact({ authoritativeScope: g.authoritativeScope }),
    contributingSourceIds: [...g.contributing], unifiedSummary: g.unifiedSummary, variantHeadings: [...g.variantHeadings],
  }));
  const notationDiffs: NotationConflict[] = [...termBuckets.values()].flatMap(bucket => {
    const unique = [...bucket.bySource.values()].sort((a, b) => b.priority - a.priority);
    if (unique.length < 2 || (new Set(unique.map(u => u.symbol ?? '')).size <= 1 && new Set(unique.map(u => normalizeTextKey(u.definition))).size <= 1)) return [];
    const top = unique[0]!;
    return [{
      term: bucket.canonicalTerm, authoritativeSourceId: top.sourceId, recommendedSymbol: top.symbol, recommendedDefinition: top.definition,
      variants: unique.map(({ sourceId, sourceTitle, symbol, definition }) => ({ sourceId, sourceTitle, symbol, definition })),
    }];
  });
  const scopeDiffs: ScopeConflict[] = groups.flatMap(g => {
    const authScope = g.authoritativeScope;
    const authSourceId = g.authoritativeScopeSourceId;
    if (!authScope || !authSourceId) return [];
    return g.scopes.filter(sc => sc.sourceId !== authSourceId && sc.scope !== authScope).map(sc => ({
      heading: g.canonicalHeading, authoritativeSourceId: authSourceId, authoritativeScope: authScope,
      conflictingSourceId: sc.sourceId, conflictingScope: sc.scope,
      note: sc.note ?? `权威来源口径为「${authScope}」，但次级资料标为「${sc.scope}」。`,
    }));
  });
  return { methodVersion: SOURCE_RECONCILER_VERSION, chapterTitle, status: 'reconciled', sourceOrder, spine, notationDiffs, scopeDiffs };
}

export function quoteAtOffsets(text: string, start: number, end: number): string | undefined {
  return start >= 0 && start < end && end <= text.length ? text.slice(start, end) : undefined;
}

export type ReadingDifference = { readonly kind: 'material_conflict' | 'scope_difference'; readonly conditions: readonly [string, string]; readonly action: string };

export const selectReadingSource = <T extends { material: Parameters<typeof priorityOf>[0]; heading: string; alignedHeading: string; key: string }>(
  candidates: readonly T[],
): T | undefined => candidates.map(item => ({ item, similarity: charBigramJaccard(item.alignedHeading, item.heading) }))
  .filter(({ similarity }) => similarity >= 0.55)
  .sort((a, b) => priorityOf(b.item.material) - priorityOf(a.item.material) || b.similarity - a.similarity || a.item.key.localeCompare(b.item.key))[0]?.item;

const units = new Map<string, readonly [string, number]>([
  ['m/s', ['speed', 1]], ['km/h', ['speed', 5 / 18]], ['m/s2', ['acceleration', 1]],
  ['m', ['length', 1]], ['cm', ['length', 0.01]], ['mm', ['length', 0.001]], ['km', ['length', 1000]],
  ['kg', ['mass', 1]], ['g', ['mass', 0.001]], ['s', ['time', 1]], ['min', ['time', 60]], ['h', ['time', 3600]],
]);
const opposites = new Map([['成立', '不成立'], ['包含', '不包含'], ['必考', '不考'], ['required', 'excluded']]);
const scalar = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([\p{L}/²\d]+)?$/u;

function readingClaim(quote: string) {
  const txt = quote.trim().replace(/\r?\n/g, ';').normalize('NFKC').replace(/−/g, '-').replace(/\s+/g, ' ').trim();
  const marked = /^(?:范围|考纲)\s*:\s*([^;]+);\s*(?:条件|适用条件)\s*:\s*([^;]+);\s*([^=;]+?)\s*=\s*([^;]+?)\s*[。.]?$/u.exec(txt);
  const [scope, condition, rawObject, value] = marked ? marked.slice(1) : [];
  const object = rawObject?.replace(/\s*\([\p{L}][\p{L}\d_]{0,7}\)\s*$/u, '').trim();
  return scope?.trim() && condition?.trim() && object && value
    ? { scope: scope.trim(), condition: condition.trim(), object, value: value.trim() } : undefined;
}

function incompatibleValues(left: string, right: string) {
  const quantity = (raw: string) => {
    const m = scalar.exec(raw);
    const unit = m ? (m[2] ? units.get(m[2]) : ['scalar', 1] as const) : undefined;
    const amount = m && unit ? Number(m[1]) * unit[1] : NaN;
    return unit && Number.isFinite(amount) ? { dimension: unit[0], amount } : undefined;
  };
  const a = quantity(left);
  const b = quantity(right);
  return a && b && a.dimension === b.dimension
    ? Math.abs(a.amount - b.amount) > 1e-9 * Math.max(Math.abs(a.amount), Math.abs(b.amount), 1)
    : opposites.get(left) === right || opposites.get(right) === left;
}

function differentQualifiers(left: string, right: string, dimensions: readonly string[]) {
  const [dim, val, extra] = left.split('=');
  const [other, otherVal, otherExtra] = right.split('=');
  return Boolean(dim && dim === other && dimensions.includes(dim) && val && otherVal && extra === undefined && otherExtra === undefined);
}

/** Only proven differences between claims in exact, aligned quotations. */
export function compareReadingPassages(left: { readonly conceptId: string; readonly quote: string }, right: typeof left): ReadingDifference | null {
  if (!left.conceptId || left.conceptId !== right.conceptId || left.quote.length > 4000 || right.quote.length > 4000) return null;
  const a = readingClaim(left.quote);
  const b = readingClaim(right.quote);
  if (!a || !b || a.object !== b.object || !incompatibleValues(a.value, b.value)) return null;
  const conditions = [`${a.scope} · ${a.condition}`, `${b.scope} · ${b.condition}`] as const;
  if (a.condition === b.condition && a.scope === b.scope) return { kind: 'material_conflict', conditions, action: '按当前题设核对两处原文和适用条件。' };
  if ((a.condition === b.condition || differentQualifiers(a.condition, b.condition, ['介质', '模式', '模型', '情形'])) &&
      (a.scope === b.scope || differentQualifiers(a.scope, b.scope, ['地区', '考试地区', '日期', '考试日期', '考纲', '版本', '纳入范围']))) {
    return { kind: 'scope_difference', conditions, action: '按当前学习目标选用对应范围的资料。' };
  }
  return null;
}
