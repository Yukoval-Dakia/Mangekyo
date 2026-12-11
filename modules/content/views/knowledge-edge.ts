import { FactNotFoundError, factId, type FactId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { assetType, checkTextbookBasis, isPurposeWidenedContinuation, openAssetReference, parseAsset, type AssetReadContext } from './asset-contract.ts';
import { pushMapValue } from './content-guard.ts';
import { openKnowledgeEntity } from './knowledge-entity.ts';
import {
  choice, compact, dedupeStrings, fields, findFact, hasPurpose, isPlainObject, key, list, opt, pageId,
  record, revision, sourceUseOf, text, tick, ulidPattern, unitInterval,
} from './parse.ts';

export const knowledgeEdgeType = 'content.knowledgeEdge';
export const createKnowledgeEdgeCommand = 'content.createKnowledgeEdge';
export const createVerifiedKnowledgeEdgeCommand = 'content.createVerifiedKnowledgeEdge';
export const withdrawKnowledgeEdgeCommand = 'content.withdrawKnowledgeEdge';
export const knowledgeEdgeEvidenceType = 'content.knowledgeEdgeEvidence';
export const workspaceEntryType = 'activity.workspaceEntry';

const canonicalEdgeLabels = {
  prereq_of: '前置概念', part_of: '组成部分', contrasts_with: '对比', targets_concept: '考查概念',
  variant_of: '变式', derived_from: '推导自', explains: '讲解', addresses_pitfall: '纠正常见错误',
  supersedes: '替代', successor: '后续概念', confusable: '容易混淆', transfer: '迁移应用',
  maps_to_chapter: '对应章节', instance_of: '实例', references: '引用', supports: '支持',
  contradicts: '矛盾', related_to: '相关', encompasses: '涵盖/包含', shares_motif: '共享母题',
} as const;
export const knowledgeEdgeLabels = { ...canonicalEdgeLabels, prerequisite: canonicalEdgeLabels.prereq_of } as const;
export type KnowledgeEdgeKind = keyof typeof knowledgeEdgeLabels;
export const knowledgeEdgeKinds = Object.keys(knowledgeEdgeLabels) as readonly KnowledgeEdgeKind[];

export const prerequisiteDagEdgeKinds = ['prereq_of', 'prerequisite', 'successor', 'part_of'] as const;
export type PrerequisiteDagEdgeKind = (typeof prerequisiteDagEdgeKinds)[number];
const prerequisiteDagEdgeKindSet: ReadonlySet<string> = new Set(prerequisiteDagEdgeKinds);
export const isPrerequisiteDagEdgeKind = (kind: KnowledgeEdgeKind): kind is PrerequisiteDagEdgeKind => prerequisiteDagEdgeKindSet.has(kind);

const knowledgeEndpointKinds = ['concept', 'question', 'method', 'archetype', 'note', 'source', 'chapter', 'work', 'claim'] as const;
export type KnowledgeEndpointKind = (typeof knowledgeEndpointKinds)[number];
export const endpointKindByAssetKind: Readonly<Record<string, KnowledgeEndpointKind>> = {
  concept: 'concept', question: 'question', method: 'method', archetype: 'archetype',
  textbook: 'chapter', capture: 'source', discipline: 'source', page: 'note',
};
export const endpointKindsByFactType: Readonly<Record<string, KnowledgeEndpointKind>> = {
  'content.textbookPage': 'chapter', 'capture.source': 'source', 'activity.intakeDocument': 'source',
  'activity.organizerNote': 'note', 'activity.workbookAttempt': 'work', 'activity.retentionPosttestSubmission': 'work',
  'activity.recallSubmission': 'work', 'activity.studyRecord': 'work', 'companion.claim': 'claim', 'companion.memoryAssertion': 'claim',
};
export const variantRelations = ['same_source', 'translation', 'numbers_only', 'single_condition', 'representation_transfer', 'confusable'] as const;
export const spoilsNextValues = ['unknown', 'none', 'former', 'latter'] as const;

export class KnowledgeEdgeBasisError extends Error {}
export class KnowledgeEdgeEvidenceError extends Error {}
export class KnowledgeEdgeCycleError extends Error {}

export type KnowledgeSourceUse = { readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick };
export type KnowledgeVariant = {
  readonly familyId: string; readonly relation?: (typeof variantRelations)[number];
  readonly preserved: readonly string[]; readonly changed: readonly string[]; readonly spoilsNext: (typeof spoilsNextValues)[number];
};
export type KnowledgeMotifBridge = {
  readonly sharedSkeleton: string; readonly analogyBreakdown: string; readonly disciplines: readonly [string, string, ...string[]];
};
export type KnowledgeEndpoint = { readonly kind: KnowledgeEndpointKind; readonly sourceUse: KnowledgeSourceUse; readonly blockId?: string };
export type KnowledgeEdge = {
  readonly kind: KnowledgeEdgeKind; readonly from: KnowledgeEndpoint; readonly to: KnowledgeEndpoint;
  readonly sourceUses: readonly KnowledgeSourceUse[]; readonly scope: string;
  readonly confidence?: number; readonly weight?: number;
  readonly variant?: KnowledgeVariant; readonly motifBridge?: KnowledgeMotifBridge; readonly verification?: KnowledgeSourceUse;
};
export type PrerequisiteDagEdgeInput =
  | Pick<KnowledgeEdge, 'kind' | 'from' | 'to'>
  | { readonly kind: KnowledgeEdgeKind; readonly fromId: FactId; readonly toId: FactId };

export const knowledgeUseKey = (use: KnowledgeSourceUse): string => `${use.id}:${use.rev}:${use.accessEpoch}`;
const isEntityEndpoint = (kind: KnowledgeEndpointKind) => kind === 'concept' || kind === 'method' || kind === 'archetype';

export function knowledgeEndpointKind(fact: FactSnapshot): KnowledgeEndpointKind | undefined {
  if (fact.type === workspaceEntryType || fact.type === assetType) {
    const { kind } = record(fact.value);
    return typeof kind === 'string' && Object.hasOwn(endpointKindByAssetKind, kind) ? endpointKindByAssetKind[kind] : undefined;
  }
  if (fact.type === 'capture.source') {
    const rec = record(fact.value);
    if (rec.kind === 'external' || typeof rec.sourceSelectionId === 'string' || typeof rec.connectorId === 'string') return 'note';
  }
  return Object.hasOwn(endpointKindsByFactType, fact.type) ? endpointKindsByFactType[fact.type] : undefined;
}

export function sourceUse(input: unknown): KnowledgeSourceUse {
  const value = record(input);
  fields(value, 'id', 'rev', 'accessEpoch');
  return { id: factId(text(value.id, '来源标识')), rev: revision(value.rev), accessEpoch: tick(value.accessEpoch) };
}

function endpointInput(input: unknown): KnowledgeEndpoint {
  const value = record(input);
  fields(value, 'kind', 'sourceUse', 'blockId');
  return { kind: choice(value.kind, knowledgeEndpointKinds, '知识边端点体裁'), sourceUse: sourceUse(value.sourceUse), ...compact({ blockId: opt(value.blockId, key) }) };
}

function variant(input: unknown): KnowledgeVariant {
  const value = record(input);
  fields(value, 'familyId', 'relation', 'preserved', 'changed', 'spoilsNext');
  const [preserved, changed] = [list(value.preserved).map(i => text(i, '变式条件')), list(value.changed).map(i => text(i, '变式条件'))];
  const [spoilsNext, relation] = [spoilsNextValues.find(v => v === value.spoilsNext), variantRelations.find(k => value.relation === k)];
  if (!preserved.length || !changed.length || preserved.some(c => changed.includes(c)) || !spoilsNext ||
      (value.relation !== undefined && !relation) || (relation === 'single_condition' && changed.length !== 1)) throw new Error('变式条件或 spoilsNext 方向无效。');
  return { familyId: key(value.familyId), preserved, changed, spoilsNext, ...compact({ relation }) };
}

export function parseMotifBridge(input: unknown): KnowledgeMotifBridge {
  const value = record(input);
  fields(value, 'sharedSkeleton', 'analogyBreakdown', 'disciplines');
  const [sharedSkeleton, analogyBreakdown] = [text(value.sharedSkeleton, '共享骨架').trim(), text(value.analogyBreakdown, '类比失效断裂点').trim()];
  const distinct = dedupeStrings(list(value.disciplines).map(item => text(item, '学科标签')));
  if (!sharedSkeleton || sharedSkeleton.length > 1000) throw new Error('跨域母题边必须提供有效的共享骨架说明。');
  if (!analogyBreakdown || analogyBreakdown.length > 1000) throw new Error('跨域母题边必须提供非空的类比失效断裂点。');
  if (distinct.length < 2 || distinct.length > 16) throw new Error('跨域母题边至少跨越两个不同学科。');
  return { sharedSkeleton, analogyBreakdown, disciplines: distinct as [string, string, ...string[]] };
}

const ENDPOINT_RULES: Readonly<Partial<Record<KnowledgeEdgeKind, readonly [KnowledgeEndpointKind | null, KnowledgeEndpointKind, string]>>> = {
  variant_of: ['question', 'question', '变式边需要两道题及变式条件。'],
  targets_concept: ['question', 'concept', '考查关系由题目指向概念。'],
  maps_to_chapter: [null, 'chapter', '教材映射须指向固定章节版本。'],
  instance_of: ['question', 'archetype', '母题边由题目指向母题。'],
};

export function parseKnowledgeEdge(input: unknown): KnowledgeEdge {
  const value = record(input);
  fields(value, 'kind', 'from', 'to', 'sourceUses', 'scope', 'variant', 'motifBridge', 'verification', 'confidence', 'weight');
  const kind = value.kind === 'canonical_archetype' ? 'instance_of' : choice(value.kind, knowledgeEdgeKinds, '知识边类型');
  const [from, to, sourceUses, scope] = [endpointInput(value.from), endpointInput(value.to), list(value.sourceUses).map(sourceUse), text(value.scope, '适用范围').trim()];
  if (!sourceUses.length || sourceUses.length > 32 || scope.length > 1000) throw new Error('知识边的来源或适用范围无效。');
  const seen = new Set(sourceUses.map(knowledgeUseKey));
  if (seen.size !== sourceUses.length) throw new Error('来源使用见证不能重复。');
  if ((isPrerequisiteDagEdgeKind(kind) || kind === 'encompasses') && from.sourceUse.id === to.sourceUse.id) throw new KnowledgeEdgeCycleError('知识边不能指向自身：先修有向边禁止自环。');
  if (from.sourceUse.id === to.sourceUse.id && from.blockId === to.blockId) throw new Error('知识边不能指向自身。');
  if (!seen.has(knowledgeUseKey(from.sourceUse)) || !seen.has(knowledgeUseKey(to.sourceUse))) throw new Error('每个端点必须来自实际来源使用见证。');
  if ((kind === 'variant_of') !== (value.variant !== undefined)) throw new Error(kind === 'variant_of' ? '变式边需要两道题及变式条件。' : '只有变式边可以保存变式条件。');
  if ((kind === 'shares_motif') !== (value.motifBridge !== undefined)) {
    throw new Error(kind === 'shares_motif' ? '跨域母题边必须提供共享骨架、类比失效断裂点与至少两个学科。' : '只有跨域母题边可以保存母题桥接信息。');
  }
  const epRule = ENDPOINT_RULES[kind];
  if (epRule && ((epRule[0] !== null && from.kind !== epRule[0]) || to.kind !== epRule[1])) throw new Error(epRule[2]);
  return {
    kind, from, to, sourceUses, scope,
    ...compact({
      confidence: unitInterval(value.confidence, '知识边置信度'), weight: unitInterval(value.weight, '知识边权重'),
      variant: opt(value.variant, variant), motifBridge: opt(value.motifBridge, parseMotifBridge), verification: opt(value.verification, sourceUse),
    }),
  };
}

const snapshotSourceUse = (endpoint: unknown) => {
  const use = isPlainObject(endpoint) ? endpoint.sourceUse : undefined;
  return isPlainObject(use) ? use : undefined;
};

export function conceptLinksFromSnap(
  snap: { factsById: ReadonlyMap<string, { id: string; rev: number; type: string; data: unknown }> },
  authorizedQuestions?: ReadonlyMap<string, number>,
  assetFactType = assetType,
) {
  const links = [];
  for (const fact of snap.factsById.values()) {
    const { data } = fact;
    if (fact.type !== knowledgeEdgeType || !isPlainObject(data) || data.kind !== 'targets_concept') continue;
    const fromUse = snapshotSourceUse(data.from);
    const questionId = String(fromUse?.id ?? '');
    const questionRev = Number(fromUse?.rev);
    const conceptId = String(snapshotSourceUse(data.to)?.id ?? '');
    const qFact = snap.factsById.get(questionId);
    if (
      !ulidPattern.test(questionId) || !ulidPattern.test(conceptId) || !qFact || !snap.factsById.has(conceptId) ||
      !Number.isSafeInteger(questionRev) || questionRev < 1 ||
      (authorizedQuestions && qFact.type === assetFactType && !authorizedQuestions.has(questionId))
    ) continue;
    links.push({
      questionId: factId(questionId), questionRev: questionRev as Revision, conceptId: factId(conceptId),
      edgeRef: { id: factId(fact.id), rev: fact.rev as Revision, type: knowledgeEdgeType },
    });
  }
  return links;
}

async function verifyEndpointFact(ctx: AssetReadContext, endpoint: KnowledgeEndpoint, fact: FactSnapshot | undefined, errorMsg: string) {
  if (!fact || knowledgeEndpointKind(fact) !== endpoint.kind) throw new KnowledgeEdgeBasisError(errorMsg);
  if (fact.type === assetType) await checkTextbookBasis(ctx.read, parseAsset(fact.value).basis ?? []);
  if (endpoint.blockId !== undefined) await openAssetReference(ctx.read, { fact: fact.ref, type: fact.type, anchor: { kind: 'block', blockId: endpoint.blockId } });
}

export async function verifyKnowledgeEdge(ctx: AssetReadContext, edge: KnowledgeEdge): Promise<readonly FactSnapshot[]> {
  const facts = new Map<string, FactSnapshot>();
  for (const use of edge.sourceUses) facts.set(knowledgeUseKey(use), await readKnowledgeUse(ctx, use));
  for (const ep of [edge.from, edge.to]) await verifyEndpointFact(ctx, ep, facts.get(knowledgeUseKey(ep.sourceUse)), '关系端点类型不符。');
  return [...facts.values()];
}

export async function verifyKnowledgeEdgeProposal(
  ctx: AssetReadContext, edge: KnowledgeEdge, purpose: 'storage' | 'teaching',
): Promise<readonly FactSnapshot[]> {
  const facts = await verifyKnowledgeEdge(ctx, edge);
  for (const use of edge.sourceUses) {
    const current = await ctx.read.fact(use.id, { mode: 'following' });
    if (current.ref.rev !== use.rev || current.accessEpoch !== use.accessEpoch) throw new KnowledgeEdgeBasisError('提议引用的来源版本已更新。');
    if (purpose === 'teaching' && !hasPurpose(current.purpose, 'teaching')) throw new KnowledgeEdgeBasisError('提议来源的学习用途已变化。');
  }
  return facts;
}

export async function readKnowledgeUse(ctx: AssetReadContext, use: KnowledgeSourceUse, requirePurpose?: string): Promise<FactSnapshot> {
  const fact = await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev, ...compact({ requirePurpose }) });
  if (fact.ref.learner !== ctx.learner || fact.ref.id !== use.id || fact.ref.rev !== use.rev) {
    throw new KnowledgeEdgeBasisError('来源访问代次已经变化。');
  }
  if (fact.accessEpoch === use.accessEpoch) return fact;
  const widened = await isPurposeWidenedContinuation(ctx.read, fact, use.accessEpoch);
  if (!widened || (requirePurpose !== undefined && !hasPurpose(widened.purpose, requirePurpose))) {
    throw new KnowledgeEdgeBasisError('来源访问代次已经变化。');
  }
  return widened;
}

