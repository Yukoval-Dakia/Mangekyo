import {
  commandId, factId, isFactMemoryHeld, isJson, learnerId, parseFactRevisionBasis, verifyGrantOnlyRevisions, type CommandId,
  type Asset as KernelAsset, type FactId, type FactRef, type FactRevisionBasis,
  type FactSnapshot, type JsonObject, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import { parseMkxBlock } from './mkx-block.ts';
import { bindQuestionAssessment } from './assessment.ts';
import { parseKnowledgeEntity, type KnowledgeEntityKind } from './knowledge-entity.ts';
import {
  choice, compact, contentConflict, contentInvalid, dedupeBy, fields, hasPurpose, intInRange, jsonDeepEqual, key, list,
  opt, optionalKey, pageId, record, revision, text, tick, ulidPattern,
} from './parse.ts';
import { misconceptionSourceOrigins, parseMisconceptionTurnUses, resolveMisconceptionParent } from './misconception-source.ts';
import { publicQuestionBlocks } from './asset-display.ts';
import { intakeDiagramSourceType, intakeStructure } from './question-public-capture.ts';

export { jsonDeepEqual as sameJsonValue } from './parse.ts';
export * from './asset-display.ts';

export const textbookPageType = 'content.textbookPage';
export const assetType = 'content.asset';
export class AssetBasisError extends Error {
  readonly toolCode: 'invalid_args' | 'basis_stale';
  constructor(message = '', code: AssetBasisError['toolCode'] = 'invalid_args') {
    super(message);
    this.toolCode = code;
  }
}

type AssetReader = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };
export type AssetReadContext = { learner: FactRef['learner']; read: AssetReader };
export type TextbookReadContext = AssetReadContext;
export type AssetAnchor =
  | { readonly kind: 'whole' }
  | { readonly kind: 'block'; readonly blockId: string }
  | { readonly kind: 'path'; readonly path: readonly string[] };
export type AssetReference = { readonly fact: FactRef; readonly type: string; readonly anchor: AssetAnchor };
export type TextbookAnchor = AssetAnchor;
export type TextbookReference = AssetReference;
export type TextbookBlockBody =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'list'; readonly order: 'bullet' | 'number' }
  | { readonly kind: 'table'; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: 'formula'; readonly latex: string }
  | { readonly kind: 'image'; readonly source: TextbookReference; readonly alt: string }
  | {
      readonly kind: 'reference';
      readonly role: 'question' | 'work' | 'citation';
      readonly target: TextbookReference;
      readonly presentation?: 'embed';
    }
  | {
      readonly kind: 'related';
      readonly target: 'question' | 'work';
      readonly allOf: readonly { readonly field: 'knowledge' | 'method' | 'condition'; readonly id: string }[];
    }
  | { readonly kind: 'mkx'; readonly source: string; readonly fallback: string; readonly title?: string }
  | { readonly kind: 'interaction'; readonly view: JsonObject; readonly bridgeState?: JsonObject };
export type BlockBody = TextbookBlockBody | { readonly kind: 'sharedMaterial'; readonly source: AssetReference };
type TypedBody = { readonly kind: string };
export type Block<Body extends TypedBody = BlockBody> = { readonly id: string; readonly parentId: string | null; readonly body: Body };
export type TextbookBlock = Block<TextbookBlockBody>;
export type DisciplineContext = {
  readonly calculatorAllowed?: boolean;
  readonly learningScope: string;
  readonly mastery: string;
  readonly assessment: readonly string[];
  readonly boundaries: readonly string[];
};
function reflectionRange(input: unknown) {
  const range = record(input);
  fields(range, 'start', 'end');
  const start = intInRange(range.start, 0, 3999, '引文起点');
  const end = intInRange(range.end, start + 1, Math.min(4000, start + 1200), '引文终点');
  return { start, end };
}

export function parseReflectionDecision(input: unknown) {
  const value = record(input);
  fields(value, 'kind', 'blockId', 'sourceId', 'sourceRev', 'accessEpoch', 'conceptId', 'decision', 'quoteRange');
  if (value.kind !== 'learner_reflection_pin') throw contentInvalid('教材边注类型无效。');
  return {
    kind: value.kind, blockId: key(value.blockId), sourceId: pageId(value.sourceId),
    sourceRev: revision(value.sourceRev), accessEpoch: tick(value.accessEpoch), conceptId: pageId(value.conceptId),
    ...(value.quoteRange !== undefined && { quoteRange: reflectionRange(value.quoteRange) }),
    decision: choice(value.decision, ['accept', 'dismiss'] as const, '教材边注决定'),
  } as const;
}

export type ReflectionDecision = ReturnType<typeof parseReflectionDecision>;
export type TextbookPageState = {
  readonly reflectionDecisions?: readonly ReflectionDecision[];
  readonly parentPageId?: FactId;
  readonly archived?: true;
  readonly mergedInto?: FactId;
  readonly mergedFrom?: readonly FactId[];
  readonly retiredBlockIds?: readonly string[];
  readonly movedBlocks?: readonly { readonly blockId: string; readonly pageId: FactId; readonly targetBlockId?: string }[];
};

