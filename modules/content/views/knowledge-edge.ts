import {
  commandStorageRead, factId, isFactMemoryHeld, isFactUnavailable, listReadableFactRefs, revisionsOnlyChangeGrants,
  verifyGrantOnlyRevisions, type FactId, type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import {
  AssetBasisError, assetType, checkQuestionTeachingSources, checkSharedMaterialProvenance, checkTextbookBasis,
  isPurposeWidenedContinuation, openAssetReference, parseAsset, textbookPageFrom, textbookPageType,
  type AssetReadContext,
} from './asset-contract.ts';
import { getOrInit, pushMapValue } from './content-guard.ts';
import {
  misconceptionSourceOrigins, parseMisconceptionTurnUses, resolveMisconceptionParent,
} from './misconception-source.ts';
import { openKnowledgeEntity } from './knowledge-entity.ts';
import {
  choice, compact, contentInvalid, dedupeStrings, fields, findFact, hasPurpose, isPlainObject, key, list, opt, pageId,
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

const knowledgeEndpointKinds = ['concept', 'question', 'method', 'archetype', 'note', 'source', 'chapter', 'work', 'claim', 'misconception'] as const;
export type KnowledgeEndpointKind = (typeof knowledgeEndpointKinds)[number];
export const endpointKindByAssetKind: Readonly<Record<string, KnowledgeEndpointKind>> = {
  concept: 'concept', question: 'question', method: 'method', archetype: 'archetype',
  textbook: 'chapter', capture: 'source', discipline: 'source', page: 'note',
};
export const endpointKindsByFactType: Readonly<Record<string, KnowledgeEndpointKind>> = {
  'content.textbookPage': 'chapter', 'capture.source': 'source', 'activity.intakeDocument': 'source',
  'activity.organizerNote': 'note', 'activity.workbookAttempt': 'work', 'activity.retentionPosttestSubmission': 'work',
  'activity.recallSubmission': 'work', 'activity.studyRecord': 'work', 'companion.claim': 'claim', 'companion.memoryAssertion': 'claim',
  'learner.misconceptionPattern': 'misconception',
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
export const hasHeldKnowledgeSource = (edge: KnowledgeEdge, held: ReadonlySet<string>) =>
  edge.sourceUses.some(use => held.has(use.id));
export const isEntityEndpoint = (kind: KnowledgeEndpointKind) =>
  kind === 'concept' || kind === 'method' || kind === 'archetype';
export const isMotifEndpoint = (kind: KnowledgeEndpointKind) => kind === 'concept' || kind === 'archetype';
export const isExplainsSourceEndpoint = (kind: KnowledgeEndpointKind) =>
  kind === 'chapter' || kind === 'note' || kind === 'source';

/** Pure content-domain isolation check matching curiosity wilderness and turn-only facts. */
export function isIsolatedGraphFact(
  fact: { readonly type?: string; readonly purpose?: readonly string[]; readonly value?: unknown },
): boolean {
  if (fact.type === 'learner.openQuestion') return true;
  if (Array.isArray(fact.purpose) && fact.purpose.some(
    p => p === 'curiosity' || p === 'turn-only' || p.startsWith('turn-only:'),
  )) return true;
  if (isPlainObject(fact.value)) {
    if (fact.value.turnOnly === true || fact.value.curiosityWilderness === true ||
        fact.value.purpose === 'curiosity') return true;
    if (Array.isArray(fact.value.purpose) && fact.value.purpose.includes('curiosity')) return true;
  }
  return false;
}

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
      (value.relation !== undefined && !relation) || (relation === 'single_condition' && changed.length !== 1)) {
    throw contentInvalid('变式条件或 spoilsNext 方向无效。');
  }
  return { familyId: key(value.familyId), preserved, changed, spoilsNext, ...compact({ relation }) };
}

export function parseMotifBridge(input: unknown): KnowledgeMotifBridge {
  const value = record(input);
  fields(value, 'sharedSkeleton', 'analogyBreakdown', 'disciplines');
  const sharedSkeleton = text(value.sharedSkeleton, '共享骨架').trim();
  const analogyBreakdown = text(value.analogyBreakdown, '类比失效断裂点').trim();
  const rawDisciplines = list(value.disciplines).map(item => text(item, '学科标签').normalize('NFKC').trim());
  if (rawDisciplines.some(item => item.length > 80)) {
    throw contentInvalid('跨域母题边的学科标签不能超过 80 字。');
  }
  const distinct = dedupeStrings(rawDisciplines, true);
  if (!sharedSkeleton || sharedSkeleton.length > 1000) throw contentInvalid('跨域母题边必须提供有效的共享骨架说明。');
  if (!analogyBreakdown || analogyBreakdown.length > 1000) {
    throw contentInvalid('跨域母题边必须提供非空的类比失效断裂点。');
  }
  if (distinct.length < 2 || distinct.length > 16) throw contentInvalid('跨域母题边至少跨越两个不同学科。');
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
  if (!sourceUses.length || sourceUses.length > 32 || scope.length > 1000) throw contentInvalid('知识边的来源或适用范围无效。');
  const seen = new Set(sourceUses.map(knowledgeUseKey));
  if (seen.size !== sourceUses.length) throw contentInvalid('来源使用见证不能重复。');
  if ((isPrerequisiteDagEdgeKind(kind) || kind === 'encompasses') && from.sourceUse.id === to.sourceUse.id) {
    throw new KnowledgeEdgeCycleError('知识边不能指向自身：先修有向边禁止自环。');
  }
  if (from.sourceUse.id === to.sourceUse.id && from.blockId === to.blockId) throw contentInvalid('知识边不能指向自身。');
  if (!seen.has(knowledgeUseKey(from.sourceUse)) || !seen.has(knowledgeUseKey(to.sourceUse))) {
    throw contentInvalid('每个端点必须来自实际来源使用见证。');
  }
  if ((kind === 'variant_of') !== (value.variant !== undefined)) {
    throw contentInvalid(kind === 'variant_of' ? '变式边需要两道题及变式条件。' : '只有变式边可以保存变式条件。');
  }
  if ((kind === 'shares_motif') !== (value.motifBridge !== undefined)) {
    throw contentInvalid(kind === 'shares_motif'
      ? '跨域母题边必须提供共享骨架、类比失效断裂点与至少两个学科。'
      : '只有跨域母题边可以保存母题桥接信息。');
  }
  if (kind === 'shares_motif') {
    if (from.sourceUse.id === to.sourceUse.id) {
      throw new KnowledgeEdgeCycleError('跨域母题边不能指向自身。');
    }
    if (!isMotifEndpoint(from.kind) || !isMotifEndpoint(to.kind)) {
      throw contentInvalid('跨域母题边两端必须是合法的概念或母题端点。');
    }
    if (from.blockId !== undefined || to.blockId !== undefined) {
      throw contentInvalid('跨域母题边不能绑定块级锚点。');
    }
  }
  if (kind === 'explains') {
    if (!isExplainsSourceEndpoint(from.kind) || !isEntityEndpoint(to.kind)) {
      throw contentInvalid('讲解关系须由教材、笔记或来源指向概念、方法或母题。');
    }
    if (to.blockId !== undefined) {
      throw contentInvalid('讲解关系的目标实体不能带块级锚点。');
    }
  }
  const epRule = ENDPOINT_RULES[kind];
  if (epRule && ((epRule[0] !== null && from.kind !== epRule[0]) || to.kind !== epRule[1])) {
    throw contentInvalid(epRule[2]);
  }
  if (kind === 'addresses_pitfall') {
    if (to.kind === 'misconception') {
      if (!['question', 'chapter', 'note'].includes(from.kind)) throw contentInvalid('错因关联须由题目或教材块指向错因模式。');
    } else if (!['work', 'claim'].includes(to.kind)) {
      throw contentInvalid('纠正常见错误关系须指向错因模式。');
    }
  } else if (from.kind === 'misconception' || to.kind === 'misconception') {
    throw contentInvalid('错因模式端点仅用于纠正常见错误关系。');
  }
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

const misconceptionOrigins = misconceptionSourceOrigins;
type MisconceptionPatternShape = {
  conceptId: FactId; patternKey: string; sourceRefs: readonly Record<string, unknown>[];
  mergedIntoId: FactId | null; withdrawn: boolean;
};
function misconceptionPatternShape(value: unknown): MisconceptionPatternShape {
  const data = record(value);
  const conceptId = factId(text(data.conceptId, '错因概念'));
  const patternKey = text(data.patternKey, '错因模式标识');
  const sourceRefs = list(data.sourceRefs).map(record);
  if (!ulidPattern.test(conceptId) || !patternKey || patternKey.length > 120 || !sourceRefs.length ||
      sourceRefs.length > 128 || typeof data.withdrawn !== 'boolean') throw new KnowledgeEdgeBasisError('错因模式事实无效。');
  const mergedIntoId = data.mergedIntoId === null || data.mergedIntoId === undefined
    ? null : factId(text(data.mergedIntoId, '错因重定向'));
  if (mergedIntoId !== null && !ulidPattern.test(mergedIntoId)) throw new KnowledgeEdgeBasisError('错因模式重定向无效。');
  return { conceptId, patternKey, sourceRefs, mergedIntoId, withdrawn: data.withdrawn };
}

const patternFactHeld = (ctx: AssetReadContext, id: FactId) => isFactMemoryHeld(ctx.read, id);

async function verifyPatternSourceEvidence(
  ctx: AssetReadContext, pattern: MisconceptionPatternShape, origin: string, itemId: string,
  source: FactSnapshot, use: KnowledgeSourceUse, entry: Record<string, unknown>,
): Promise<void> {
  if (record(source.value).turnOnly === true ||
      source.purpose.some(useName => useName === 'turn-only' || useName.startsWith('turn-only:'))) {
    throw new KnowledgeEdgeBasisError('错因模式来源不能是仅本轮内容。');
  }
  if (source.ref.rev !== use.rev) {
    const grantOnly = origin === 'activity.workbookAttempt' && source.ref.rev > use.rev &&
      BigInt(source.accessEpoch) - BigInt(use.accessEpoch) === BigInt(source.ref.rev - use.rev) &&
      await verifyGrantOnlyRevisions(ctx.read, source.ref.id, use.rev, source.ref.rev);
    if (!grantOnly) throw new KnowledgeEdgeBasisError('错因模式来源授权历史异常。');
  }
  let turnUses: readonly string[] | undefined;
  try { turnUses = parseMisconceptionTurnUses(origin, entry.turnUses); }
  catch { throw new KnowledgeEdgeBasisError('错因模式来源用途无效。'); }
  if (origin === 'activity.studyTurn' && !turnUses?.length) {
    throw new KnowledgeEdgeBasisError('错因模式对话来源用途无效。');
  }
  const parent = await resolveMisconceptionParent(ctx.read, origin, source, {
    ...(origin === 'activity.workbookCorrection' || origin === 'activity.studyTurn'
      ? { item: { conceptId: pattern.conceptId, itemId } } : {}),
  });
  if (!parent.ok) throw new KnowledgeEdgeBasisError('错因模式父作答或父回合已失效或未授权。');
  const data = record(source.value);
  if (origin === 'activity.workbookAttempt') {
    const questions = list(record(data.paper).questions).map(record);
    const question = questions.find(row => row.id === itemId);
    const feedback = list(data.feedback).map(record).find(row => row.questionId === itemId);
    const result = feedback?.result;
    if (!question || !list(question.conceptIds).includes(pattern.conceptId) || !feedback ||
        (result !== 'incorrect' && result !== 'partial')) {
      throw new KnowledgeEdgeBasisError('错因模式来源题位或概念已失效。');
    }
  } else if (origin === 'activity.interactiveCheck') {
    if (!list(data.conceptIds).includes(pattern.conceptId) || data.evidenceTier === 'self_report' ||
        !['incorrect', 'correct'].includes(String(data.outcome))) {
      throw new KnowledgeEdgeBasisError('错因模式即时检查来源无效。');
    }
    if (parent.parent && typeof data.sessionId === 'string' &&
        record(parent.parent.value).sessionId !== data.sessionId) {
      throw new KnowledgeEdgeBasisError('错因模式即时检查父回合不符。');
    }
  } else if (origin === 'activity.workbookCorrection') {
    if (data.itemId !== itemId) throw new KnowledgeEdgeBasisError('错因模式订正来源无效。');
  } else if (origin === 'learner.cognitiveRebuttal') {
    if (data.conceptId !== pattern.conceptId) throw new KnowledgeEdgeBasisError('错因模式反驳来源概念不符。');
  } else if (origin === 'companion.memoryAssertion') {
    const belief = record(data.belief);
    if (data.kind !== 'observation' || record(data.scope).object !== pattern.conceptId ||
        belief.forgotten === true || typeof belief.turn !== 'string' || !belief.turn) {
      throw new KnowledgeEdgeBasisError('错因模式断言来源无效。');
    }
  } else if (origin === 'activity.studyTurn') {
    const object = record(data.currentObject);
    if (data.turnOnly === true || object.kind !== 'attempt' || object.itemId !== itemId ||
        typeof object.basisDigest !== 'string' || !object.basisDigest || typeof object.id !== 'string') {
      throw new KnowledgeEdgeBasisError('错因模式对话来源无效。');
    }
    if (parent.parent && Number.isSafeInteger(object.rev) && parent.parent.ref.rev < Number(object.rev)) {
      throw new KnowledgeEdgeBasisError('错因模式对话来源版本无效。');
    }
  }
}

async function verifyMisconceptionEndpoint(
  ctx: AssetReadContext, endpoint: KnowledgeEndpoint, fact: FactSnapshot, depth = 0, seen = new Set<string>(),
): Promise<void> {
  if (endpoint.blockId !== undefined) throw new KnowledgeEdgeBasisError('错因模式端点不能带教材块锚点。');
  if (depth > 16 || seen.has(fact.ref.id)) throw new KnowledgeEdgeBasisError('错因模式合并形成环路或链过长。');
  seen.add(fact.ref.id);
  if (await patternFactHeld(ctx, fact.ref.id)) throw new KnowledgeEdgeBasisError('错因模式端点已暂缓。');
  const pinned = misconceptionPatternShape(fact.value);
  if (pinned.withdrawn) throw new KnowledgeEdgeBasisError('错因模式已撤回。');
  let current: FactSnapshot;
  try { current = await ctx.read.fact(fact.ref.id, { mode: 'following' }); }
  catch { throw new KnowledgeEdgeBasisError('错因模式已失效或未授权。'); }
  if (current.ref.learner !== ctx.learner || current.type !== fact.type) {
    throw new KnowledgeEdgeBasisError('错因模式端点类型不符。');
  }
  const data = misconceptionPatternShape(current.value);
  if (data.withdrawn) throw new KnowledgeEdgeBasisError('错因模式已撤回。');
  if (data.conceptId !== pinned.conceptId) throw new KnowledgeEdgeBasisError('错因模式概念不可变更。');
  if (await patternFactHeld(ctx, data.conceptId)) throw new KnowledgeEdgeBasisError('错因模式概念已暂缓。');
  try {
    const concept = await ctx.read.fact(data.conceptId, { mode: 'following' });
    const value = record(concept.value);
    if (concept.ref.learner !== ctx.learner || knowledgeEndpointKind(concept) !== 'concept' ||
        value.kind !== 'concept' || value.merged_into != null || value.mergedInto != null) throw new Error('concept');
  } catch { throw new KnowledgeEdgeBasisError('错因模式概念端点已失效或未授权。'); }
  for (const source of data.sourceRefs) {
    const origin = String(source.origin ?? '');
    const itemId = String(source.itemId ?? '');
    if (!misconceptionOrigins.has(origin) || !itemId || itemId.length > 256) {
      throw new KnowledgeEdgeBasisError('错因模式来源见证无效。');
    }
    const use = sourceUse({ id: source.id, rev: source.rev, accessEpoch: source.accessEpoch });
    if (await patternFactHeld(ctx, use.id)) throw new KnowledgeEdgeBasisError('错因模式来源已暂缓。');
    let opened: FactSnapshot;
    try { opened = await ctx.read.fact(use.id, { mode: 'following' }); }
    catch { throw new KnowledgeEdgeBasisError('错因模式来源已失效或未授权。'); }
    if (opened.type !== origin || opened.ref.learner !== ctx.learner) {
      throw new KnowledgeEdgeBasisError('错因模式来源类型不符。');
    }
    if (opened.ref.rev === use.rev) {
      if (opened.accessEpoch !== use.accessEpoch) throw new KnowledgeEdgeBasisError('错因模式来源已失效或未授权。');
    } else if (origin !== 'activity.workbookAttempt' || opened.ref.rev < use.rev ||
        BigInt(opened.accessEpoch) - BigInt(use.accessEpoch) !== BigInt(opened.ref.rev - use.rev)) {
      throw new KnowledgeEdgeBasisError('错因模式来源已失效或未授权。');
    }
    await verifyPatternSourceEvidence(ctx, data, origin, itemId, opened, use, source);
  }
  if (data.mergedIntoId !== null) {
    if (await patternFactHeld(ctx, data.mergedIntoId)) throw new KnowledgeEdgeBasisError('错因模式重定向目标已暂缓。');
    let target: FactSnapshot;
    try { target = await ctx.read.fact(data.mergedIntoId, { mode: 'following' }); }
    catch { throw new KnowledgeEdgeBasisError('错因模式重定向目标不可用。'); }
    if (knowledgeEndpointKind(target) !== 'misconception' || target.ref.learner !== ctx.learner) {
      throw new KnowledgeEdgeBasisError('错因模式重定向目标类型不符。');
    }
    if (misconceptionPatternShape(target.value).conceptId !== data.conceptId) {
      throw new KnowledgeEdgeBasisError('错因模式重定向不能跨概念。');
    }
    await verifyMisconceptionEndpoint(ctx, endpoint, target, depth + 1, seen);
  }
}

async function verifyEndpointFact(
  ctx: AssetReadContext, endpoint: KnowledgeEndpoint, fact: FactSnapshot | undefined, errorMsg: string,
) {
  if (!fact || knowledgeEndpointKind(fact) !== endpoint.kind) throw new KnowledgeEdgeBasisError(errorMsg);
  if (endpoint.kind === 'misconception') { await verifyMisconceptionEndpoint(ctx, endpoint, fact); return; }
  if (fact.type === assetType) await checkTextbookBasis(ctx.read, parseAsset(fact.value).basis ?? []);
  if (fact.type === textbookPageType) {
    const page = textbookPageFrom(fact);
    if (page.archived) throw new KnowledgeEdgeBasisError('教材页已归档。');
    await checkTextbookBasis(ctx.read, page.basis ?? []);
  }
  if (endpoint.blockId !== undefined) {
    try {
      await openAssetReference(ctx.read, {
        fact: fact.ref, type: fact.type, anchor: { kind: 'block', blockId: endpoint.blockId },
      });
    } catch (error) {
      if (error instanceof AssetBasisError) throw new KnowledgeEdgeBasisError(error.message);
      throw error;
    }
  }
}

export async function readEdgeSources(ctx: AssetReadContext, edge: KnowledgeEdge, purpose?: string) {
  const facts = new Map<string, FactSnapshot>();
  for (const use of edge.sourceUses) facts.set(knowledgeUseKey(use), await readKnowledgeUse(ctx, use, purpose));
  return facts;
}

export async function verifyKnowledgeEdge(ctx: AssetReadContext, edge: KnowledgeEdge): Promise<readonly FactSnapshot[]> {
  const facts = await readEdgeSources(ctx, edge);
  for (const ep of [edge.from, edge.to]) await verifyEndpointFact(ctx, ep, facts.get(knowledgeUseKey(ep.sourceUse)), '关系端点类型不符。');
  return [...facts.values()];
}

async function resolveCanonicalEndpointId(
  ctx: AssetReadContext,
  endpoint: KnowledgeEndpoint,
  basis?: readonly FactSnapshot[],
  cache?: Map<FactId, FactId>,
): Promise<FactId> {
  const id = endpoint.sourceUse.id;
  if (endpoint.kind === 'misconception') {
    const fact = basis?.find(f => f.ref.id === id) ?? await ctx.read.fact(id, { mode: 'following' });
    return (await projectKnowledgeEndpoint(ctx, endpoint, fact)).sourceUse.id;
  }
  if (!isEntityEndpoint(endpoint.kind)) return id;
  const cached = cache?.get(id);
  if (cached !== undefined) return cached;
  const current = await findFact(ctx.read, id);
  const resolved = current?.type === assetType
    ? (await openKnowledgeEntity(ctx.read, current.ref.id)).snapshot.ref.id
    : id;
  cache?.set(id, resolved);
  return resolved;
}

/** Reject edges that collapse into a self-loop after canonical entity/misconception redirects. */
export async function assertNoCanonicalSelfLoop(
  ctx: AssetReadContext,
  edge: KnowledgeEdge,
  basis?: readonly FactSnapshot[],
  cache?: Map<FactId, FactId>,
): Promise<{ readonly fromId: FactId; readonly toId: FactId }> {
  const [fromId, toId] = await Promise.all([
    resolveCanonicalEndpointId(ctx, edge.from, basis, cache),
    resolveCanonicalEndpointId(ctx, edge.to, basis, cache),
  ]);
  if (fromId === toId) {
    if (isPrerequisiteDagEdgeKind(edge.kind) || edge.kind === 'encompasses' || edge.kind === 'shares_motif') {
      throw new KnowledgeEdgeCycleError('知识边重定向后指向同一实体，禁止自环。');
    }
    if (edge.from.blockId === edge.to.blockId) {
      throw new KnowledgeEdgeCycleError('知识边重定向后指向同一实体与锚点，禁止自环。');
    }
  }
  return { fromId, toId };
}

export async function verifyKnowledgeEdgeProposal(
  ctx: AssetReadContext, edge: KnowledgeEdge, purpose: 'storage' | 'teaching',
): Promise<readonly FactSnapshot[]> {
  const facts = await verifyKnowledgeEdge(ctx, edge);
  for (const use of edge.sourceUses) {
    const current = await ctx.read.fact(use.id, {
      mode: 'following', ...(purpose === 'teaching' && { requirePurpose: purpose }),
    });
    if (current.ref.rev !== use.rev || current.accessEpoch !== use.accessEpoch) {
      throw new KnowledgeEdgeBasisError('提议引用的来源版本已更新。');
    }
    if (purpose === 'teaching' && !hasPurpose(current.purpose, 'teaching')) {
      throw new KnowledgeEdgeBasisError('提议来源的学习用途已变化。');
    }
  }
  await assertNoCanonicalSelfLoop(ctx, edge, facts);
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
  if (edge.verification) throw contentInvalid('边的核验证明由确认命令填写。');
  return edge;
}

export const PREREQ_DAG_BFS_LIMITS = {
  maxNodes: 256,
  maxEdges: 512,
  maxDepth: 32,
  maxIndexedEdges: 1024,
} as const;

export function checkPrerequisiteReachability(
  adjacency: ReadonlyMap<FactId, readonly FactId[]>,
  start: FactId,
  target: FactId,
  limits: {
    readonly maxNodes: number; readonly maxEdges: number; readonly maxDepth: number;
  } = PREREQ_DAG_BFS_LIMITS,
): { readonly reachable: boolean; readonly truncated: boolean; readonly path?: readonly FactId[] } {
  if (start === target) return { reachable: true, truncated: false, path: [start] };
  const visited = new Set<FactId>([start]);
  const parent = new Map<FactId, FactId>();
  let frontier: FactId[] = [start];
  let inspectedEdges = 0;
  let depth = 0;
  while (frontier.length > 0) {
    if (depth >= limits.maxDepth) return { reachable: false, truncated: true };
    depth += 1;
    const nextFrontier: FactId[] = [];
    for (const node of frontier) {
      for (const next of adjacency.get(node) ?? []) {
        inspectedEdges += 1;
        if (inspectedEdges > limits.maxEdges) return { reachable: false, truncated: true };
        if (next === target) {
          const chain: FactId[] = [target];
          let cur: FactId | undefined = node;
          while (cur !== undefined) {
            chain.push(cur);
            cur = parent.get(cur);
          }
          chain.reverse();
          return { reachable: true, truncated: false, path: chain };
        }
        if (!visited.has(next)) {
          if (visited.size >= limits.maxNodes) return { reachable: false, truncated: true };
          visited.add(next);
          parent.set(next, node);
          nextFrontier.push(next);
        }
      }
    }
    frontier = nextFrontier;
  }
  return { reachable: false, truncated: false };
}

/** Follow entity merged_into redirects without failing on stale textbook basis; loop-safe. */
export async function resolveCanonicalEntityId(
  read: AssetReadContext['read'],
  id: FactId,
  cache?: Map<FactId, FactId>,
): Promise<FactId> {
  const cached = cache?.get(id);
  if (cached !== undefined) return cached;
  let currentId = id;
  const trail: FactId[] = [];
  const visited = new Set<FactId>();
  while (!visited.has(currentId)) {
    const hit = cache?.get(currentId);
    if (hit !== undefined) {
      currentId = hit;
      break;
    }
    visited.add(currentId);
    trail.push(currentId);
    let snap: FactSnapshot;
    try {
      snap = await read.fact(currentId, { mode: 'following' });
    } catch (error) {
      if (isFactUnavailable(error)) break;
      throw error;
    }
    if (snap.type !== assetType) break;
    let nextId: FactId | null = null;
    try {
      const asset = parseAsset(snap.value);
      if (asset.kind === 'concept' || asset.kind === 'method' || asset.kind === 'archetype') {
        nextId = asset.merged_into;
      }
    } catch {
      const raw = isPlainObject(snap.value) ? snap.value : undefined;
      const redirect = raw?.merged_into ?? raw?.mergedInto;
      if (typeof redirect === 'string' && ulidPattern.test(redirect)) nextId = factId(redirect);
    }
    if (nextId === null) break;
    currentId = nextId;
  }
  if (cache) for (const step of trail) cache.set(step, currentId);
  return currentId;
}

export function extractPrerequisiteEdgeEndpoints(
  value: unknown,
): { readonly fromId: FactId; readonly toId: FactId } | 'skip' | 'invalid' {
  try {
    const parsed = parseKnowledgeEdge(value);
    if (!isPrerequisiteDagEdgeKind(parsed.kind)) return 'skip';
    return { fromId: parsed.from.sourceUse.id, toId: parsed.to.sourceUse.id };
  } catch {
    if (!isPlainObject(value)) return 'skip';
    const kind = value.kind;
    if (typeof kind !== 'string' || !prerequisiteDagEdgeKindSet.has(kind)) return 'skip';
    const rawFrom = snapshotSourceUse(value.from)?.id;
    const rawTo = snapshotSourceUse(value.to)?.id;
    if (typeof rawFrom === 'string' && ulidPattern.test(rawFrom) &&
        typeof rawTo === 'string' && ulidPattern.test(rawTo)) {
      return { fromId: factId(rawFrom), toId: factId(rawTo) };
    }
    return 'invalid';
  }
}

export type VerifyPrerequisiteDagOptions = Readonly<{
  readonly excludeEdgeId?: FactId;
  readonly limits?: typeof PREREQ_DAG_BFS_LIMITS;
  readonly useCommandStorageScope?: boolean;
}>;

/** Bounded BFS over canonical prerequisite DAG edges; fails closed on cycle or limit truncation. */
export async function verifyPrerequisiteDagBounded(
  ctx: AssetReadContext,
  candidate: KnowledgeEdge,
  existingEdgeIds: readonly FactId[] = [],
  options?: VerifyPrerequisiteDagOptions,
): Promise<void> {
  await assertNoCanonicalSelfLoop(ctx, candidate);
  if (!isPrerequisiteDagEdgeKind(candidate.kind)) return;
  const limits = options?.limits ?? PREREQ_DAG_BFS_LIMITS;
  const dagRead = options?.useCommandStorageScope ? (commandStorageRead(ctx.read) ?? ctx.read) : ctx.read;
  const canonCache = new Map<FactId, FactId>();
  const [fromId, toId] = await Promise.all([
    resolveCanonicalEntityId(dagRead, candidate.from.sourceUse.id, canonCache),
    resolveCanonicalEntityId(dagRead, candidate.to.sourceUse.id, canonCache),
  ]);
  if (fromId === toId) {
    throw new KnowledgeEdgeCycleError('知识边重定向后指向同一实体，禁止自环。');
  }
  const edgeIds = new Set<FactId>(existingEdgeIds);
  for (const { id, rev } of candidate.sourceUses) {
    if (id === candidate.from.sourceUse.id || id === candidate.to.sourceUse.id) continue;
    try {
      if ((await ctx.read.fact(id, { mode: 'pinned', rev })).type === knowledgeEdgeType) edgeIds.add(id);
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
    }
  }
  const indexed = await listReadableFactRefs(
    dagRead, [knowledgeEdgeType], limits.maxIndexedEdges, { kinds: prerequisiteDagEdgeKinds },
  );
  if (indexed.length >= limits.maxIndexedEdges) {
    throw new KnowledgeEdgeCycleError('先修子图边数超出有界校验上限，已保守拒绝写入。');
  }
  for (const ref of indexed) edgeIds.add(ref.id);
  if (options?.excludeEdgeId !== undefined) edgeIds.delete(options.excludeEdgeId);

  const adjacency = new Map<FactId, FactId[]>();
  for (const edgeId of edgeIds) {
    let snap: FactSnapshot;
    try {
      snap = await dagRead.fact(edgeId, { mode: 'following' });
    } catch (error) {
      if (isFactUnavailable(error)) continue;
      throw error;
    }
    if (snap.type !== knowledgeEdgeType) continue;
    const endpoints = extractPrerequisiteEdgeEndpoints(snap.value);
    if (endpoints === 'skip') continue;
    if (endpoints === 'invalid') {
      throw new KnowledgeEdgeCycleError('先修子图存在无法解析的先修边，已保守拒绝写入。');
    }
    const [eFrom, eTo] = await Promise.all([
      resolveCanonicalEntityId(dagRead, endpoints.fromId, canonCache),
      resolveCanonicalEntityId(dagRead, endpoints.toId, canonCache),
    ]);
    pushMapValue(adjacency, eFrom, eTo);
  }
  const verdict = checkPrerequisiteReachability(adjacency, toId, fromId, limits);
  if (verdict.reachable) {
    throw new KnowledgeEdgeCycleError('先修子图存在有向环路，禁止写入。');
  }
  if (verdict.truncated) {
    throw new KnowledgeEdgeCycleError('先修子图环路检查超出有界上限，已保守拒绝写入。');
  }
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

export function parseEdgeWrite(input: unknown) {
  const value = record(input);
  const purpose = choice(value.purpose ?? 'storage', ['storage', 'teaching'] as const, '知识边用途');
  const existingPrerequisiteEdgeIds = opt(value.existingPrerequisiteEdgeIds, raw => list(raw).map(pageId));
  if (existingPrerequisiteEdgeIds && existingPrerequisiteEdgeIds.length > 128) {
    throw contentInvalid('已有先修边校验集合超过上限。');
  }
  return { id: pageId(value.id), purpose, edge: parseEdgeClaim(value.edge), ...compact({ existingPrerequisiteEdgeIds }) };
}

export function motifCheckText(check: FactSnapshot, turnId: string) {
  const data = record(check.value);
  if (check.type !== 'activity.interactiveCheck' || data.checkId !== check.ref.id || data.turnId !== turnId ||
      data.intent !== 'probe' || data.outcome === 'skipped') return;
  const { answers } = record(data.response);
  if (!Array.isArray(answers) || answers.length !== 1) return;
  const answer = answers[0]?.value;
  if (answer?.kind === 'text' && typeof answer.value === 'string') return answer.value.trim();
}

export function parseEdgeEvidence(input: unknown) {
  const value = record(input);
  fields(value, 'method', 'edge', 'motifNote');
  const edge = parseEdgeClaim(value.edge);
  const method = choice(value.method, ['trusted_source', 'independent_check'] as const, '核验方式');
  const motifNote = opt(value.motifNote, raw => {
    const note = record(raw);
    fields(note, 'edgeRef', 'turnRef', 'offset', 'checkRef');
    const offset = note.offset;
    if (edge.kind !== 'shares_motif' || method !== 'independent_check' ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= 4000) {
      throw contentInvalid('跨域反例必须指向共享母题和本人作答。');
    }
    const checkRef = opt(note.checkRef, sourceUse);
    return { edgeRef: sourceUse(note.edgeRef), turnRef: sourceUse(note.turnRef), offset, ...compact({ checkRef }) };
  });
  return { method, edge, ...compact({ motifNote }) };
}

export function matchingKnowledgeEdgeEvidence(proof: FactSnapshot, claim: KnowledgeEdge) {
  if (proof.type !== knowledgeEdgeEvidenceType) return undefined;
  let evidence;
  try { evidence = parseEdgeEvidence(proof.value); } catch { return undefined; }
  // 反例只作边界笔记，不能充当整条边的核验证明。
  if (evidence.motifNote) return undefined;
  const normalize = (v: KnowledgeEdge) => ({ ...v, sourceUses: v.sourceUses.map(knowledgeUseKey).sort() });
  return JSON.stringify(normalize(evidence.edge)) === JSON.stringify(normalize(claim)) ? evidence : undefined;
}

async function readEdgeProof(ctx: AssetReadContext, edge: KnowledgeEdge) {
  if (!edge.verification) return;
  const { verification, ...claim } = edge;
  const proof = await readKnowledgeUse(ctx, verification);
  if (!matchingKnowledgeEdgeEvidence(proof, claim)) throw new KnowledgeEdgeBasisError('图谱核验证据失效。');
  return proof;
}

async function currentEndpoint(tx: ReadTransaction, endpoint: KnowledgeEndpoint, fact: FactSnapshot) {
  const use = endpoint.sourceUse;
  if (fact.ref.learner !== tx.learner || fact.ref.id !== use.id) return false;
  const steps = fact.ref.rev - use.rev;
  if (steps < 0 || BigInt(fact.accessEpoch) - BigInt(use.accessEpoch) !== BigInt(steps)) return false;
  return steps === 0 || (fact.type === assetType && endpoint.kind === 'question' &&
    await revisionsOnlyChangeGrants(tx, use.id, use.rev, fact.ref.rev));
}

// Only personal graph reads may follow question endpoints through grant-only revisions.
// Preserve the original edge for proof matching and never promote additional witnesses.
async function storageEndpoints(tx: ReadTransaction, ctx: AssetReadContext, edge: KnowledgeEdge) {
  const follow = async (endpoint: KnowledgeEndpoint) => {
    if (endpoint.kind !== 'question') return endpoint;
    const use = endpoint.sourceUse;
    const current = await ctx.read.fact(use.id, { mode: 'following' });
    if (!await currentEndpoint(tx, endpoint, current)) return;
    if (current.ref.rev === use.rev) return endpoint;
    await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev });
    return { ...endpoint, sourceUse: sourceUseOf(current) };
  };
  const from = await follow(edge.from);
  const to = await follow(edge.to);
  if (!from || !to) return;
  if (from === edge.from && to === edge.to) return edge;
  const replacements = new Map([
    [knowledgeUseKey(edge.from.sourceUse), from.sourceUse],
    [knowledgeUseKey(edge.to.sourceUse), to.sourceUse],
  ]);
  return { ...edge, from, to, sourceUses: edge.sourceUses.map(use => replacements.get(knowledgeUseKey(use)) ?? use) };
}

/** 只用于当前题目关联投影。旧边与核验证据仍保留原始见证。 */
export async function unavailableQuestionConceptEdges(
  tx: ReadTransaction, read: AssetReadContext['read'], snapshots: ReadonlyMap<string, FactSnapshot>,
  purpose: string, held: ReadonlySet<string>,
) {
  const ctx = { learner: tx.learner, read };
  const unavailable = new Set<string>();
  const endpoints = new Map<string, Promise<boolean>>();
  const valid = (endpoint: KnowledgeEndpoint) => {
    const use = endpoint.sourceUse;
    const key = `${endpoint.kind}:${knowledgeUseKey(use)}:${endpoint.blockId ?? ''}`;
    return getOrInit(endpoints, key, async () => {
      const fact = snapshots.get(use.id);
      if (!fact || held.has(use.id) || fact.ref.learner !== tx.learner || fact.ref.id !== use.id ||
          !hasPurpose(fact.purpose, purpose) || knowledgeEndpointKind(fact) !== endpoint.kind) return false;
      if (!await currentEndpoint(tx, endpoint, fact)) return false;
      if (fact.type === assetType) {
        let asset;
        try { asset = parseAsset(fact.value); } catch { return false; }
        if (asset.kind === 'concept' && asset.merged_into) return false;
        if (purpose === 'teaching') await checkQuestionTeachingSources(read, asset);
        else await checkSharedMaterialProvenance(read, asset.basis ?? []);
      } else {
        await checkSharedMaterialProvenance(read, [{ id: use.id, rev: use.rev, epoch: use.accessEpoch, type: fact.type }]);
      }
      if (endpoint.blockId !== undefined) {
        await openAssetReference(read, { fact: fact.ref, type: fact.type, anchor: { kind: 'block', blockId: endpoint.blockId } });
      }
      return true;
    });
  };
  for (const [id, fact] of snapshots) {
    if (fact.type !== knowledgeEdgeType || !isPlainObject(fact.value) || fact.value.kind !== 'targets_concept') continue;
    unavailable.add(id);
    if (held.has(id) || !hasPurpose(fact.purpose, purpose)) continue;
    let edge: KnowledgeEdge;
    try { edge = parseKnowledgeEdge(fact.value); } catch { continue; }
    try {
      if (!await valid(edge.from) || !await valid(edge.to)) continue;
      const ends = new Set([knowledgeUseKey(edge.from.sourceUse), knowledgeUseKey(edge.to.sourceUse)]);
      for (const use of edge.sourceUses) if (!ends.has(knowledgeUseKey(use))) await readKnowledgeUse(ctx, use);
      await readEdgeProof(ctx, edge);
      unavailable.delete(id);
    } catch (error) {
      if (!isFactUnavailable(error) && !(error instanceof AssetBasisError || error instanceof KnowledgeEdgeBasisError)) throw error;
    }
  }
  return unavailable;
}

async function projectKnowledgeEndpoint(ctx: AssetReadContext, endpoint: KnowledgeEndpoint, fact: FactSnapshot) {
  if (endpoint.kind === 'misconception') {
    let current: FactSnapshot;
    try { current = await ctx.read.fact(fact.ref.id, { mode: 'following' }); }
    catch { throw new KnowledgeEdgeBasisError('错因模式已失效或未授权。'); }
    let conceptId = misconceptionPatternShape(fact.value).conceptId;
    const seen = new Set<string>();
    for (let depth = 0; depth < 16; depth += 1) {
      if (seen.has(current.ref.id)) throw new KnowledgeEdgeBasisError('错因模式合并形成环路。');
      if (await patternFactHeld(ctx, current.ref.id)) throw new KnowledgeEdgeBasisError('错因模式端点已暂缓。');
      seen.add(current.ref.id);
      if (current.ref.learner !== ctx.learner || knowledgeEndpointKind(current) !== 'misconception') {
        throw new KnowledgeEdgeBasisError('错因模式重定向目标类型不符。');
      }
      const data = misconceptionPatternShape(current.value);
      if (data.withdrawn) throw new KnowledgeEdgeBasisError('错因模式已撤回。');
      if (data.conceptId !== conceptId) throw new KnowledgeEdgeBasisError('错因模式重定向不能跨概念。');
      if (data.mergedIntoId === null) return { ...endpoint, sourceUse: sourceUseOf(current) };
      try { current = await ctx.read.fact(data.mergedIntoId, { mode: 'following' }); }
      catch { throw new KnowledgeEdgeBasisError('错因模式重定向目标不可用。'); }
    }
    throw new KnowledgeEdgeBasisError('错因模式合并链过长。');
  }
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
  storageGraph?: ReadTransaction,
) {
  const fact = await ctx.read.fact(id, options);
  if (fact.type !== knowledgeEdgeType) throw new KnowledgeEdgeBasisError('图谱边类型不符。');
  let edge: KnowledgeEdge;
  try { edge = parseKnowledgeEdge(fact.value); } catch (error) {
    if (!input?.classifyMalformed) throw error;
    throw new KnowledgeEdgeBasisError('候选知识边不符合关系契约。', { cause: error });
  }
  if (input?.acceptEdge && !input.acceptEdge(edge)) return undefined;
  const current = storageGraph ? await storageEndpoints(storageGraph, ctx, edge) : edge;
  if (!current) return;
  const facts = await verifyKnowledgeEdge(ctx, current);
  const proof = await readEdgeProof(ctx, edge);
  const basis = proof ? [...facts, proof] : facts;
  return { fact, basis, original: edge, projected: project ? await projectKnowledgeEdge(ctx, current, basis) : current };
}

export const openOverviewEdge = (tx: ReadTransaction, ctx: AssetReadContext & { purpose: string }, id: FactId) =>
  readEdgeFact(ctx, id, { mode: 'following' }, true, { classifyMalformed: true }, ctx.purpose === 'storage' ? tx : undefined);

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
  const root = await openKnowledgeWalkRoot(ctx, input.root, input.mode);
  const nodeKey = ({ sourceUse: { id, rev }, blockId }: KnowledgeEndpoint) => JSON.stringify([id, rev, blockId ?? null]);
  const rows = [];
  const options = { mode: input.mode, classifyMalformed: Boolean(input.unavailable), ...compact({ acceptEdge: input.acceptEdge }) };
  for (const id of new Set(input.edgeIds)) {
    try {
      const opened = await openKnowledgeWalkEdge(ctx, id, options);
      if (!opened) continue;
      const { fact, projected: edge } = opened;
      if (input.direction !== 'inbound') rows.push({ fact, edge, start: nodeKey(edge.from), endpoint: edge.to });
      if (input.direction !== 'outbound') rows.push({ fact, edge, start: nodeKey(edge.to), endpoint: edge.from });
    } catch (error) { if (!input.unavailable?.(error)) throw error; }
  }
  type Step = { endpoint: KnowledgeEndpoint; hop: number; via: FactSnapshot['ref']; edge: KnowledgeEdge; trail: readonly { readonly edge: KnowledgeSourceUse; readonly endpoint: KnowledgeEndpoint }[] };
  const start = nodeKey(root);
  const visited = new Set([start]);
  const paths: Step[] = [];
  const frontier = new Map<string, Step['trail']>([[start, []]]);
  for (let hop = 1; hop <= input.hops && frontier.size; hop++) {
    const matches = new Map<string, Step | null>();
    for (const { fact, edge, start, endpoint } of rows) {
      const prior = frontier.get(start);
      const key = nodeKey(endpoint);
      if (!prior || visited.has(key)) continue;
      if (!matches.has(key)) {
        const trail = [...prior, { edge: sourceUseOf(fact), endpoint }];
        matches.set(key, { endpoint, hop, via: fact.ref, edge, trail });
      } else if (input.uniquePaths) matches.set(key, null);
    }
    frontier.clear();
    for (const [key, step] of matches) {
      visited.add(key);
      if (!step) continue;
      paths.push(step);
      frontier.set(key, step.trail);
    }
  }
  return { root, paths };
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
