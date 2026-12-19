import { cosineSimilarity as vectorCosine, factId, type FactId } from '@mangekyo/kernel';
import { compareText, entityRedirectTarget, indexLatestById, purposeAllowed, pushMapValue } from './content-guard.ts';
import { conceptNameKey, normalizeKnowledgeName, type KnowledgeEntityKind } from './knowledge-entity.ts';
import { assetType } from './asset-contract.ts';
import { workspaceEntryType } from './knowledge-edge.ts';
import { compact, isPlainObject } from './parse.ts';

export type EntityEmbedding = { readonly model: string; readonly vector: readonly number[] };
export type ResolvableEntityInput = {
  readonly discipline?: string;
  readonly id: FactId;
  readonly kind: KnowledgeEntityKind;
  readonly canonicalName: string;
  readonly aliases?: readonly string[];
  readonly embedding?: EntityEmbedding | null;
  readonly merged_into?: FactId | null;
  readonly mergedInto?: FactId | null;
  readonly sourceKind?: string;
  readonly purpose?: readonly string[];
  readonly revoked?: boolean;
  readonly referenceCount?: number;
};
export type EntityResolutionDecision = 'exact_link' | 'semantic_link' | 'needs_agent_disambiguation' | 'create_new';
export type EntityResolutionCandidate = {
  readonly entityId: FactId;
  readonly canonicalName: string;
  readonly kind: KnowledgeEntityKind;
  readonly score: number;
  readonly lexicalScore: number;
  readonly embeddingScore: number | null;
  readonly embeddingModel?: string;
  readonly matchedName: string;
  readonly matchedBy: 'canonical' | 'alias';
  readonly redirectChain: readonly FactId[];
  readonly reasons: readonly string[];
};
export type EntityResolutionResult = {
  readonly decision: EntityResolutionDecision;
  readonly queryName: string;
  readonly normalizedQuery: string;
  readonly targetId: FactId | null;
  readonly score: number;
  readonly redirectChain: readonly FactId[];
  readonly candidates: readonly EntityResolutionCandidate[];
  readonly reasons: readonly string[];
  readonly excludedCount: number;
};
export type DuplicateEntityCandidate = {
  readonly pairKey: string;
  readonly kind: KnowledgeEntityKind;
  readonly leftId: FactId;
  readonly rightId: FactId;
  readonly leftName: string;
  readonly rightName: string;
  readonly recommendedKeepId: FactId;
  readonly recommendedMergeId: FactId;
  readonly score: number;
  readonly lexicalScore: number;
  readonly embeddingScore: number | null;
  readonly crossSource: boolean;
  readonly sources: readonly string[];
  readonly reasons: readonly string[];
};
export type EntityRedirectResult = {
  readonly startId: FactId;
  readonly finalId: FactId | null;
  readonly finalEntity: ResolvableEntityInput | null;
  readonly redirectChain: readonly FactId[];
  readonly cycleDetected: boolean;
  readonly missingTargetId?: FactId;
  readonly kindMismatch?: boolean;
};
export type EntityResolutionThresholds = {
  readonly semanticLink?: number;
  readonly disambiguation?: number;
  readonly ambiguityMargin?: number;
  readonly maxCandidates?: number;
  readonly lexicalWeight?: number;
  readonly embeddingWeight?: number;
};
export type ResolveKnowledgeEntityQuery = {
  readonly discipline?: string;
  readonly kind: KnowledgeEntityKind;
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly embedding?: EntityEmbedding | null;
  readonly requiredPurpose?: string;
  readonly revokedIds?: ReadonlySet<FactId>;
  readonly thresholds?: EntityResolutionThresholds;
};
export type ProposalConceptSnapshot = {
  readonly factsById: ReadonlyMap<string, { readonly type: string; readonly data: unknown }>;
};
export type ProposalConceptResolutionInput = {
  readonly need: string;
  readonly coverage: readonly string[];
  readonly conceptIds?: readonly string[];
};
export type DuplicateEntityScanOptions = {
  readonly minScore?: number;
  readonly requiredPurpose?: string;
  readonly revokedIds?: ReadonlySet<FactId>;
  readonly lexicalWeight?: number;
  readonly embeddingWeight?: number;
  readonly kinds?: readonly KnowledgeEntityKind[];
};

