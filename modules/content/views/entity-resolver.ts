import type { FactId } from '@mangekyo/kernel';
import { compareText, entityRedirectTarget, indexLatestById, purposeAllowed, pushMapValue } from './content-guard.ts';
import { normalizeKnowledgeName, type KnowledgeEntityKind } from './knowledge-entity.ts';
import { compact } from './parse.ts';

export type EntityEmbedding = { readonly model: string; readonly vector: readonly number[] };
export type ResolvableEntityInput = {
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
  readonly kind: KnowledgeEntityKind;
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly embedding?: EntityEmbedding | null;
  readonly requiredPurpose?: string;
  readonly revokedIds?: ReadonlySet<FactId>;
  readonly thresholds?: EntityResolutionThresholds;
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
const isEntityRevoked = (entity: ResolvableEntityInput, revokedIds?: ReadonlySet<FactId>) =>
  entity.revoked === true || revokedIds?.has(entity.id) === true;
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
const fuseScores = (lexical: number, embedding: number | null, weights: { readonly lexical: number; readonly embedding: number }) =>
  embedding === null ? roundScore(lexical) : roundScore(lexical * weights.lexical + embedding * weights.embedding);

export function cosineSimilarity(left: EntityEmbedding | null | undefined, right: EntityEmbedding | null | undefined): number | null {
  if (
    !isValidEmbedding(left) ||
    !isValidEmbedding(right) ||
    left.model.trim() !== right.model.trim() ||
    left.vector.length !== right.vector.length
  )
    return null;
  let [dot, leftNorm, rightNorm] = [0, 0, 0];
  for (let i = 0; i < left.vector.length; i++) {
    const [a, b] = [left.vector[i]!, right.vector[i]!];
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  const denom = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
  return Number.isFinite(denom) && denom > 0 ? roundScore(dot / denom) : null;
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
  const [leftNorm, rightNorm] = [normalizeKnowledgeName(leftName), normalizeKnowledgeName(rightName)];
  if (!leftNorm || !rightNorm) return 0;
  if (leftNorm === rightNorm) return 1;
  const [leftChars, rightChars] = [
    Array.from(leftNorm.replace(/[^\p{L}\p{N}]+/gu, '')),
    Array.from(rightNorm.replace(/[^\p{L}\p{N}]+/gu, '')),
  ];
  if (!leftChars.length || !rightChars.length) return 0;
  const unigramOnly = leftChars.length === 1 || rightChars.length === 1;
  const [leftBag, rightBag] = [buildNgramBag(leftChars, unigramOnly), buildNgramBag(rightChars, unigramOnly)];
  let overlap = 0;
  for (const [gram, count] of leftBag.counts) overlap += Math.min(count, rightBag.counts.get(gram) ?? 0);
  return roundScore((2 * overlap) / (leftBag.total + rightBag.total));
}

function resolveWeights(lexicalWeight?: number, embeddingWeight?: number) {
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

const entityNameEntries = (entity: ResolvableEntityInput): EntityNameEntry[] =>
  [[entity.canonicalName, 'canonical'] as const, ...(entity.aliases ?? []).map(alias => [alias, 'alias'] as const)].flatMap(
    ([name, matchedBy]) => {
      const normalized = normalizeKnowledgeName(name);
      return normalized ? [{ name, normalized, matchedBy }] : [];
    },
  );

function bestLexicalMatch(leftNames: readonly string[], rightEntries: readonly EntityNameEntry[], fallbackName: string) {
  let best = { score: 0, matchedName: fallbackName, matchedBy: 'canonical' as 'canonical' | 'alias' };
  for (const entry of rightEntries) {
    for (const q of leftNames) {
      const sim = lexicalNgramDice(q, entry.name);
      if (sim > best.score || (sim === best.score && entry.matchedBy === 'canonical' && best.matchedBy === 'alias'))
        best = { score: sim, matchedName: entry.name, matchedBy: entry.matchedBy };
    }
  }
  return best;
}

function recordCandidate(
  map: Map<FactId, EntityResolutionCandidate>,
  target: ResolvableEntityInput,
  score: number,
  lexicalScore: number,
  embeddingScore: number | null,
  embedding: EntityEmbedding | null | undefined,
  matchedName: string,
  matchedBy: 'canonical' | 'alias',
  redirectChain: readonly FactId[],
  reasons: readonly string[],
) {
  const cand: EntityResolutionCandidate = {
    entityId: target.id,
    canonicalName: target.canonicalName,
    kind: target.kind,
    score,
    lexicalScore,
    embeddingScore,
    ...compact({ embeddingModel: embeddingScore !== null && embedding ? embedding.model.trim() : undefined }),
    matchedName,
    matchedBy,
    redirectChain,
    reasons,
  };
  const prev = map.get(cand.entityId);
  const better =
    !prev || cand.score !== prev.score
      ? cand.score > (prev?.score ?? -1)
      : cand.lexicalScore !== prev.lexicalScore
        ? cand.lexicalScore > prev.lexicalScore
        : cand.redirectChain.length !== prev.redirectChain.length
          ? cand.redirectChain.length < prev.redirectChain.length
          : cand.matchedBy !== prev.matchedBy
            ? cand.matchedBy === 'canonical'
            : compareText(cand.matchedName, prev.matchedName) < 0;
  if (better) map.set(cand.entityId, cand);
}

/** Deterministic 3-stage entity resolution: exact link (with redirect) -> hybrid recall -> threshold decision. */
export function resolveKnowledgeEntity(
  query: ResolveKnowledgeEntityQuery,
  entities: readonly ResolvableEntityInput[],
): EntityResolutionResult {
  const normalizedQuery = normalizeKnowledgeName(query.name);
  const queryNames = [query.name, ...(query.aliases ?? [])]
    .map(raw => ({ raw, normalized: normalizeKnowledgeName(raw) }))
    .filter(i => i.normalized.length > 0);
  const [queryNormalizedSet, queryRaw] = [new Set(queryNames.map(i => i.normalized)), queryNames.map(i => i.raw)];
  const requiredPurpose = query.requiredPurpose?.trim() || undefined;
  const {
    semanticLink = DEFAULTS.semanticLink,
    disambiguation = DEFAULTS.disambiguation,
    ambiguityMargin = DEFAULTS.ambiguityMargin,
    maxCandidates: rawMax = DEFAULTS.maxCandidates,
    lexicalWeight,
    embeddingWeight,
  } = query.thresholds ?? {};
  const [maxCandidates, weights, entityById] = [
    Math.max(1, Math.floor(rawMax)),
    resolveWeights(lexicalWeight, embeddingWeight),
    indexLatestById(entities),
  ];
  let excludedCount = 0;
  const eligibleEntries: EligibleEntry[] = [];
  for (const entry of entityById.values()) {
    if (entry.kind !== query.kind) continue;
    const redirected = followEntityRedirect(entry.id, entityById);
    if (redirected.cycleDetected || redirected.kindMismatch || !redirected.finalEntity) continue;
    const target = redirected.finalEntity;
    if (
      [...redirected.redirectChain.map(hopId => entityById.get(hopId)!), target].some(
        n => isEntityRevoked(n, query.revokedIds) || !purposeAllowed(n.purpose, requiredPurpose),
      )
    ) {
      excludedCount += 1;
      continue;
    }
    eligibleEntries.push({ entry, target, redirectChain: redirected.redirectChain });
  }
  const makeResult = (
    decision: EntityResolutionDecision,
    targetId: FactId | null,
    score: number,
    redirectChain: readonly FactId[],
    candidates: readonly EntityResolutionCandidate[],
    reasons: readonly string[],
  ): EntityResolutionResult => ({
    decision,
    queryName: query.name,
    normalizedQuery,
    targetId,
    score,
    redirectChain,
    candidates,
    reasons,
    excludedCount,
  });
  if (!queryNormalizedSet.size) return makeResult('create_new', null, 0, [], [], ['查询名称为空，无法匹配现有实体']);
  const redirectReason = (chain: readonly FactId[], target: ResolvableEntityInput) =>
    chain.length ? [`已沿 merged_into 链归位至「${target.canonicalName}」`] : [];
  const exactByTarget = new Map<FactId, EntityResolutionCandidate>();
  for (const { entry, target, redirectChain } of eligibleEntries) {
    const matched = entityNameEntries(entry).find(item => queryNormalizedSet.has(item.normalized));
    if (!matched) continue;
    const emb = target.embedding ?? entry.embedding;
    const embScore = cosineSimilarity(query.embedding, emb);
    recordCandidate(exactByTarget, target, 1, 1, embScore, emb, matched.name, matched.matchedBy, redirectChain, [
      `${nameKindLabel(matched.matchedBy)}精确命中「${matched.name}」`,
      ...redirectReason(redirectChain, target),
      ...(embScore !== null && emb ? [`语义向量(${emb.model})余弦相似度 ${embScore.toFixed(3)}`] : []),
    ]);
  }
  if (exactByTarget.size === 1) {
    const [winner] = exactByTarget.values();
    return makeResult('exact_link', winner!.entityId, 1, winner!.redirectChain, [winner!], winner!.reasons);
  }
  if (exactByTarget.size > 1) {
    return makeResult('needs_agent_disambiguation', null, 1, [], sortCandidates(exactByTarget.values()).slice(0, maxCandidates), [
      `发现 ${exactByTarget.size} 个不同规范实体精确撞名，需交由上下文裁决`,
    ]);
  }
  const candidateByTarget = new Map<FactId, EntityResolutionCandidate>();
  for (const { entry, target, redirectChain } of eligibleEntries) {
    const lex = bestLexicalMatch(queryRaw, entityNameEntries(entry), entry.canonicalName);
    const emb = target.embedding ?? entry.embedding;
    const embScore = cosineSimilarity(query.embedding, emb);
    const score = fuseScores(lex.score, embScore, weights);
    recordCandidate(candidateByTarget, target, score, lex.score, embScore, emb, lex.matchedName, lex.matchedBy, redirectChain, [
      `${nameKindLabel(lex.matchedBy)}「${lex.matchedName}」字符 n-gram 相似度 ${lex.score.toFixed(3)}`,
      ...(embScore !== null && emb ? [`语义向量(${emb.model})余弦相似度 ${embScore.toFixed(3)}，融合分 ${score.toFixed(3)}`] : []),
      ...redirectReason(redirectChain, target),
    ]);
  }
  const ranked = sortCandidates(candidateByTarget.values());
  const [[top1, top2], bounded] = [ranked, ranked.slice(0, maxCandidates)];
  if (top1 && top1.score >= semanticLink) {
    const clear =
      !top2 ||
      top2.score < disambiguation ||
      Math.round((top1.score - top2.score) * SCORE_SCALE) >= Math.round(ambiguityMargin * SCORE_SCALE);
    return clear
      ? makeResult('semantic_link', top1.entityId, top1.score, top1.redirectChain, bounded, [
          ...top1.reasons,
          `最高分 ${top1.score.toFixed(3)} >= 语义直连阈值 ${semanticLink.toFixed(2)}`,
        ])
      : makeResult('needs_agent_disambiguation', null, top1.score, [], bounded, [
          `前两名候选得分接近（${top1.score.toFixed(3)} vs ${top2!.score.toFixed(3)}，差值 < ${ambiguityMargin.toFixed(2)}），需交由上下文裁决`,
        ]);
  }
  if (top1 && top1.score >= disambiguation) {
    return makeResult('needs_agent_disambiguation', null, top1.score, [], bounded, [
      `最高分 ${top1.score.toFixed(3)} 落在消歧区间 [${disambiguation.toFixed(2)}, ${semanticLink.toFixed(2)})，需交由上下文裁决`,
    ]);
  }
  return makeResult(
    'create_new',
    null,
    top1?.score ?? 0,
    [],
    bounded.filter(c => c.score > 0),
    [`最高分 ${(top1?.score ?? 0).toFixed(3)} 低于消歧阈值 ${disambiguation.toFixed(2)}，建议新建规范实体`],
  );
}

/** Batch duplicate scan across sources. Skips redirected/revoked/out-of-purpose nodes. */
export function findDuplicateEntityCandidates(
  entities: readonly ResolvableEntityInput[],
  options: DuplicateEntityScanOptions = {},
): DuplicateEntityCandidate[] {
  const [minScore, requiredPurpose, weights] = [
    options.minScore ?? DEFAULTS.duplicateMinScore,
    options.requiredPurpose?.trim() || undefined,
    resolveWeights(options.lexicalWeight, options.embeddingWeight),
  ];
  const [allowedKinds, activeByKind] = [
    options.kinds ? new Set(options.kinds) : null,
    new Map<KnowledgeEntityKind, ResolvableEntityInput[]>(),
  ];
  for (const entity of indexLatestById(entities).values()) {
    if (
      entityRedirectTarget(entity) !== null ||
      isEntityRevoked(entity, options.revokedIds) ||
      !purposeAllowed(entity.purpose, requiredPurpose) ||
      (allowedKinds && !allowedKinds.has(entity.kind))
    )
      continue;
    pushMapValue(activeByKind, entity.kind, entity);
  }
  const duplicates: DuplicateEntityCandidate[] = [];
  for (const [kind, bucket] of activeByKind) {
    const sorted = [...bucket].sort((a, b) => compareText(a.id, b.id));
    for (let i = 0; i < sorted.length; i++) {
      const left = sorted[i]!;
      const leftEntries = entityNameEntries(left);
      const [leftRaw, leftNorm] = [leftEntries.map(e => e.name), new Set(leftEntries.map(e => e.normalized))];
      for (let j = i + 1; j < sorted.length; j++) {
        const right = sorted[j]!;
        const rightEntries = entityNameEntries(right);
        const exactHit = rightEntries.find(item => leftNorm.has(item.normalized));
        const [lexicalScore, embeddingScore] = [
          exactHit ? 1 : bestLexicalMatch(leftRaw, rightEntries, right.canonicalName).score,
          cosineSimilarity(left.embedding, right.embedding),
        ];
        const score = exactHit ? 1 : fuseScores(lexicalScore, embeddingScore, weights);
        if (score < minScore) continue;
        const [ls, rs] = [left.sourceKind?.trim() || undefined, right.sourceKind?.trim() || undefined];
        const sources = [...new Set([ls, rs].filter((v): v is string => Boolean(v)))].sort(compareText);
        const crossSource = Boolean(ls && rs && ls !== rs);
        const diff =
          (right.referenceCount ?? 0) - (left.referenceCount ?? 0) ||
          (right.aliases?.length ?? 0) - (left.aliases?.length ?? 0) ||
          compareText(left.id, right.id);
        const [keep, merge] = diff <= 0 ? [left, right] : [right, left];
        duplicates.push({
          pairKey: `${left.id}::${right.id}`,
          kind,
          leftId: left.id,
          rightId: right.id,
          leftName: left.canonicalName,
          rightName: right.canonicalName,
          recommendedKeepId: keep.id,
          recommendedMergeId: merge.id,
          score,
          lexicalScore,
          embeddingScore,
          crossSource,
          sources,
          reasons: [
            exactHit ? `规范名/别名精确碰撞「${exactHit.name}」` : `名称 n-gram 相似度 ${lexicalScore.toFixed(3)}`,
            ...(embeddingScore !== null ? [`语义向量余弦相似度 ${embeddingScore.toFixed(3)}`] : []),
            ...(crossSource ? [`跨来源重复候选（${sources.join(' / ')}）`] : []),
          ],
        });
      }
    }
  }
  return duplicates.sort((l, r) => r.score - l.score || compareText(l.pairKey, r.pairKey));
}