const assetKinds = ['capture', 'textbook', 'question', 'concept', 'method', 'archetype', 'discipline'] as const;
const textbookPageStateFields = [
  'parentPageId', 'archived', 'mergedInto', 'mergedFrom', 'retiredBlockIds', 'movedBlocks', 'reflectionDecisions',
] as const;
export type ContentUnit = { readonly title: string; readonly basis?: readonly AssetBasis[] } & (
  | {
      readonly kind: 'question';
      readonly promptBlockId: string;
      readonly intakeConfirmed?: true;
      readonly intakeStructure?: ReturnType<typeof intakeStructure>;
      readonly manualClarificationVerified?: true;
      readonly response_schema?: readonly JsonObject[];
      readonly assessment_contract?: readonly JsonObject[];
    }
  | { readonly kind: 'discipline'; readonly tags?: readonly string[]; readonly discipline_context?: DisciplineContext }
  | ({
      readonly kind: KnowledgeEntityKind;
      readonly tags?: readonly string[];
      readonly discipline?: string;
      readonly intakeConfirmationId?: CommandId;
    } & Omit<
      ReturnType<typeof parseKnowledgeEntity>,
      'kind' | 'canonicalName'
    >)
  | {
      readonly kind: Exclude<(typeof assetKinds)[number], 'question' | 'discipline' | KnowledgeEntityKind>;
      readonly tags?: readonly string[];
    }
);
export type Asset = KernelAsset<ContentUnit, Block>;
export type QuestionAsset = Extract<Asset, { kind: 'question' }>;
export type TextbookUpdateSource = 'goal' | 'mistakes' | 'material';
export type AssetBasis = { readonly id: FactRef['id']; readonly rev: FactRef['rev']; readonly epoch: string; readonly type: string };
export type TextbookBasis = AssetBasis;
export type TextbookPage = TextbookPageState & {
  readonly title: string;
  readonly blocks: readonly TextbookBlock[];
  readonly tags?: readonly string[];
  readonly basis?: readonly TextbookBasis[];
  readonly updatedAt?: string;
  readonly updateSource?: TextbookUpdateSource;
};

export const assetBasisLimit = 128;
const purposeWideningStepLimit = 16;

export const textbookUpdateSource = (value: unknown): TextbookUpdateSource =>
  choice(value, ['goal', 'mistakes', 'material'] as const, '教材更新来源');

export function parseDisciplineContext(input: unknown): DisciplineContext {
  const value = record(input);
  fields(value, 'learningScope', 'mastery', 'assessment', 'boundaries', 'calculatorAllowed');
  const { calculatorAllowed } = value;
  if (calculatorAllowed !== undefined && typeof calculatorAllowed !== 'boolean') throw contentInvalid('请说明是否允许使用计算器。');
  const assessment = list(value.assessment).map(rule => text(rule, '评估方式'));
  const boundaries = list(value.boundaries).map(rule => text(rule, '评估边界'));
  if (!assessment.length || !boundaries.length) throw contentInvalid('请说明学科评估方式与客观边界。');
  return {
    learningScope: text(value.learningScope, '学习范围'), mastery: text(value.mastery, '掌握标准'), assessment, boundaries,
    ...(calculatorAllowed === undefined ? {} : { calculatorAllowed }),
  };
}

function parseTextbookPageState(value: Record<string, unknown>, blocks: readonly { readonly id: string }[]): TextbookPageState {
  const retiredBlockIds = opt(value.retiredBlockIds, raw => list(raw).map(key)) ?? [];
  const movedBlocks =
    opt(value.movedBlocks, raw =>
      list(raw).map(item => {
        const move = record(item);
        fields(move, 'blockId', 'pageId', 'targetBlockId');
        return { blockId: key(move.blockId), pageId: pageId(move.pageId), ...compact({ targetBlockId: opt(move.targetBlockId, key) }) };
      }),
    ) ?? [];
  const ids = [...blocks.map(b => b.id), ...retiredBlockIds, ...movedBlocks.map(m => m.blockId)];
  if (new Set(ids).size !== ids.length) throw contentInvalid('教材块标识已经使用。');
  const { archived } = value;
  if (archived !== undefined && archived !== true) throw contentInvalid('教材归档状态无效。');
  if (value.mergedInto !== undefined && (!archived || blocks.length)) throw contentInvalid('合并页必须归档并移出所有块。');
  const mergedFrom = opt(value.mergedFrom, raw => list(raw).map(pageId)) ?? [];
  if (new Set(mergedFrom).size !== mergedFrom.length) throw contentInvalid('教材合并来源重复。');
  return compact({
    reflectionDecisions: opt(value.reflectionDecisions, raw => list(raw).map(parseReflectionDecision)),
    parentPageId: opt(value.parentPageId, pageId),
    archived: archived ? (true as const) : undefined,
    mergedInto: opt(value.mergedInto, pageId),
    mergedFrom: mergedFrom.length ? mergedFrom : undefined,
    retiredBlockIds: retiredBlockIds.length ? retiredBlockIds : undefined,
    movedBlocks: movedBlocks.length ? movedBlocks : undefined,
  });
}

export function parseTextbookBasis(input: unknown): readonly TextbookBasis[] {
  const basis = list(input).map(item => {
    const value = record(item);
    fields(value, 'id', 'rev', 'epoch', 'type');
    const epoch = text(value.epoch, '依据授权版本');
    if (!/^(0|[1-9][0-9]*)$/.test(epoch)) throw contentInvalid('依据授权版本无效。');
    return { id: pageId(value.id), rev: revision(value.rev), epoch, type: key(value.type) };
  });
  if (basis.length > assetBasisLimit || new Set(basis.map(item => `${item.id}:${item.rev}`)).size !== basis.length)
    throw new AssetBasisError('教材依据重复或超过上限。');
  return basis;
}

async function readBasisFact(read: AssetReader, { id, rev, type, epoch }: AssetBasis, current?: FactSnapshot) {
  const fact = await read.fact(id, { mode: 'pinned', rev });
  if (fact.type !== type || fact.accessEpoch !== epoch) {
    const head = current ?? await read.fact(fact.ref.id, { mode: 'following' });
    const widened = await verifyPurposeWidening(read, fact, epoch, head);
    if (!widened || widened.type !== type) throw new AssetBasisError('教材依据已变更。', 'basis_stale');
  }
  return fact;
}

export async function checkTextbookBasis(read: AssetReader, basis: readonly AssetBasis[]) {
  for (const source of basis) await readBasisFact(read, source);
}

export const strictlyWidens = (prev: readonly string[], next: readonly string[]): boolean =>
  prev.every(p => hasPurpose(next, p)) && next.some(p => !hasPurpose(prev, p));

/** Confirms every revision hop from a pinned witness is a monotone purpose widening with identical data. */
export async function isPurposeWidenedContinuation(
  read: AssetReader,
  pinned: FactSnapshot,
  expectedEpoch: string,
): Promise<FactSnapshot | undefined> {
  return verifyPurposeWidening(read, pinned, expectedEpoch, await read.fact(pinned.ref.id, { mode: 'following' }));
}