type EntityNameEntry = { readonly name: string; readonly normalized: string; readonly matchedBy: 'canonical' | 'alias' };
type EligibleEntry = {
  readonly entry: ResolvableEntityInput;
  readonly target: ResolvableEntityInput;
  readonly redirectChain: readonly FactId[];
};

const SCORE_SCALE = 1_000_000;
const DEFAULTS = {
  semanticLink: 0.86,
  disambiguation: 0.55,
  ambiguityMargin: 0.05,
  maxCandidates: 5,
  lexicalWeight: 0.35,
  embeddingWeight: 0.65,
  duplicateMinScore: 0.72,
} as const;

const roundScore = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * SCORE_SCALE) / SCORE_SCALE;
const isEligible = (entity: ResolvableEntityInput, purpose?: string, revokedIds?: ReadonlySet<FactId>) =>
  entity.revoked !== true && revokedIds?.has(entity.id) !== true && purposeAllowed(entity.purpose, purpose);
const isValidEmbedding = (emb: EntityEmbedding | null | undefined): emb is EntityEmbedding =>
  Boolean(
    emb &&
      typeof emb.model === 'string' &&
      emb.model.trim() &&
      Array.isArray(emb.vector) &&
      emb.vector.length &&
      emb.vector.every(v => typeof v === 'number' && Number.isFinite(v)) &&
      emb.vector.some(v => v !== 0),
  );
const nameKindLabel = (matchedBy: 'canonical' | 'alias') => (matchedBy === 'canonical' ? '规范名' : '别名');
const sortCandidates = (candidates: Iterable<EntityResolutionCandidate>) =>
  [...candidates].sort((l, r) => r.score - l.score || r.lexicalScore - l.lexicalScore || compareText(l.entityId, r.entityId));

export function cosineSimilarity(left: EntityEmbedding | null | undefined, right: EntityEmbedding | null | undefined): number | null {
  if (
    !isValidEmbedding(left) ||
    !isValidEmbedding(right) ||
    left.model.trim() !== right.model.trim() ||
    left.vector.length !== right.vector.length
  )
    return null;
  return roundScore(vectorCosine(left.vector, right.vector));
}

function buildNgramBag(chars: readonly string[], unigramOnly: boolean) {
  const grams =
    unigramOnly || chars.length === 1
      ? chars
      : chars.length === 2
        ? [chars[0]! + chars[1]!]
        : [...chars.slice(0, -2).map((c, i) => c + chars[i + 1]! + chars[i + 2]!), ...chars.slice(0, -1).map((c, i) => c + chars[i + 1]!)];
  const counts = new Map<string, number>();
  for (const g of grams) counts.set(g, (counts.get(g) ?? 0) + 1);
  return { counts, total: grams.length };
}

export function lexicalNgramDice(leftName: string, rightName: string): number {
  return normalizedNgramDice(normalizeKnowledgeName(leftName), normalizeKnowledgeName(rightName));
}

function normalizedNgramDice(leftNorm: string, rightNorm: string) {
  if (!leftNorm || !rightNorm) return 0;
  if (leftNorm === rightNorm) return 1;
  const [leftChars, rightChars] = [
    Array.from(leftNorm.replace(/[^\p{L}\p{N}·]+/gu, '')),
    Array.from(rightNorm.replace(/[^\p{L}\p{N}·]+/gu, '')),
  ];
  if (!leftChars.length || !rightChars.length) return 0;
  const unigramOnly = leftChars.length === 1 || rightChars.length === 1;
  const [leftBag, rightBag] = [buildNgramBag(leftChars, unigramOnly), buildNgramBag(rightChars, unigramOnly)];
  let overlap = 0;
  for (const [gram, count] of leftBag.counts) overlap += Math.min(count, rightBag.counts.get(gram) ?? 0);
  return roundScore((2 * overlap) / (leftBag.total + rightBag.total));
}