export function parseEdgeClaim(value: unknown): KnowledgeEdge {
  const edge = parseKnowledgeEdge(value);
  if (edge.verification) throw new Error('边的核验证明由确认命令填写。');
  return edge;
}

/** Enforce strict acyclicity (no self-loops or directed cycles) on the prerequisite DAG subgraph. */
export function assertPrerequisiteDag(edges: readonly PrerequisiteDagEdgeInput[], candidate?: PrerequisiteDagEdgeInput): void {
  const adjacency = new Map<FactId, FactId[]>();
  for (const entry of candidate ? [...edges, candidate] : edges) {
    if (!isPrerequisiteDagEdgeKind(entry.kind)) continue;
    const fromId = 'fromId' in entry ? entry.fromId : entry.from.sourceUse.id;
    const toId = 'toId' in entry ? entry.toId : entry.to.sourceUse.id;
    if (fromId === toId) throw new KnowledgeEdgeCycleError(`先修子图存在自环：${fromId}。`);
    pushMapValue(adjacency, fromId, toId);
  }
  const state = new Map<FactId, 1 | 2>();
  const stack: FactId[] = [];
  const visit = (node: FactId) => {
    state.set(node, 1);
    stack.push(node);
    for (const target of adjacency.get(node) ?? []) {
      const s = state.get(target);
      if (s === 1) throw new KnowledgeEdgeCycleError(`先修子图存在环路：${[...stack.slice(stack.indexOf(target)), target].join(' -> ')}。`);
      if (s === undefined) visit(target);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of adjacency.keys()) if (state.get(node) === undefined) visit(node);
}

async function canonicalDagNodeId(ctx: AssetReadContext, endpoint: KnowledgeEndpoint): Promise<FactId> {
  if (!isEntityEndpoint(endpoint.kind)) return endpoint.sourceUse.id;
  const current = await findFact(ctx.read, endpoint.sourceUse.id);
  return current?.type === assetType ? (await openKnowledgeEntity(ctx.read, current.ref.id)).snapshot.ref.id : endpoint.sourceUse.id;
}

export async function verifyPrerequisiteEdgeDag(
  ctx: AssetReadContext, candidate: KnowledgeEdge, existingEdgeIds: readonly FactId[] = [],
): Promise<void> {
  if (!isPrerequisiteDagEdgeKind(candidate.kind)) return;
  const projected: PrerequisiteDagEdgeInput = {
    kind: candidate.kind, fromId: await canonicalDagNodeId(ctx, candidate.from), toId: await canonicalDagNodeId(ctx, candidate.to),
  };
  const candidateIds = new Set<FactId>(existingEdgeIds);
  for (const use of candidate.sourceUses) {
    if (use.id === candidate.from.sourceUse.id || use.id === candidate.to.sourceUse.id) continue;
    try {
      if ((await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev })).type === knowledgeEdgeType) candidateIds.add(use.id);
    } catch (error) { if (!(error instanceof FactNotFoundError)) throw error; }
  }
  const existing: PrerequisiteDagEdgeInput[] = [];
  for (const edgeId of candidateIds) {
    try {
      const { edge } = await openKnowledgeEdgeRevision(ctx, edgeId, { mode: 'following' });
      if (isPrerequisiteDagEdgeKind(edge.kind)) existing.push(edge);
    } catch (error) { if (!(error instanceof FactNotFoundError || error instanceof KnowledgeEdgeBasisError)) throw error; }
  }
  assertPrerequisiteDag(existing, projected);
}