async function verifyPurposeWidening(read: AssetReader, pinned: FactSnapshot, expectedEpoch: string, current: FactSnapshot) {
  const steps = current.ref.rev - pinned.ref.rev;
  if (
    current.ref.learner !== pinned.ref.learner ||
    current.ref.id !== pinned.ref.id ||
    current.type !== pinned.type ||
    steps <= 0 ||
    steps > purposeWideningStepLimit ||
    BigInt(current.accessEpoch) - BigInt(expectedEpoch) !== BigInt(steps) ||
    !jsonDeepEqual(current.value, pinned.value)
  )
    return undefined;
  let previous = pinned;
  for (let hop = 0; hop < steps; hop++) {
    const next =
      hop === steps - 1 ? current : await read.fact(pinned.ref.id, { mode: 'pinned', rev: (pinned.ref.rev + hop + 1) as FactRef['rev'] });
    if (
      next.ref.rev !== pinned.ref.rev + hop + 1 ||
      !jsonDeepEqual(next.value, previous.value) ||
      !strictlyWidens(previous.purpose, next.purpose)
    )
      return undefined;
    previous = next;
  }
  return current;
}

export const mergeTextbookBasis = (previous: readonly TextbookBasis[] | undefined, added: readonly TextbookBasis[]) =>
  parseTextbookBasis(dedupeBy([...(previous ?? []), ...added], s => `${s.id}:${s.rev}`));

export function requireTextbookBodyBasis(body: BlockBody, basis: readonly AssetBasis[]) {
  const source = assetBodyReference(body);
  if (source && !basis.some(w => w.id === source.fact.id && w.rev === source.fact.rev && w.type === source.type))
    throw new AssetBasisError('请先打开教材块引用的来源版本。');
}

function withFields<T>(value: Record<string, unknown>, keys: readonly string[], build: () => T): T {
  fields(value, 'kind', ...keys);
  return build();
}

function parseAnchor(input: unknown): TextbookAnchor {
  const value = record(input);
  switch (value.kind) {
    case 'whole':
      return withFields(value, [], () => ({ kind: 'whole' }));
    case 'block':
      return withFields(value, ['blockId'], () => ({ kind: 'block', blockId: key(value.blockId) }));
    case 'path': {
      fields(value, 'kind', 'path');
      const path = list(value.path).map(part => text(part, '来源路径'));
      if (!path.length) throw contentInvalid('来源路径不能为空。');
      return { kind: 'path', path };
    }
    default:
      throw contentInvalid('引用锚点无效。');
  }
}

export function parseTextbookReference(input: unknown): TextbookReference {
  const value = record(input);
  fields(value, 'fact', 'type', 'anchor');
  const fact = record(value.fact);
  fields(fact, 'learner', 'id', 'rev');
  const type = key(value.type);
  const anchor = parseAnchor(value.anchor);
  if (anchor.kind === 'block' && type !== textbookPageType && type !== assetType && type !== 'capture.source') {
    throw contentInvalid('块锚点必须指向内容资产或教材页。');
  }
  return { fact: { learner: learnerId(text(fact.learner, '学习者标识')), id: pageId(fact.id), rev: revision(fact.rev) }, type, anchor };
}

function containsForbiddenKey(value: unknown, forbidden: string, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 24) return true;
  if (Array.isArray(value)) return value.some(entry => containsForbiddenKey(entry, forbidden, depth + 1));
  return Object.entries(value).some(([key, entry]) =>
    key === forbidden || key.toLowerCase().replace(/[_-]/g, '') === 'diagnosticrules' ||
    containsForbiddenKey(entry, forbidden, depth + 1));
}

function objectData(input: unknown): JsonObject {
  const value = record(input);
  if (!isJson(value) || JSON.stringify(value).length > 48_000) throw contentInvalid('块或评估声明载荷无效。');
  return value;
}

export function parseTextbookBlockBody(input: unknown): TextbookBlockBody {
  const value = record(input);
  switch (value.kind) {
    case 'text':
      return withFields(value, ['text'], () => ({ kind: 'text', text: text(value.text, '正文') }));
    case 'list':
      return withFields(value, ['order'], () => ({ kind: 'list', order: choice(value.order, ['bullet', 'number'] as const, '列表类型') }));
    case 'formula':
      return withFields(value, ['latex'], () => ({ kind: 'formula', latex: text(value.latex, '公式') }));
    case 'image':
      return withFields(value, ['source', 'alt'], () => ({
        kind: 'image',
        source: parseTextbookReference(value.source),
        alt: text(value.alt, '图片说明'),
      }));
    case 'table': {
      fields(value, 'kind', 'rows');
      const rows = list(value.rows).map(row => list(row).map(cell => text(cell, '表格单元格', true)));
      if (!rows[0]?.length || rows.some(row => row.length !== rows[0]!.length)) throw contentInvalid('表格必须有等宽的行。');
      return { kind: 'table', rows };
    }
    case 'reference':
      fields(value, 'kind', 'role', 'target', 'presentation');
      return {
        kind: 'reference',
        role: choice(value.role, ['question', 'work', 'citation'] as const, '引用关系'),
        target: parseTextbookReference(value.target),
        ...compact({ presentation: opt(value.presentation, p => choice(p, ['embed'] as const, '引用展示方式')) }),
      };
    case 'related': {
      fields(value, 'kind', 'target', 'allOf');
      const allOf = list(value.allOf).map(entry => {
        const c = record(entry);
        fields(c, 'field', 'id');
        return { field: choice(c.field, ['knowledge', 'method', 'condition'] as const, '关联条件字段'), id: key(c.id) };
      });
      if (!allOf.length) throw contentInvalid('关联视图必须有结构条件。');
      return { kind: 'related', target: choice(value.target, ['question', 'work'] as const, '关联视图目标'), allOf };
    }
    case 'mkx':
      return parseMkxBlock(value, 'presentation').body;
    case 'interaction': {
      fields(value, 'kind', 'view', 'bridgeState');
      const view = objectData(value.view);
      if (containsForbiddenKey(view, 'assessment_contract')) throw contentInvalid('交互块不得包含服务端评分契约。');
      const bridgeState = value.bridgeState !== undefined ? objectData(value.bridgeState) : undefined;
      if (bridgeState && containsForbiddenKey(bridgeState, 'assessment_contract')) {
        throw contentInvalid('交互状态不得包含服务端评分契约。');
      }
      return { kind: 'interaction', view, ...(bridgeState && Object.keys(bridgeState).length ? { bridgeState } : {}) };
    }
    default:
      throw contentInvalid('教材块类型无效。');
  }
}