function resolveWeights({ lexicalWeight, embeddingWeight }: EntityResolutionThresholds) {
  const lex = lexicalWeight !== undefined && Number.isFinite(lexicalWeight) && lexicalWeight >= 0 ? lexicalWeight : DEFAULTS.lexicalWeight;
  const emb =
    embeddingWeight !== undefined && Number.isFinite(embeddingWeight) && embeddingWeight >= 0 ? embeddingWeight : DEFAULTS.embeddingWeight;
  const sum = lex + emb;
  return sum > 0 ? { lexical: lex / sum, embedding: emb / sum } : { lexical: DEFAULTS.lexicalWeight, embedding: DEFAULTS.embeddingWeight };
}

/** Safely follow `merged_into ?? mergedInto` redirects with cycle detection and kind consistency checks. */
export function followEntityRedirect(id: FactId, entityById: ReadonlyMap<FactId, ResolvableEntityInput>): EntityRedirectResult {
  const [redirectChain, visited] = [[] as FactId[], new Set<FactId>()];
  let [currentId, expectedKind]: [FactId, KnowledgeEntityKind | undefined] = [id, undefined];
  const fail = (extra: Partial<EntityRedirectResult>): EntityRedirectResult => ({
    startId: id,
    finalId: null,
    finalEntity: null,
    redirectChain,
    cycleDetected: false,
    ...extra,
  });
  for (;;) {
    if (visited.has(currentId)) return fail({ cycleDetected: true });
    const entity = entityById.get(currentId);
    if (!entity) return fail({ missingTargetId: currentId });
    if (expectedKind !== undefined && entity.kind !== expectedKind) return fail({ kindMismatch: true });
    expectedKind = entity.kind;
    const nextId = entityRedirectTarget(entity);
    if (nextId === null) return { startId: id, finalId: entity.id, finalEntity: entity, redirectChain, cycleDetected: false };
    visited.add(currentId);
    redirectChain.push(currentId);
    currentId = nextId;
  }
}

export const sameDiscipline = (a: { discipline?: string | undefined }, b: { discipline?: string | undefined }) =>
  normalizeKnowledgeName(a.discipline ?? '') === normalizeKnowledgeName(b.discipline ?? '');

function nameEntries(canonical: string, aliases?: readonly string[]) {
  const entries: EntityNameEntry[] = [];
  const add = (name: string, matchedBy: EntityNameEntry['matchedBy']) => {
    const normalized = conceptNameKey(name);
    if (normalized) entries.push({ name, normalized, matchedBy });
  };
  // Both exact and n-gram ties retain the first match, so the canonical name must precede aliases.
  add(canonical, 'canonical');
  for (const alias of aliases ?? []) add(alias, 'alias');
  return entries;
}

type NameMatch = Pick<EntityNameEntry, 'name' | 'matchedBy'> & { readonly score: number; readonly exact: boolean };
function exactMatch(names: ReadonlySet<string>, entries: readonly EntityNameEntry[]): NameMatch | undefined {
  const hit = entries.find(entry => names.has(entry.normalized));
  return hit && { ...hit, score: 1, exact: true };
}

function bestLexicalMatch(left: readonly EntityNameEntry[], right: readonly EntityNameEntry[], fallbackName: string) {
  let best: NameMatch = { score: 0, name: fallbackName, matchedBy: 'canonical', exact: false };
  for (const { name, normalized, matchedBy } of right) {
    for (const query of left) {
      const score = normalizedNgramDice(query.normalized, normalized);
      if (score > best.score) best = { score, name, matchedBy, exact: false };
    }
  }
  return best;
}

function scoreMatch(match: NameMatch, embeddingScore: number | null, weights: ReturnType<typeof resolveWeights>) {
  const lexicalScore = match.score;
  const score = match.exact || embeddingScore === null
    ? lexicalScore
    : roundScore(lexicalScore * weights.lexical + embeddingScore * weights.embedding);
  return { score, lexicalScore, embeddingScore };
}