export function parseEdgeWrite(input: unknown) {
  const value = record(input);
  const purpose = choice(value.purpose ?? 'storage', ['storage', 'teaching'] as const, '知识边用途');
  const existingPrerequisiteEdgeIds = opt(value.existingPrerequisiteEdgeIds, raw => list(raw).map(pageId));
  if (existingPrerequisiteEdgeIds && existingPrerequisiteEdgeIds.length > 128) throw new Error('已有先修边校验集合超过上限。');
  return { id: pageId(value.id), purpose, edge: parseEdgeClaim(value.edge), ...compact({ existingPrerequisiteEdgeIds }) };
}

export function parseEdgeEvidence(input: unknown) {
  const value = record(input);
  fields(value, 'method', 'edge');
  return { method: choice(value.method, ['trusted_source', 'independent_check'] as const, '核验方式'), edge: parseEdgeClaim(value.edge) };
}

export function matchingKnowledgeEdgeEvidence(proof: FactSnapshot, claim: KnowledgeEdge) {
  if (proof.type !== knowledgeEdgeEvidenceType) return undefined;
  const evidence = parseEdgeEvidence(proof.value);
  const normalize = (v: KnowledgeEdge) => ({ ...v, sourceUses: v.sourceUses.map(knowledgeUseKey).sort() });
  return JSON.stringify(normalize(evidence.edge)) === JSON.stringify(normalize(claim)) ? evidence : undefined;
}