export function checkTextbookTree(blocks: readonly Pick<Block, 'id' | 'parentId'>[]): void {
  const parents = new Map(blocks.map(block => [block.id, block.parentId]));
  if (parents.size !== blocks.length) throw contentInvalid('教材块标识重复。');
  const checked = new Set<string>();
  for (const block of blocks) {
    const path = new Set<string>();
    for (let id: string | null = block.id; id !== null && !checked.has(id); ) {
      if (path.has(id)) throw contentInvalid('教材块不能嵌套在自身或其后代中。');
      path.add(id);
      const parentId = parents.get(id);
      if (parentId === undefined) throw contentInvalid(`教材父块不存在：${id}`);
      id = parentId;
    }
    for (const visited of path) checked.add(visited);
  }
}

export function parseBlockBody(input: unknown): BlockBody {
  const value = record(input);
  if (value.kind !== 'sharedMaterial') return parseTextbookBlockBody(value);
  fields(value, 'kind', 'source');
  return { kind: 'sharedMaterial', source: parseTextbookReference(value.source) };
}

export function parseQuestionBlockBody(input: unknown): BlockBody {
  const value = record(input);
  return value.kind === 'mkx' ? parseMkxBlock(value, 'assessment').body : parseBlockBody(value);
}

export function parseAssetBlocks(input: unknown): readonly Block[];
export function parseAssetBlocks<Body extends TypedBody>(input: unknown, parseBody: (body: unknown) => Body): readonly Block<Body>[];
export function parseAssetBlocks(input: unknown, parseBody: (value: unknown) => TypedBody = parseBlockBody): readonly Block<TypedBody>[] {
  const blocks = list(input).map(entry => {
    const block = record(entry);
    fields(block, 'id', 'parentId', 'body');
    return { id: key(block.id), parentId: optionalKey(block.parentId), body: parseBody(block.body) };
  });
  checkTextbookTree(blocks);
  return blocks;
}

function parseUnit(value: Record<string, unknown>) {
  const title = text(value.title, '标题').trim();
  if (title.length > 240) throw contentInvalid('标题超过 240 字。');
  return { title, ...compact({ basis: opt(value.basis, parseTextbookBasis) }) };
}

function parseTags(value: Record<string, unknown>) {
  const tags = opt(value.tags, raw => list(raw).map(tag => text(tag, '标签').trim()));
  if (tags && (tags.length > 24 || tags.some(tag => tag.length > 120) || new Set(tags).size !== tags.length))
    throw contentInvalid('教材标签重复或超过上限。');
  return compact({ tags });
}

export function parseTextbookPage(input: unknown): TextbookPage {
  const value = record(input);
  fields(value, 'title', 'blocks', 'tags', 'basis', 'updatedAt', 'updateSource', ...textbookPageStateFields);
  const blocks = parseAssetBlocks(value.blocks, parseTextbookBlockBody);
  const { updatedAt } = value;
  if (updatedAt !== undefined && (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))))
    throw contentInvalid('教材更新时间无效。');
  return {
    ...parseUnit(value),
    blocks,
    ...parseTags(value),
    ...parseTextbookPageState(value, blocks),
    ...compact({ updatedAt: updatedAt || undefined, updateSource: opt(value.updateSource, textbookUpdateSource) }),
  };
}

export function parseAsset(input: unknown): Asset {
  const value = record(input);
  const kind = choice(value.kind, assetKinds, '内容资产类别');
  const common = ['kind', 'title', 'blocks', 'basis'];
  if (kind === 'question') {
    fields(value, ...common, 'promptBlockId', 'response_schema', 'assessment_contract',
      'intakeConfirmed', 'manualClarificationVerified', 'intakeStructure');
    if (value.intakeStructure !== undefined && !value.intakeConfirmed) throw contentInvalid('题卡未经确认。');
    if ((value.intakeConfirmed !== undefined && value.intakeConfirmed !== true) ||
        (value.manualClarificationVerified !== undefined &&
          (value.intakeConfirmed !== true || value.manualClarificationVerified !== true))) {
      throw contentInvalid('题卡核对记录无效。');
    }
    const blocks = parseAssetBlocks(value.blocks, parseQuestionBlockBody);
    const promptBlockId = key(value.promptBlockId);
    if (blocks.length > 128 || !blocks.some(b => b.id === promptBlockId && b.body.kind === 'text'))
      throw contentInvalid('题目需要一个固定题干块。');
    const contract = (raw: unknown) => {
      const rows = list(raw);
      if (!rows.length || rows.length > 32) throw contentInvalid('题目评估声明需要 1–32 项。');
      return rows.map(objectData);
    };
    const asset: QuestionAsset = {
      kind,
      ...parseUnit(value),
      blocks,
      promptBlockId,
      ...(value.intakeConfirmed ? { intakeConfirmed: true } : {}),
      ...compact({ intakeStructure: opt(value.intakeStructure, intakeStructure) }),
      ...(value.manualClarificationVerified ? { manualClarificationVerified: true } : {}),
      ...compact({ response_schema: opt(value.response_schema, contract), assessment_contract: opt(value.assessment_contract, contract) }),
    };
    if (blocks.some(block => block.body.kind === 'mkx')) publicQuestionBlocks(asset);
    return asset;
  }
  const base = () => ({ ...parseUnit(value), blocks: parseAssetBlocks(value.blocks), ...parseTags(value) });
  if (kind === 'discipline') {
    fields(value, ...common, 'tags', 'discipline_context');
    return { kind, ...base(), ...compact({ discipline_context: opt(value.discipline_context, parseDisciplineContext) }) };
  }
  if (kind === 'concept' || kind === 'method' || kind === 'archetype') {
    fields(value, ...common, 'tags', 'aliases', 'embedding', 'merged_into', 'mergedInto', 'kliProfile',
      'discipline', 'intakeConfirmationId');
    const unit = parseUnit(value);
    const { canonicalName: _, ...entity } = parseKnowledgeEntity({
      kind,
      canonicalName: unit.title,
      aliases: value.aliases ?? [],
      merged_into: value.merged_into,
      mergedInto: value.mergedInto,
      ...compact({ embedding: value.embedding, kliProfile: value.kliProfile }),
    });
    return {
      ...unit, ...entity, blocks: parseAssetBlocks(value.blocks), ...parseTags(value),
      ...compact({
        discipline: opt(value.discipline, raw => text(raw, '学科').trim()),
        intakeConfirmationId: opt(value.intakeConfirmationId, raw => commandId(text(raw, '拍卷确认命令'))),
      }),
    };
  }
  fields(value, ...common, 'tags');
  return { kind, ...base() };
}