function preferredMatch(next: EntityResolutionCandidate, prev?: EntityResolutionCandidate) {
  if (!prev || next.score !== prev.score) return next.score > (prev?.score ?? -1);
  if (next.lexicalScore !== prev.lexicalScore) return next.lexicalScore > prev.lexicalScore;
  if (next.redirectChain.length !== prev.redirectChain.length) return next.redirectChain.length < prev.redirectChain.length;
  if (next.matchedBy !== prev.matchedBy) return next.matchedBy === 'canonical';
  return compareText(next.matchedName, prev.matchedName) < 0;
}

function rankEntityMatches(
  query: ResolveKnowledgeEntityQuery,
  queryNames: readonly EntityNameEntry[],
  eligible: readonly EligibleEntry[],
) {
  if (!queryNames.length) return { exact: false, ranked: [] };
  const weights = resolveWeights(query.thresholds ?? {});
  const byTarget = new Map<FactId, EntityResolutionCandidate>();
  const record = ({ entry, target, redirectChain }: EligibleEntry, match: NameMatch) => {
    const { name: matchedName, matchedBy } = match;
    const embedding = target.embedding ?? entry.embedding;
    const scores = scoreMatch(match, cosineSimilarity(query.embedding, embedding), weights);
    const { score, lexicalScore, embeddingScore } = scores;
    const label = nameKindLabel(matchedBy);
    const redirect = redirectChain.length ? [`已沿 merged_into 链归位至「${target.canonicalName}」`] : [];
    const fusion = match.exact ? '' : `，融合分 ${score.toFixed(3)}`;
    const semantic = embeddingScore !== null && embedding
      ? [`语义向量(${embedding.model})余弦相似度 ${embeddingScore.toFixed(3)}${fusion}`] : [];
    const candidate: EntityResolutionCandidate = {
      entityId: target.id,
      canonicalName: target.canonicalName,
      kind: target.kind,
      ...scores,
      ...compact({ embeddingModel: embeddingScore !== null && embedding ? embedding.model.trim() : undefined }),
      matchedName,
      matchedBy,
      redirectChain,
      reasons: match.exact
        ? [`${label}精确命中「${matchedName}」`, ...redirect, ...semantic]
        : [`${label}「${matchedName}」字符 n-gram 相似度 ${lexicalScore.toFixed(3)}`, ...semantic, ...redirect],
    };
    if (preferredMatch(candidate, byTarget.get(target.id))) byTarget.set(target.id, candidate);
  };
  const names = new Set(queryNames.map(name => name.normalized));
  const pending = [];
  for (const row of eligible) {
    const entries = nameEntries(row.entry.canonicalName, row.entry.aliases);
    const exact = exactMatch(names, entries);
    if (exact) record(row, exact);
    else if (!byTarget.size) pending.push({ row, entries });
  }
  const exact = byTarget.size > 0;
  if (!exact) {
    for (const { row, entries } of pending) record(row, bestLexicalMatch(queryNames, entries, row.entry.canonicalName));
  }
  return { exact, ranked: sortCandidates(byTarget.values()) };
}