export function edgePurposes(purpose: 'storage' | 'teaching', sources: readonly FactSnapshot[]): string[] {
  if (purpose === 'storage') return ['storage'];
  if (!sources.every(s => hasPurpose(s.purpose, 'teaching'))) throw new Error('知识边的来源未授权教学用途。');
  return ['storage', 'teaching'];
}

export async function writeKnowledgeEdge(
  ctx: AssetReadContext, input: ReturnType<typeof parseEdgeWrite> & { readonly verification?: KnowledgeSourceUse },
) {
  const proof = input.verification ? await readKnowledgeUse(ctx, input.verification) : undefined;
  if (proof && !matchingKnowledgeEdgeEvidence(proof, input.edge)) throw new KnowledgeEdgeEvidenceError('核验证明与待确认的有向边不符。');
  const sources = await verifyKnowledgeEdge(ctx, input.edge);
  await verifyPrerequisiteEdgeDag(ctx, input.edge, input.existingPrerequisiteEdgeIds);
  return [{
    kind: 'create' as const, id: input.id, factType: knowledgeEdgeType,
    data: input.verification ? { ...input.edge, verification: input.verification } : input.edge,
    purpose: edgePurposes(input.purpose, proof ? [...sources, proof] : sources),
  }];
}

async function verifiedEdgeBasis(ctx: AssetReadContext, edge: KnowledgeEdge) {
  const facts = await verifyKnowledgeEdge(ctx, edge);
  if (!edge.verification) return facts;
  const { verification, ...claim } = edge;
  const proof = await readKnowledgeUse(ctx, verification);
  if (!matchingKnowledgeEdgeEvidence(proof, claim)) throw new KnowledgeEdgeBasisError('图谱核验证据失效。');
  return [...facts, proof];
}