export function textbookPageFrom(fact: FactSnapshot): TextbookPage {
  if (fact.type !== textbookPageType) throw contentConflict('目标事实不是教材页。', 'not_textbook_page');
  return parseTextbookPage(fact.value);
}

export function locateTextbookBlock<Body extends BlockBody>(blocks: readonly Block<Body>[], blockId: string) {
  const index = blocks.findIndex(block => block.id === blockId);
  const block = blocks[index];
  if (!block) return null;
  let siblingIndex = 0;
  for (let i = 0; i < index; i++) if (blocks[i]!.parentId === block.parentId) siblingIndex++;
  return { block, siblingIndex };
}

function blockAt(fact: FactSnapshot, blockId: string, page = textbookPageFrom(fact)) {
  const position = locateTextbookBlock(page.blocks, blockId);
  if (!position) throw contentInvalid(`教材块不存在：${blockId}`);
  return { ...position, ref: fact.ref, accessEpoch: fact.accessEpoch };
}

async function pinnedFact(read: AssetReader, ref: FactRef): Promise<FactSnapshot> {
  const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
  if (fact.ref.learner !== ref.learner || fact.ref.id !== ref.id || fact.ref.rev !== ref.rev)
    throw contentInvalid('引用与打开的事实版本不一致。');
  return fact;
}

export async function openTextbookBlock(read: AssetReader, ref: FactRef, blockId: string, mode: 'pinned' | 'following' = 'pinned') {
  const original = blockAt(await pinnedFact(read, ref), blockId);
  if (mode === 'pinned') return original;
  const seen = new Set<string>();
  let id = ref.id;
  while (!seen.has(`${id}:${blockId}`)) {
    seen.add(`${id}:${blockId}`);
    const current = await read.fact(id, { mode: 'following' });
    const page = textbookPageFrom(current);
    const move = page.movedBlocks?.find(item => item.blockId === blockId);
    if (!move) return blockAt(current, blockId, page);
    id = move.pageId;
    blockId = move.targetBlockId ?? blockId;
  }
  throw contentInvalid('教材块移动记录成环。');
}

export async function openAssetReference(read: AssetReader, reference: AssetReference) {
  const { anchor } = reference;
  const fact = await pinnedFact(read, reference.fact);
  if (fact.type !== reference.type) throw contentInvalid('引用的事实类型不符。');
  if (anchor.kind === 'block') {
    const blocks =
      fact.type === 'capture.source'
        ? list(record(record(fact.value).unit).blocks).map(record)
        : fact.type === assetType
          ? parseAsset(fact.value).blocks
          : textbookPageFrom(fact).blocks;
    if (!blocks.some(block => block.id === anchor.blockId)) throw new AssetBasisError(`内容块不存在：${anchor.blockId}`);
  }
  if (anchor.kind === 'path') {
    let fragment: unknown = fact.value;
    for (const part of anchor.path) {
      if (
        typeof fragment !== 'object' ||
        fragment === null ||
        (Array.isArray(fragment) && !/^(0|[1-9][0-9]*)$/.test(part)) ||
        !Object.hasOwn(fragment, part)
      ) {
        throw contentInvalid('引用的事实片段不存在。');
      }
      fragment = Reflect.get(fragment, part);
    }
  }
  return { ref: fact.ref, type: fact.type, anchor, accessEpoch: fact.accessEpoch };
}

export const assetBodyReference = (body: BlockBody) =>
  body.kind === 'image' || body.kind === 'sharedMaterial' ? body.source : body.kind === 'reference' ? body.target : null;

export async function verifyAssetBlockReference(ctx: AssetReadContext, body: BlockBody) {
  const reference = assetBodyReference(body);
  if (reference === null) return null;
  if (reference.fact.learner !== ctx.learner) throw contentInvalid('教材引用必须属于当前学习者。');
  return openAssetReference(ctx.read, reference);
}

export function questionAsset(value: unknown): QuestionAsset {
  const asset = parseAsset(value);
  if (asset.kind !== 'question') throw contentInvalid('目标资产不是题目。');
  return asset;
}

export const freezeQuestionAssessment = (asset: QuestionAsset, { id, rev }: Pick<FactRef, 'id' | 'rev'>) => {
  const ref = { id, rev };
  return {
    releaseRef: ref,
    items: [{ itemId: 'question', promptRef: ref, ...bindQuestionAssessment(asset.response_schema, asset.assessment_contract, ref) }],
  };
};

export const interactiveQuestionSlots = (asset: QuestionAsset, ref: Pick<FactRef, 'id' | 'rev'>) =>
  asset.response_schema && asset.assessment_contract && asset.blocks.some(({ body }) => body.kind === 'interaction' || body.kind === 'mkx')
    ? freezeQuestionAssessment(asset, ref).items[0]?.slots : undefined;