/** Deterministic 3-stage entity resolution: exact link (with redirect) -> hybrid recall -> threshold decision. */
export function resolveKnowledgeEntity(
  query: ResolveKnowledgeEntityQuery,
  entities: readonly ResolvableEntityInput[],
): EntityResolutionResult {
  const normalizedQuery = normalizeKnowledgeName(query.name);
  const queryNames = nameEntries(query.name, query.aliases);
  const requiredPurpose = query.requiredPurpose?.trim() || undefined;
  const {
    semanticLink = DEFAULTS.semanticLink,
    disambiguation = DEFAULTS.disambiguation,
    ambiguityMargin = DEFAULTS.ambiguityMargin,
    maxCandidates = DEFAULTS.maxCandidates,
  } = query.thresholds ?? {};
  const entityById = indexLatestById(entities);
  let excludedCount = 0;
  const eligibleEntries: EligibleEntry[] = [];
  const allowed = (entity: ResolvableEntityInput) => isEligible(entity, requiredPurpose, query.revokedIds) &&
    (!query.discipline || sameDiscipline(query, entity));
  for (const entry of entityById.values()) {
    if (entry.kind !== query.kind) continue;
    const { finalEntity: target, redirectChain } = followEntityRedirect(entry.id, entityById);
    if (!target) continue;
    if (!allowed(target) || !redirectChain.every(id => {
      const hop = entityById.get(id)!;
      return allowed(hop) && sameDiscipline(hop, target);
    })) {
      excludedCount += 1;
      continue;
    }
    eligibleEntries.push({ entry, target, redirectChain });
  }
  const { exact, ranked } = rankEntityMatches(query, queryNames, eligibleEntries);
  const [top1, top2] = ranked;
  const score = top1?.score ?? 0;
  const bounded = ranked.slice(0, Math.max(1, Math.floor(maxCandidates)));
  const result = (decision: EntityResolutionDecision, reasons: readonly string[], candidates = bounded): EntityResolutionResult => {
    const linked = decision === 'exact_link' || decision === 'semantic_link' ? top1 : undefined;
    return {
      decision,
      queryName: query.name,
      normalizedQuery,
      targetId: linked?.entityId ?? null,
      score,
      redirectChain: linked?.redirectChain ?? [],
      candidates,
      reasons,
      excludedCount,
    };
  };
  if (!queryNames.length) return result('create_new', ['查询名称为空，无法匹配现有实体']);
  if (exact && top1) {
    if (!top2) return result('exact_link', top1.reasons, ranked);
    return result('needs_agent_disambiguation', [
      `发现 ${ranked.length} 个不同规范实体精确撞名，需交由上下文裁决`,
    ]);
  }
  if (top1 && top1.embeddingScore !== null && top1.score >= semanticLink) {
    const clear =
      !top2 ||
      top2.score < disambiguation ||
      Math.round((top1.score - top2.score) * SCORE_SCALE) >= Math.round(ambiguityMargin * SCORE_SCALE);
    return clear
      ? result('semantic_link', [
          ...top1.reasons,
          `最高分 ${top1.score.toFixed(3)} >= 语义直连阈值 ${semanticLink.toFixed(2)}`,
        ])
      : result('needs_agent_disambiguation', [
          `前两名候选得分接近（${top1.score.toFixed(3)} vs ${top2!.score.toFixed(3)}，差值 < ${ambiguityMargin.toFixed(2)}），需交由上下文裁决`,
        ]);
  }
  if (top1 && top1.score >= disambiguation) {
    return result('needs_agent_disambiguation', [
      `最高分 ${top1.score.toFixed(3)} 落在消歧区间 [${disambiguation.toFixed(2)}, ${semanticLink.toFixed(2)})，需交由上下文裁决`,
    ]);
  }
  return result(
    'create_new',
    [`最高分 ${score.toFixed(3)} 低于消歧阈值 ${disambiguation.toFixed(2)}，建议新建规范实体`],
    bounded.filter(c => c.score > 0),
  );
}

const genericBoardPhrases = new Set([
  '运动分析', '概念总结', '课堂板书', '学习笔记', '课堂笔记', '基础概念', '综合应用', '知识梳理',
  '基本概念', '知识点', '重点总结', '例题讲解', '公式推导', '解题思路', '典型例题', '复习总结',
]);

function boardPhraseScore(label: string, hints: readonly string[]) {
  const phrases = new Set(normalizeKnowledgeName(label).split(/[、/与和及的:()·,;—\s-]+/u));
  const hits = [...phrases].filter(phrase =>
    /^\p{Script=Han}{3,}$/u.test(phrase) && !genericBoardPhrases.has(phrase) && hints.some(hint => hint.includes(phrase)),
  );
  // 一个四字以上主题或两个独立三字短语才够分。重复提示与嵌套短语不能累加。
  const independent = hits.filter(hit => !hits.some(other => other !== hit && other.includes(hit)));
  if (!independent.length) return 0;
  const specificity = independent.some(phrase => phrase.length >= 4) ? 4 : 3;
  return specificity + Math.min(2, independent.length - 1);
}

type BoardEntry = { id: string; title: string; aliases?: readonly string[] };

export function resolveBoardTopic(hints: readonly string[], entries: readonly BoardEntry[]) {
  const match = matchBoardTopic(hints, entries);
  return match === 'ambiguous' ? undefined : match;
}