async function projectKnowledgeEndpoint(ctx: AssetReadContext, endpoint: KnowledgeEndpoint, fact: FactSnapshot) {
  if (fact.type !== assetType || !isEntityEndpoint(endpoint.kind)) return endpoint;
  const { snapshot, entity } = await openKnowledgeEntity(ctx.read, fact.ref.id);
  if (entity.kind !== endpoint.kind || snapshot.ref.learner !== ctx.learner ||
      (endpoint.blockId !== undefined && (snapshot.ref.id !== fact.ref.id || snapshot.ref.rev !== fact.ref.rev))) {
    throw new KnowledgeEdgeBasisError('图谱端点重定向后类型或锚点不再有效。');
  }
  return { ...endpoint, sourceUse: sourceUseOf(snapshot) };
}

async function projectKnowledgeEdge(ctx: AssetReadContext, edge: KnowledgeEdge, basis: readonly FactSnapshot[]) {
  const project = (endpoint: KnowledgeEndpoint) => projectKnowledgeEndpoint(ctx, endpoint,
    basis.find(f => f.ref.id === endpoint.sourceUse.id && f.ref.rev === endpoint.sourceUse.rev) ??
    basis.find(f => f.ref.id === endpoint.sourceUse.id && f.ref.rev > endpoint.sourceUse.rev)!);
  return { ...edge, from: await project(edge.from), to: await project(edge.to) };
}