type QuestionSource = ({ readonly mode: 'pinned' } & AssetBasis) | ({ readonly mode: 'following' } & FactRevisionBasis);

/** Frozen bank items expose their licensed question and source versions as Asset witnesses. */
export function frozenBankQuestionBasis(input: unknown) {
  const { sourceQuestionRef, sourceAccessEpoch, sourceBasis } = record(input);
  const { id, rev } = record(sourceQuestionRef);
  const [question] = parseTextbookBasis([{ id, rev, epoch: sourceAccessEpoch, type: assetType }]);
  return [question!, ...parseTextbookBasis(sourceBasis)] as const;
}

function frozenWorkbookBasis(value: unknown): AssetBasis[] {
  const { materialId, questions } = record(value);
  if (materialId != null) throw new AssetBasisError('来源卷缺少材料的固定授权见证。');
  return list(questions).flatMap(input => {
    const item = record(input);
    if (item.kind === 'bank') return frozenBankQuestionBasis(item);
    if (item.sourceQuestionRef != null) throw new AssetBasisError('来源卷缺少题目的固定授权见证。');
    return [];
  });
}

const pinnedSources = (basis: readonly AssetBasis[] = []): QuestionSource[] =>
  basis.map(source => ({ mode: 'pinned', ...source }));

type MisconceptionSourceRef = {
  readonly id: FactId; readonly rev: Revision; readonly accessEpoch: string;
  readonly origin: string; readonly itemId: string; readonly turnUses?: readonly string[];
};
type MisconceptionPatternValue = {
  readonly conceptId: FactId;
  readonly sourceRefs: readonly MisconceptionSourceRef[];
  readonly mergedIntoId: FactId | null;
  readonly withdrawn: boolean;
};

function parseMisconceptionPatternValue(value: unknown): MisconceptionPatternValue {
  const data = record(value);
  const conceptId = text(data.conceptId, '错因模式概念');
  if (!ulidPattern.test(conceptId)) throw new Error('错因模式概念无效。');
  const patternKey = text(data.patternKey, '错因模式标识');
  if (patternKey.length > 120) throw new Error('错因模式标识无效。');
  if (typeof data.withdrawn !== 'boolean') throw new Error('错因模式撤回状态无效。');
  const mergedIntoId = data.mergedIntoId == null
    ? null : pageId(data.mergedIntoId);
  if (mergedIntoId !== null && !ulidPattern.test(mergedIntoId)) throw new Error('错因模式重定向无效。');
  const sourceRefs = list(data.sourceRefs).map(raw => {
    const entry = record(raw);
    const id = text(entry.id, '错因模式来源');
    if (!ulidPattern.test(id)) throw new Error('错因模式来源无效。');
    const accessEpoch = text(entry.accessEpoch, '错因模式来源访问代次');
    if (!/^(0|[1-9][0-9]*)$/.test(accessEpoch)) throw new Error('错因模式来源访问代次无效。');
    const origin = text(entry.origin, '错因模式来源类型');
    if (!misconceptionSourceOrigins.has(origin)) throw new Error('错因模式来源类型无效。');
    const itemId = text(entry.itemId, '错因模式来源题位');
    if (itemId.length > 256) throw new Error('错因模式来源题位无效。');
    const turnUses = parseMisconceptionTurnUses(origin, entry.turnUses);
    if (origin === 'activity.studyTurn' && !turnUses?.length) throw new Error('错因模式对话来源用途无效。');
    return {
      id: factId(id), rev: revision(entry.rev), accessEpoch, origin, itemId,
      ...(turnUses ? { turnUses } : {}),
    };
  });
  if (!sourceRefs.length || sourceRefs.length > 128) throw new Error('错因模式需要来源见证。');
  return { conceptId: factId(conceptId), sourceRefs, mergedIntoId, withdrawn: data.withdrawn };
}

const pinnedSourceOf = (snapshot: FactSnapshot): QuestionSource => ({
  mode: 'pinned', id: snapshot.ref.id, rev: snapshot.ref.rev, epoch: snapshot.accessEpoch, type: snapshot.type,
});

async function grantContinuation(read: AssetReader, entry: MisconceptionSourceRef, current: FactSnapshot) {
  if (current.ref.rev === entry.rev) return current.accessEpoch === entry.accessEpoch;
  if (entry.origin !== 'activity.workbookAttempt' || current.ref.rev < entry.rev ||
      BigInt(current.accessEpoch) - BigInt(entry.accessEpoch) !== BigInt(current.ref.rev - entry.rev) ||
      current.ref.rev - entry.rev > 16) return false;
  if (await verifyGrantOnlyRevisions(read, entry.id, entry.rev, current.ref.rev)) return true;
  try {
    let previous = await read.fact(entry.id, { mode: 'pinned', rev: entry.rev });
    for (let rev = entry.rev + 1; rev <= current.ref.rev; rev += 1) {
      const next = rev === current.ref.rev ? current
        : await read.fact(entry.id, { mode: 'pinned', rev: rev as Revision });
      if (next.type !== previous.type || !jsonDeepEqual(next.value, previous.value) ||
          jsonDeepEqual(next.purpose, previous.purpose)) return false;
      previous = next;
    }
    return true;
  } catch {
    return false;
  }
}