// 只有 undefined 表示零命中，歧义不能交给下一层提示消解。
export function matchBoardTopic(hints: readonly string[], entries: readonly BoardEntry[]): FactId | 'ambiguous' | undefined {
  const candidates = entries.map(({ id, title, aliases }) => ({
    id: factId(id), kind: 'concept' as const, canonicalName: title, ...(aliases && { aliases }),
  }));
  const names = [...new Set(hints.map(normalizeKnowledgeName).filter(Boolean))];
  if (!names.length || !candidates.length) return;
  // Resolve the whole set together so conflicting anchors cannot silently pick the first concept.
  const labels = new Set(names);
  for (const entry of candidates) {
    for (const label of [entry.canonicalName, ...entry.aliases ?? []]) {
      const key = normalizeKnowledgeName(label);
      if (key.length >= 2 && names.some(name => name.includes(key))) labels.add(key);
    }
  }
  const [name, ...aliases] = labels;
  const direct = resolveKnowledgeEntity({ kind: 'concept', name: name!, aliases }, candidates);
  if (direct.targetId) return direct.targetId;
  // 完整命中冲突或高分近似撞名时，弱证据不能推翻原有的消歧决定。
  if (direct.score >= DEFAULTS.semanticLink) return 'ambiguous';
  const ranked = candidates.map(entry => ({
    id: entry.id,
    score: Math.max(...[entry.canonicalName, ...entry.aliases ?? []].map(label => boardPhraseScore(label, names))),
  })).sort((a, b) => b.score - a.score);
  const [first, second] = ranked;
  if (first && first.score >= 4 && first.score - (second?.score ?? 0) >= 2) return first.id;
  // 弱短语或待消歧的近似名称仍是标题证据，不能按零命中回退。
  return first?.score || direct.decision === 'needs_agent_disambiguation' ? 'ambiguous' : undefined;
}

export function resolveProposalConceptIds(
  snap: ProposalConceptSnapshot,
  input: ProposalConceptResolutionInput,
): readonly string[] {
  const concepts: ResolvableEntityInput[] = [];
  const parentById = new Map<string, string>();
  for (const [id, fact] of snap.factsById) {
    const data = isPlainObject(fact.data) ? fact.data : {};
    const isConcept = fact.type === 'knowledge.concept' ||
      ((fact.type === assetType || fact.type === workspaceEntryType) && data.kind === 'concept');
    if (!isConcept) continue;
    const title = [data.title, data.canonicalName, data.canonical_name, data.name]
      .find((value): value is string => typeof value === 'string' && Boolean(value.trim()))
      ?.trim();
    if (!title) continue;
    const mergedId = typeof data.merged_into === 'string'
      ? data.merged_into
      : typeof data.mergedInto === 'string' ? data.mergedInto : undefined;
    if (mergedId) parentById.set(id, mergedId);
    concepts.push({
      id: factId(id), kind: 'concept', canonicalName: title,
      aliases: Array.isArray(data.aliases) ? data.aliases.filter((alias: unknown): alias is string => typeof alias === 'string') : [],
      ...(mergedId ? { merged_into: factId(mergedId) } : {}),
    });
  }
  const rootOf = (id: string) => {
    let current = id;
    const seen = new Set([current]);
    while (parentById.has(current)) {
      const next = parentById.get(current)!;
      if (seen.has(next)) {
        break;
      }
      seen.add(next);
      current = next;
    }
    return current;
  };
  const membersByRoot = new Map<string, Set<string>>();
  for (const concept of concepts) {
    const root = rootOf(concept.id);
    const members = membersByRoot.get(root) ?? new Set([root]);
    members.add(concept.id);
    membersByRoot.set(root, members);
  }
  const merged = new Set<string>();
  const addWithMerged = (id: string) => {
    merged.add(id);
    for (const member of membersByRoot.get(rootOf(id)) ?? []) merged.add(member);
  };
  for (const explicitId of input.conceptIds ?? []) addWithMerged(explicitId);
  if (!concepts.length) return [...merged];
  const need = input.need.trim();
  const queries = [...new Set([
    ...input.coverage,
    ...(need.length >= 2 ? [need] : []),
    ...need.split(/[\s,，、;；/]+/).filter(token => token.length >= 2),
  ])].slice(0, 24);
  for (const query of queries) {
    const result = resolveKnowledgeEntity({ kind: 'concept', name: query }, concepts);
    if (result.targetId) addWithMerged(result.targetId);
    else if (result.decision === 'needs_agent_disambiguation') {
      for (const candidate of result.candidates.filter(candidate => candidate.score > 0.7)) addWithMerged(candidate.entityId);
    }
  }
  return [...merged];
}