export async function openKnowledgeWalkRoot(ctx: AssetReadContext, endpoint: KnowledgeEndpoint, mode: 'following' | 'pinned') {
  const root = await readKnowledgeUse(ctx, endpoint.sourceUse);
  await verifyEndpointFact(ctx, endpoint, root, '图谱起点类型不符。');
  return mode === 'following' ? projectKnowledgeEndpoint(ctx, endpoint, root) : endpoint;
}

async function readEdgeFact(
  ctx: AssetReadContext, id: FactId, options: Parameters<AssetReadContext['read']['fact']>[1], project: boolean,
  input?: { readonly acceptEdge?: (edge: KnowledgeEdge) => boolean; readonly classifyMalformed?: boolean },
) {
  const fact = await ctx.read.fact(id, options);
  if (fact.type !== knowledgeEdgeType) throw new KnowledgeEdgeBasisError('图谱边类型不符。');
  let edge: KnowledgeEdge;
  try { edge = parseKnowledgeEdge(fact.value); } catch (error) {
    if (!input?.classifyMalformed) throw error;
    throw new KnowledgeEdgeBasisError('候选知识边不符合关系契约。', { cause: error });
  }
  if (input?.acceptEdge && !input.acceptEdge(edge)) return undefined;
  const basis = await verifiedEdgeBasis(ctx, edge);
  return { fact, original: edge, projected: project ? await projectKnowledgeEdge(ctx, edge, basis) : edge };
}

export const openKnowledgeWalkEdge = (ctx: AssetReadContext, id: FactId, input: {
  readonly mode: 'following' | 'pinned';
  readonly acceptEdge?: (edge: KnowledgeEdge) => boolean; readonly classifyMalformed?: boolean;
}) => readEdgeFact(ctx, id, { mode: 'following' }, input.mode === 'following', input);