async function misconceptionSources(read: AssetReader, fact: FactSnapshot): Promise<QuestionSource[]> {
  const initial = parseMisconceptionPatternValue(fact.value);
  if (initial.withdrawn || await isFactMemoryHeld(read, fact.ref.id)) throw new Error('错因模式已撤回或暂缓。');
  const sources: QuestionSource[] = [];
  const seen = new Set<FactId>();
  let current = await read.fact(fact.ref.id, { mode: 'following' });
  let conceptId: FactId | undefined;
  for (let depth = 0; depth < 16; depth += 1) {
    if (seen.has(current.ref.id) || await isFactMemoryHeld(read, current.ref.id)) throw new Error('错因模式已失效。');
    seen.add(current.ref.id);
    if (current.type !== 'learner.misconceptionPattern') throw new Error('错因模式类型不符。');
    const pattern = parseMisconceptionPatternValue(current.value);
    if (pattern.withdrawn) throw new Error('错因模式已撤回。');
    if (conceptId === undefined) {
      conceptId = pattern.conceptId;
      if (await isFactMemoryHeld(read, conceptId)) throw new Error('错因模式概念已暂缓。');
      const concept = await read.fact(conceptId, { mode: 'following' });
      if (concept.type !== assetType) throw new Error('错因模式概念类型不符。');
      const asset = parseAsset(concept.value);
      if (asset.kind !== 'concept' || asset.merged_into) throw new Error('错因模式概念已失效。');
      sources.push(pinnedSourceOf(concept));
    } else if (pattern.conceptId !== conceptId) {
      throw new Error('错因模式重定向不能跨概念。');
    }
    for (const entry of pattern.sourceRefs) {
      if (await isFactMemoryHeld(read, entry.id)) throw new Error('错因模式来源已暂缓。');
      const source = await read.fact(entry.id, { mode: 'following' });
      if (source.type !== entry.origin || !await grantContinuation(read, entry, source)) {
        throw new Error('错因模式来源已失效。');
      }
      const turnOnly = record(source.value).turnOnly === true ||
        source.purpose.some(use => use === 'turn-only' || use.startsWith('turn-only:'));
      if (turnOnly) throw new Error('错因模式来源不能是仅本轮内容。');
      const parent = await resolveMisconceptionParent(read, entry.origin, source, {
        ...(entry.origin === 'activity.workbookCorrection' || entry.origin === 'activity.studyTurn'
          ? { item: { conceptId: pattern.conceptId, itemId: entry.itemId } } : {}),
      });
      if (!parent.ok) throw new Error('错因模式父记录已失效。');
      if (parent.parent) sources.push(pinnedSourceOf(parent.parent));
      sources.push(pinnedSourceOf(source));
    }
    if (pattern.mergedIntoId === null) return sources;
    if (seen.has(pattern.mergedIntoId) || await isFactMemoryHeld(read, pattern.mergedIntoId)) {
      throw new Error('错因模式重定向已失效。');
    }
    const next = await read.fact(pattern.mergedIntoId, { mode: 'following' });
    if (next.type !== 'learner.misconceptionPattern') throw new Error('错因模式重定向类型不符。');
    current = next;
  }
  throw new Error('错因模式合并链过长。');
}

async function questionSources(
  read: AssetReader, fact: FactSnapshot, invalid: () => AssetBasisError,
): Promise<QuestionSource[]> {
  try {
    if (fact.type === 'activity.workspaceEntry') {
      return list(record(fact.value).basis).map(input => ({ mode: 'following', ...parseFactRevisionBasis(input) }));
    }
    if (fact.type === assetType) return pinnedSources(parseAsset(fact.value).basis);
    if (fact.type === textbookPageType) return pinnedSources(textbookPageFrom(fact).basis);
    if (fact.type === 'activity.workbookPaper') return pinnedSources(frozenWorkbookBasis(fact.value));
    if (fact.type === 'activity.workbookAttempt') return pinnedSources(frozenWorkbookBasis(record(fact.value).paper));
    if (fact.type === 'activity.passageAnnotation') {
      if (await isFactMemoryHeld(read, fact.ref.id)) throw new Error('批注已暂缓。');
      const annotation = record(fact.value);
      if (annotation.deleted === true) throw new Error('批注已删除。');
      const basis = list(annotation.basis);
      if (!basis.length || basis.length > 2) throw new Error('批注依据无效。');
      const sources = basis.map(input => ({ mode: 'following' as const, ...parseFactRevisionBasis(input) }));
      for (const source of sources) {
        if (await isFactMemoryHeld(read, source.id)) throw new Error('批注依据已暂缓。');
      }
      return sources;
    }
    if (fact.type === 'learner.misconceptionPattern') return await misconceptionSources(read, fact);
    return [];
  } catch {
    throw invalid();
  }
}

export async function checkSharedMaterialProvenance(
  read: AssetReader, witnesses: readonly AssetBasis[],
  grantHistory?: (current: FactSnapshot, rev: Revision, epoch: string) => Promise<boolean>,
) {
  const pending = pinnedSources(witnesses);
  const checked = new Set<string>();
  const revisions = new Set<string>();
  while (pending.length) {
    const witness = pending.pop()!;
    const revision = `${witness.id}:${witness.rev}`;
    const key = `${revision}:${witness.epoch}:${witness.mode === 'pinned' ? witness.type : ''}`;
    if (checked.has(key)) continue;
    checked.add(key);
    if (!revisions.has(revision) && revisions.size >= assetBasisLimit) throw new AssetBasisError('共享材料来源层级超过上限。');
    const current = await read.fact(witness.id, { mode: 'following' });
    if (witness.mode === 'pinned' && current.type !== witness.type) throw new AssetBasisError('共享材料来源已变更。');
    let source = current;
    if (grantHistory) {
      // 本人回看逐跳确认只有授权发生变化，核验通过后才可沿当前内容继续查找上游。
      if (!await grantHistory(current, witness.rev, witness.epoch)) throw new AssetBasisError('共享材料来源已变更。');
    } else if (witness.mode === 'pinned') {
      source = await readBasisFact(read, witness, current);
    } else if (current.ref.rev !== witness.rev || current.accessEpoch !== witness.epoch) {
      throw new AssetBasisError('共享材料上游依据已变更。');
    }
    if (revisions.has(revision)) continue;
    revisions.add(revision);
    pending.push(...await questionSources(read, source, () => new AssetBasisError('共享材料上游依据无效。')));
  }
}