function mergeRecommendation(left: ResolvableEntityInput, right: ResolvableEntityInput) {
  const priority =
    (right.referenceCount ?? 0) - (left.referenceCount ?? 0) ||
    (right.aliases?.length ?? 0) - (left.aliases?.length ?? 0) ||
    compareText(left.id, right.id);
  const [keep, merge] = priority <= 0 ? [left, right] : [right, left];
  return { recommendedKeepId: keep.id, recommendedMergeId: merge.id };
}

/** Batch duplicate scan across sources. Skips redirected/revoked/out-of-purpose nodes. */
export function findDuplicateEntityCandidates(
  entities: readonly ResolvableEntityInput[],
  options: DuplicateEntityScanOptions = {},
): DuplicateEntityCandidate[] {
  const minScore = options.minScore ?? DEFAULTS.duplicateMinScore;
  const requiredPurpose = options.requiredPurpose?.trim() || undefined;
  const weights = resolveWeights(options);
  const allowedKinds = options.kinds ? new Set(options.kinds) : null;
  const activeByKind = new Map<KnowledgeEntityKind, ResolvableEntityInput[]>();
  for (const entity of indexLatestById(entities).values()) {
    if (
      entityRedirectTarget(entity) !== null ||
      !isEligible(entity, requiredPurpose, options.revokedIds) ||
      (allowedKinds && !allowedKinds.has(entity.kind))
    )
      continue;
    pushMapValue(activeByKind, entity.kind, entity);
  }
  const duplicates: DuplicateEntityCandidate[] = [];
  for (const [kind, bucket] of activeByKind) {
    bucket.sort((a, b) => compareText(a.id, b.id));
    const names = bucket.map(entity => nameEntries(entity.canonicalName, entity.aliases));
    for (const [i, left] of bucket.entries()) {
      const leftEntries = names[i]!;
      const normalized = new Set(leftEntries.map(entry => entry.normalized));
      for (let j = i + 1; j < bucket.length; j++) {
        const right = bucket[j]!;
        if (!sameDiscipline(left, right)) continue;
        const match = exactMatch(normalized, names[j]!) ?? bestLexicalMatch(leftEntries, names[j]!, right.canonicalName);
        const scores = scoreMatch(match, cosineSimilarity(left.embedding, right.embedding), weights);
        if (scores.score < minScore) continue;
        const kinds = [left.sourceKind?.trim(), right.sourceKind?.trim()];
        const sources = [...new Set(kinds.filter((v): v is string => Boolean(v)))].sort(compareText);
        const crossSource = sources.length > 1;
        const { embeddingScore, lexicalScore } = scores;
        duplicates.push({
          pairKey: `${left.id}::${right.id}`,
          kind,
          leftId: left.id,
          rightId: right.id,
          leftName: left.canonicalName,
          rightName: right.canonicalName,
          ...mergeRecommendation(left, right),
          ...scores,
          crossSource,
          sources,
          reasons: [
            match.exact ? `规范名/别名精确碰撞「${match.name}」` : `名称 n-gram 相似度 ${lexicalScore.toFixed(3)}`,
            ...(embeddingScore !== null ? [`语义向量余弦相似度 ${embeddingScore.toFixed(3)}`] : []),
            ...(crossSource ? [`跨来源重复候选（${sources.join(' / ')}）`] : []),
          ],
        });
      }
    }
  }
  return duplicates.sort((l, r) => r.score - l.score || compareText(l.pairKey, r.pairKey));
}