/** Opens only the edge candidates enumerated by the authorized bus query. */
export async function walkKnowledgeEdges(ctx: AssetReadContext, input: {
  readonly root: KnowledgeEndpoint; readonly edgeIds: readonly FactId[];
  readonly mode: 'following' | 'pinned'; readonly hops: 1 | 2;
  readonly direction?: 'inbound' | 'outbound' | 'both';
  readonly acceptEdge?: (edge: KnowledgeEdge) => boolean;
  readonly uniquePaths?: boolean; readonly unavailable?: (error: unknown) => boolean;
}) {
  if (input.edgeIds.length > 128 || (input.hops !== 1 && input.hops !== 2)) throw new Error('图谱展开超过上限。');
  const projectedRoot = await openKnowledgeWalkRoot(ctx, input.root, input.mode);
  const nodeKey = (ep: KnowledgeEndpoint) => JSON.stringify([ep.sourceUse.id, ep.sourceUse.rev, ep.blockId ?? null]);
  const rows = [];
  for (const id of new Set(input.edgeIds)) {
    try {
      const opened = await openKnowledgeWalkEdge(ctx, id, { mode: input.mode, classifyMalformed: Boolean(input.unavailable), ...compact({ acceptEdge: input.acceptEdge }) });
      if (opened) rows.push({ ref: opened.fact.ref, edgeUse: sourceUseOf(opened.fact), edge: opened.projected });
    } catch (error) { if (!input.unavailable?.(error)) throw error; }
  }
  type Step = { endpoint: KnowledgeEndpoint; hop: number; via: FactSnapshot['ref']; edge: KnowledgeEdge; trail: readonly { readonly edge: KnowledgeSourceUse; readonly endpoint: KnowledgeEndpoint }[] };
  const start = nodeKey(projectedRoot);
  const [visited, paths] = [new Set([start]), [] as Step[]];
  let frontier = new Map<string, Step['trail']>([[start, []]]);
  for (let hop = 1; hop <= input.hops && frontier.size; hop++) {
    const matches = new Map<string, Step | null>();
    for (const { ref, edgeUse, edge } of rows) {
      const forward = input.direction !== 'inbound' ? frontier.get(nodeKey(edge.from)) : undefined;
      const reverse = input.direction !== 'outbound' ? frontier.get(nodeKey(edge.to)) : undefined;
      for (const { endpoint, prior } of [...(forward ? [{ endpoint: edge.to, prior: forward }] : []), ...(reverse ? [{ endpoint: edge.from, prior: reverse }] : [])]) {
        const k = nodeKey(endpoint);
        if (visited.has(k)) continue;
        if (matches.has(k)) {
          if (input.uniquePaths) matches.set(k, null);
          continue;
        }
        matches.set(k, { endpoint, hop, via: ref, edge, trail: [...prior, { edge: edgeUse, endpoint }] });
      }
    }
    frontier = new Map();
    for (const [k, step] of matches) {
      visited.add(k);
      if (!step) continue;
      paths.push(step);
      frontier.set(k, step.trail);
    }
  }
  return { root: projectedRoot, paths };
}

/** Following projects canonical endpoints. The snapshot and evidence keep their recorded identities. */
export async function openKnowledgeEdgeRevision(ctx: AssetReadContext, id: FactId, options: Parameters<AssetReadContext['read']['fact']>[1]) {
  const { fact: snapshot, projected: edge } = (await readEdgeFact(ctx, id, options, options.mode === 'following'))!;
  if (edge.from.sourceUse.id === edge.to.sourceUse.id && edge.from.blockId === edge.to.blockId) throw new KnowledgeEdgeBasisError('图谱边的两端已合并为同一实体。');
  return { snapshot, edge };
}

/** Direction names refer to the original from/to endpoints. Unknown exposure is ineligible. */
export function canUseDistinguishingVariant(
  edge: KnowledgeEdge, previous: FactId, exposure: 'unseen' | 'solution_seen' | 'unknown',
  requiredRelation: 'single_condition' | 'numbers_only' = 'single_condition',
) {
  const rel = edge.variant;
  if (edge.kind !== 'variant_of' || rel?.relation !== requiredRelation || exposure === 'unknown') return false;
  if (edge.from.sourceUse.id !== previous && edge.to.sourceUse.id !== previous) return false;
  return exposure === 'unseen' || rel.spoilsNext === 'none' ||
    (edge.to.sourceUse.id === previous ? rel.spoilsNext === 'latter' : rel.spoilsNext === 'former');
}