export async function checkQuestionTeachingSources(
  read: AssetReader,
  asset: Pick<QuestionAsset, 'basis'>,
  grantOnly?: (id: FactId, before: Revision, after: Revision, epoch: string) => Promise<boolean>,
) {
  const pending = pinnedSources(asset.basis);
  const checked = new Map<string, FactSnapshot>();
  const unavailable = () => new AssetBasisError('题目来源未授权教学用途或依据已变化。', 'basis_stale');
  while (pending.length) {
    let source = pending.pop()!;
    const k = `${source.mode}:${source.id}:${source.rev}`;
    const previous = checked.get(k);
    if (!previous && checked.size >= assetBasisLimit) throw unavailable();
    let fact =
      previous ??
      (await read.fact(
        source.id,
        source.mode === 'pinned' ? { mode: 'pinned', rev: source.rev, requirePurpose: 'teaching' } : { mode: 'following' },
      ));
    if (grantOnly && (fact.ref.rev !== source.rev || fact.accessEpoch !== source.epoch)) {
      const current = source.mode === 'following' ? fact : await read.fact(source.id, { mode: 'following' });
      await read.fact(source.id, { mode: 'pinned', rev: source.rev, requirePurpose: 'teaching' });
      if (
        current.ref.rev <= source.rev ||
        BigInt(current.accessEpoch) <= BigInt(source.epoch) ||
        !(await grantOnly(source.id, source.rev, current.ref.rev, source.epoch))
      )
        throw unavailable();
      source = { ...source, rev: current.ref.rev, epoch: current.accessEpoch };
      fact = current;
    }
    if (
      fact.ref.id !== source.id ||
      fact.ref.rev !== source.rev ||
      fact.accessEpoch !== source.epoch ||
      (source.mode === 'pinned' && fact.type !== source.type) ||
      !hasPurpose(fact.purpose, 'teaching')
    )
      throw unavailable();
    if (previous) continue;
    // 原件内容更正只推进修订号，固定旧版的权限仍有效，须另核对当前题卡版本。
    if (fact.type === intakeDiagramSourceType && source.mode === 'pinned') {
      const current = await read.fact(source.id, { mode: 'following', requirePurpose: 'teaching' });
      if (current.ref.rev !== source.rev) throw unavailable();
    }
    checked.set(k, fact);
    pending.push(...await questionSources(read, fact, unavailable));
  }
}

export const refreshPurposeOnlyTeachingSources = (
  read: AssetReader,
  sources: NonNullable<QuestionAsset['basis']>,
): Promise<NonNullable<QuestionAsset['basis']>> =>
  Promise.all(
    sources.map(async source => {
      const current = await read.fact(source.id, { mode: 'following' });
      if (current.ref.rev === source.rev && current.accessEpoch === source.epoch) return source;
      const prior = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
      if (
        current.type !== source.type ||
        (source.type === intakeDiagramSourceType && !await verifyPurposeWidening(read, prior, source.epoch, current)) ||
        current.ref.rev <= source.rev ||
        BigInt(current.accessEpoch) <= BigInt(source.epoch) ||
        !jsonDeepEqual(current.value, prior.value) ||
        !hasPurpose(current.purpose, 'teaching')
      ) {
        throw new AssetBasisError('题目来源未授权教学用途或依据已变化。', 'basis_stale');
      }
      return { ...source, rev: current.ref.rev, epoch: current.accessEpoch };
    }),
  );

export function questionPrompt(asset: QuestionAsset) {
  const body = asset.blocks.find(block => block.id === asset.promptBlockId)?.body;
  if (body?.kind !== 'text') throw new Error('题目缺少题干。');
  return body.text;
}

export function questionTextBlocks(prompt: string, answer?: string, rubric?: string): readonly Block[] {
  const textBlock = (id: string, text: string): Block => ({ id, parentId: null, body: { kind: 'text', text } });
  const solution = [answer && `参考答案：${answer}`, rubric && `评分要点：${rubric}`].filter(Boolean).join('\n');
  const blocks = [textBlock('prompt', prompt)];
  if (solution) blocks.push(textBlock('answer', solution));
  return blocks;
}

export function buildSubQuestionAsset(input: {
  readonly learner: FactRef['learner'];
  readonly parent: { readonly id: FactRef['id']; readonly rev: FactRef['rev']; readonly accessEpoch: string };
  readonly title: string;
  readonly prompt: string;
  readonly answer?: string;
  readonly rubric?: string;
}): QuestionAsset {
  const { id, rev, accessEpoch: epoch } = input.parent;
  const source: AssetReference = {
    fact: { learner: input.learner, id, rev }, type: assetType, anchor: { kind: 'block', blockId: 'prompt' },
  };
  return {
    kind: 'question', title: input.title, promptBlockId: 'prompt',
    basis: [{ id, rev, epoch, type: assetType }],
    blocks: [
      { id: 'shared-stem', parentId: null, body: { kind: 'sharedMaterial', source } },
      ...questionTextBlocks(input.prompt, input.answer?.trim(), input.rubric?.trim()),
    ],
  };
}

export async function resolveQuestionSharedMaterials(read: AssetReader, asset: QuestionAsset): Promise<readonly JsonObject[]> {
  const out: JsonObject[] = [];
  for (const block of publicQuestionBlocks(asset)) {
    if (block.body.kind !== 'sharedMaterial') continue;
    const { fact: ref, type, anchor } = block.body.source;
    const basis = asset.basis?.find(entry => entry.id === ref.id && entry.rev === ref.rev && entry.type === type);
    if (!basis || type !== assetType) continue;
    try {
      const material = parseAsset((await readBasisFact(read, basis)).value);
      if (material.kind !== 'question' || anchor.kind === 'path' || (anchor.kind === 'block' && anchor.blockId !== material.promptBlockId))
        continue;
      const textValue = questionPrompt(material).trim();
      if (textValue)
        out.push({
          blockId: block.id,
          title: material.title,
          source: { id: ref.id, rev: ref.rev, type, epoch: basis.epoch },
          pieces: [{ blockId: anchor.kind === 'block' ? anchor.blockId : material.promptBlockId, text: textValue }],
        });
    } catch {
      /* unreadable shared material skipped */
    }
  }
  return out;
}
