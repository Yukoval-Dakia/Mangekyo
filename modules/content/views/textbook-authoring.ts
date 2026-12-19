import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '@mangekyo/presentation-runtime';
import type { FactId, JsonObject, LearnerId, Revision, Tick } from '@mangekyo/kernel';
import { applyTextbookEdit } from '../facts/textbook/revision.ts';
import { parseTextbookRevision, type previewTextbookRevision, type TextbookRevision } from './textbook-edits.ts';
import {
  endpointKindByAssetKind, endpointKindsByFactType, parseEdgeWrite, type KnowledgeEndpointKind, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { contentStableId } from './knowledge-entity.ts';
import { compact, dedupeBy, safeSlice, storable, ulidPattern } from './parse.ts';
import {
  parseTextbookBasis, parseTextbookBlockBody, parseTextbookPage,
  type TextbookBasis, type TextbookBlock, type TextbookBlockBody, type TextbookPage,
} from './textbook-page.ts';

export const textbookConceptLimit = 12;

export class TextbookAuthoringNotFoundError extends Error {
  readonly code = 'no_sufficient_basis' as const;
}
export class TextbookAuthoringValidationError extends Error {
  constructor(message: string, options?: ErrorOptions, readonly code: GrowthLimit | 'invalid_draft' = 'invalid_draft') {
    super(message, options);
  }
}

type GrowthLimit = 'textbook_block_limit' | 'textbook_size_limit' | 'textbook_revision_limit';

// Bound automatic growth, never the parser for historical pages, manual edits or undo.
export function textbookGrowthLimit(
  rev: number, blocks: readonly TextbookBlock[], additions: readonly TextbookBlockBody[],
): GrowthLimit | undefined {
  if (rev >= 20) return 'textbook_revision_limit';
  if (blocks.length + additions.length > 32) return 'textbook_block_limit';
  let remaining = 12_000;
  for (const body of [...blocks.map(b => b.body), ...additions]) {
    const content = body.kind === 'text' ? body.text : JSON.stringify(body);
    for (const _ of content) if (--remaining < 0) return 'textbook_size_limit';
  }
  return undefined;
}

function checkGrowth(rev: number, blocks: readonly TextbookBlock[], additions: readonly TextbookBlockBody[]) {
  const limit = textbookGrowthLimit(rev, blocks, additions);
  if (limit) throw new TextbookAuthoringValidationError('请先精简或拆分教材章节。', undefined, limit);
}

export function checkTextbookCreation(page: TextbookPage, mode: 'manual' | 'automatic') {
  const count = page.blocks.filter(b => b.body.kind !== 'list').length;
  if (!count) invalid('教材需要有效内容。');
  if (mode === 'manual') return;
  if (count < 2) invalid('教材需要至少两个有效内容块。');
  if (!page.basis?.length) throw new TextbookAuthoringNotFoundError('没有足够的已授权依据。');
  checkGrowth(0, [], page.blocks.map(b => b.body));
}

export function checkTextbookPatchGrowth(
  rev: number, blocks: readonly TextbookBlock[], items: Awaited<ReturnType<typeof previewTextbookRevision>>['items'],
) {
  const replaced = new Set<string>();
  const additions: TextbookBlockBody[] = [];
  for (const item of items) {
    if (item.state !== 'ready') continue;
    if (item.before) replaced.add(item.edit.blockId);
    if (item.after) additions.push(item.after.block.body);
  }
  checkGrowth(rev, blocks.filter(b => !replaced.has(b.id)), additions);
}

export function textbookSupplement(blocks: readonly TextbookBlock[], blockId: string, body: TextbookBlockBody) {
  const root = blocks.find(b => !b.parentId && b.id.startsWith('cls.')) ?? blocks.find(b => !b.parentId);
  const parentId = root?.id ?? null;
  const beforeId = blocks.find(b => b.parentId === parentId)?.id ?? null;
  return { kind: 'insert' as const, blockId, parentId, beforeId, body };
}

export type AuthoringWitnessInput = {
  readonly id: string; readonly rev?: number; readonly accessEpoch?: string; readonly epoch?: string;
  readonly type?: string; readonly kind?: string; readonly title?: string;
};
export type TextbookAuthoringContextInput = {
  readonly learner?: LearnerId;
  readonly hasSufficientBasis?: boolean; readonly hasBasis?: boolean; readonly emptyReason?: string; readonly topic?: string;
  readonly concept?: AuthoringWitnessInput & { readonly title: string; readonly summary?: string | null };
  readonly conceptId?: string; readonly conceptIds?: readonly string[]; readonly conceptTitle?: string;
  readonly candidateQuestions?: readonly { readonly questionId: string; readonly rev: number }[];
  readonly sourceSnippets?: readonly AuthoringWitnessInput[]; readonly snippets?: readonly AuthoringWitnessInput[];
  readonly witnesses?: readonly AuthoringWitnessInput[]; readonly witnessFactIds?: readonly string[];
};
export type AuthoredTextbookSection = {
  readonly mkx?: Omit<Extract<TextbookBlockBody, { kind: 'mkx' }>, 'kind'>;
  readonly questionId?: string;
  readonly heading: string;
  readonly latex?: string; readonly bullets?: readonly string[];
  readonly table?: readonly (readonly string[])[]; readonly steps?: readonly string[];
  readonly interaction?: Record<string, unknown>; readonly sourceIds?: readonly string[];
} & ({
  readonly kind: 'pitfall';
  readonly body?: string;
  readonly trigger?: string;
  readonly misconception?: string;
  readonly whyWrong?: string;
  readonly criterion?: string | readonly string[];
} | {
  readonly kind: 'overview' | 'intuition' | 'explanation' | 'formula' | 'interactive' | 'example' | 'check' | 'checklist' | 'summary';
  readonly body: string;
});
export type AuthoredTextbookDraftInput = {
  readonly mode: 'full' | 'cheatsheet'; readonly title: string; readonly summary?: string; readonly tags?: readonly string[];
  readonly sourceIds?: readonly string[]; readonly sections?: readonly AuthoredTextbookSection[];
  readonly blocks?: readonly TextbookBlock[];
};
export type CompanionTextbookRevisionInput = {
  readonly dedupKey?: string; readonly changeSummary?: string; readonly rationale: string; readonly suggestedAddition?: string;
  readonly proposedAddition?: string; readonly title?: string; readonly summary?: string;
  readonly basis?: readonly AuthoringWitnessInput[];
};
type NormalizedWitness = AuthoringWitnessInput & { readonly rev: number; readonly epoch: string; readonly type: string };
const WITNESS_TYPE_BY_KIND: Readonly<Record<string, string>> = {
  concept: 'content.asset:concept', question: 'content.asset:question', textbook: 'content.textbookPage',
  note: 'activity.organizerNote', external: 'capture.source', material: 'capture.source',
  paper: 'activity.workbookAttempt', attempt: 'activity.workbookAttempt', work: 'activity.workbookAttempt',
  misconception: 'companion.memoryAssertion', discussion: 'activity.studyTurn', claim: 'companion.claim',
};
const SECTION_KINDS = new Set([
  'overview', 'intuition', 'explanation', 'formula', 'interactive', 'pitfall', 'example', 'check', 'checklist', 'summary',
]);
const textBlock = (id: string, text: string): TextbookBlock => ({ id, parentId: null, body: { kind: 'text', text } });
const calloutBlock = (id: string, kind: string, heading: string, lines: readonly string[]): TextbookBlock =>
  textBlock(id, [`> [!${kind}] ${heading}`, ...lines.flatMap(l => l.split(/\r?\n/)).map(l => `> ${l}`)].join('\n'));

function invalid(message: string, cause?: unknown): never {
  throw new TextbookAuthoringValidationError(message, { cause });
}
function clean(value: unknown, field: string, limit = 8000): string {
  if (!storable(value)) invalid(`${field}无效。`);
  const result = value.trim();
  if (!result || result.length > limit) invalid(`${field}须为 1–${limit} 字。`);
  return result;
}
function cleanList(value: readonly string[] | undefined, field: string, limit: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) invalid(`${field}最多 ${limit} 项。`);
  return [...new Set(value.map(item => clean(item, field, 8000)))];
}
function labBody(section: AuthoredTextbookSection): TextbookBlockBody | undefined {
  if (section.mkx) {
    const { source, fallback, title } = section.mkx;
    try {
      return parseTextbookBlockBody({ kind: 'mkx', source, fallback, ...(title ? { title } : {}) });
    } catch {
      // Older drafts may carry both formats. Retain the verified V2 lab or prose.
    }
  }
  const raw = section.interaction;
  if (raw === undefined) return undefined;
  const norm = normalizeArtifact(raw);
  if (norm.ok && verifyArtifactSecurityAndBindings(norm.view).ok)
    return { kind: 'interaction', view: norm.view as unknown as JsonObject };
  return undefined;
}
export function normalizeAuthoringWitness(input: AuthoringWitnessInput): NormalizedWitness | undefined {
  const [epoch, rev] = [input.accessEpoch ?? input.epoch ?? '0', input.rev ?? 1];
  const validRev = typeof rev === 'number' && Number.isInteger(rev) && rev >= 1 && rev <= 2_147_483_647;
  const validEpoch = typeof epoch === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(epoch) && BigInt(epoch) <= 9223372036854775807n;
  const validType = typeof input.type === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(input.type);
  if (typeof input.id !== 'string' || !ulidPattern.test(input.id) || !validRev || !validEpoch || !validType) return undefined;
  return { ...input, rev, epoch, type: input.type };
}

export function authoringWitnessType(input: Pick<AuthoringWitnessInput, 'type' | 'kind'>): string | undefined {
  if (input.type) {
    return (input.type === 'content.asset' || input.type === 'activity.workspaceEntry') && input.kind
      ? `${input.type}:${input.kind}` : input.type;
  }
  return input.kind && Object.hasOwn(WITNESS_TYPE_BY_KIND, input.kind) ? WITNESS_TYPE_BY_KIND[input.kind] : undefined;
}

export const authoringWitness = (input: AuthoringWitnessInput): NormalizedWitness | undefined => {
  const type = authoringWitnessType(input);
  return type === undefined ? undefined : normalizeAuthoringWitness({ ...input, type });
};

export const authoringSourceUse = (witness: NormalizedWitness): KnowledgeSourceUse => ({
  id: witness.id as FactId, rev: witness.rev as Revision, accessEpoch: witness.epoch as Tick,
});

export function authoringEndpointKind(witness: NormalizedWitness): KnowledgeEndpointKind | undefined {
  if (witness.type === 'capture.source' && witness.kind === 'external') return 'note';
  const [type, assetKind] = witness.type.split(':');
  if (assetKind !== undefined) return Object.hasOwn(endpointKindByAssetKind, assetKind) ? endpointKindByAssetKind[assetKind] : undefined;
  return type === 'content.asset' ? 'question' : Object.hasOwn(endpointKindsByFactType, type!) ? endpointKindsByFactType[type!] : undefined;
}

function collectWitnesses(context: TextbookAuthoringContextInput) {
  if (context.hasSufficientBasis === false || context.hasBasis === false)
    throw new TextbookAuthoringNotFoundError('没有足够的已授权依据。');
  const [values, firstKeyById] = [new Map<string, NormalizedWitness>(), new Map<string, string>()];
  const upgrade = (key: string, type: string, kind: string | undefined) => {
    const existing = values.get(key);
    if (existing && type.includes(':') && !existing.type.includes(':')) values.set(key, { ...existing, type, ...compact({ kind }) });
  };
  const entries = [
    ...[...(context.witnesses ?? []), ...(context.sourceSnippets ?? []), ...(context.snippets ?? [])].map(
      item => [item, authoringWitnessType(item)] as const,
    ),
    ...(context.concept ? [[context.concept, authoringWitnessType(context.concept) ?? 'content.asset:concept'] as const] : []),
  ].sort((a, b) => Number(b[0].rev !== undefined) - Number(a[0].rev !== undefined));
  for (const [item, type] of entries) {
    if (type === undefined) continue;
    if (item.rev === undefined && firstKeyById.has(item.id)) {
      upgrade(firstKeyById.get(item.id)!, type, item.kind);
      continue;
    }
    const witness = normalizeAuthoringWitness({ ...item, type });
    if (!witness) continue;
    const key = `${witness.id}:${witness.rev}`;
    if (!values.has(key)) values.set(key, witness);
    else upgrade(key, witness.type, witness.kind);
    if (!firstKeyById.has(witness.id)) firstKeyById.set(witness.id, key);
  }
  if (!values.size) throw new TextbookAuthoringNotFoundError('没有可用的来源或概念见证。');
  return [...values.values()];
}

function tableRows(table: NonNullable<AuthoredTextbookSection['table']>) {
  if (!Array.isArray(table) || table.length > 64 || table.some(row => !Array.isArray(row) || row.length > 32))
    invalid('表格行列无效。');
  const width = Math.max(0, ...table.map(row => row.length));
  if (!width) invalid('表格至少需要一个单元格。');
  return table.map(row => [...row.map((c: string) => c.trim()), ...Array.from({ length: width - row.length }, () => '')]);
}

function pitfallLines(section: Extract<AuthoredTextbookSection, { kind: 'pitfall' }>, bullets: readonly string[]) {
  const lines: string[] = [];
  if (section.body !== undefined && (typeof section.body !== 'string' || section.body.trim())) {
    lines.push(clean(section.body, '章节正文'));
  }
  const add = (label: string, value?: string) => {
    if (value !== undefined) lines.push(`${label}：${clean(value, label).replace(/[\r\n]+/g, ' ')}`);
  };
  add('触发', section.trigger);
  add('误区', section.misconception);
  add('原因', section.whyWrong);
  if (typeof section.criterion === 'string') add('核对', section.criterion);
  else for (const rule of cleanList(section.criterion, '正确判据', 2)) add('核对', rule);
  if (!lines.length && !bullets.length) invalid('易错点缺少判断或对照行。');
  return [...new Set([...lines, ...bullets])];
}

function sectionBlocks(
  section: AuthoredTextbookSection, index: number, candidates: readonly NormalizedWitness[], learner?: LearnerId,
): TextbookBlock[] {
  const prefix = `section-${index + 1}`;
  if (!SECTION_KINDS.has(section.kind)) invalid(`第 ${index + 1} 节类型无效。`);
  const heading = clean(section.heading, '章节标题', 240);
  const bullets = cleanList(section.bullets, '列表项', 64);
  const steps = cleanList(section.steps, '例题步骤', 8);
  const lab = labBody(section);
  const blocks: TextbookBlock[] = [];
  if (section.kind === 'interactive' && lab) {
    const intro = typeof section.body === 'string' ? section.body.trim() : '';
    if (intro && intro !== heading) blocks.push(textBlock(`${prefix}-body`, clean(section.body, '章节正文')));
  } else if (section.kind === 'intuition') {
    blocks.push(calloutBlock(`${prefix}-callout`, 'intuition', heading, [clean(section.body, '章节正文')]));
  } else if (section.kind === 'pitfall') {
    blocks.push(calloutBlock(`${prefix}-callout`, 'pitfall', heading, pitfallLines(section, bullets)));
  } else if (section.kind === 'example' && steps.length) {
    const body = clean(section.body, '章节正文');
    blocks.push(calloutBlock(`${prefix}-callout`, 'example', heading, [body, ...steps.flatMap(s => ['---step---', s])]));
  } else if (section.kind === 'check') {
    const question = candidates.find(w => w.id === section.questionId);
    if (!learner || !question) return [];
    const fact = { learner, id: question.id as FactId, rev: question.rev as Revision };
    return [
      textBlock(prefix + '-heading', '## ' + heading),
      {
        id: prefix + '-question', parentId: null,
        body: {
          kind: 'reference', role: 'question', presentation: 'embed',
          target: { fact, type: 'content.asset', anchor: { kind: 'whole' } },
        },
      },
    ];
  } else {
    blocks.push(textBlock(`${prefix}-heading`, heading.startsWith('#') ? heading : `## ${heading}`), textBlock(`${prefix}-body`, clean(section.body, '章节正文')));
  }
  if (lab) blocks.push({ id: `${prefix}-lab`, parentId: null, body: lab });
  if (section.latex !== undefined)
    blocks.push({ id: `${prefix}-formula`, parentId: null, body: { kind: 'formula', latex: clean(section.latex, '公式', 4000) } });
  if (bullets.length && section.kind !== 'pitfall') {
    blocks.push(
      { id: `${prefix}-list`, parentId: null, body: { kind: 'list', order: 'bullet' } },
      ...bullets.map((text, n): TextbookBlock => ({
        id: `${prefix}-item-${n + 1}`, parentId: `${prefix}-list`, body: { kind: 'text', text },
      })),
    );
  }
  if (section.table !== undefined) {
    const rows = tableRows(section.table);
    blocks.push({ id: `${prefix}-table`, parentId: null, body: { kind: 'table', rows } });
  }
  return blocks;
}

function boundedBlocks(blocks: readonly TextbookBlock[]) {
  const [accepted, out, pending] = [new Set<string>(), [] as TextbookBlock[], new Set(blocks)];
  for (let grown = true; grown && out.length < 64; ) {
    grown = false;
    for (const block of pending) {
      if (out.length >= 64) break;
      if (block.parentId !== null && !accepted.has(block.parentId)) continue;
      accepted.add(block.id);
      out.push(block);
      pending.delete(block);
      grown = true;
    }
  }
  for (const block of pending) {
    if (block.body.kind === 'reference' && block.body.role === 'question' && block.body.presentation === 'embed')
      invalid('教材超过 64 块，无法完整保留微检验题目，请精简章节。');
  }
  if (pending.size) invalid('教材块超限或层级无效，请精简章节。');
  return out;
}

function textbookBlocks(
  draft: AuthoredTextbookDraftInput, purpose: 'storage' | 'teaching', candidates: readonly NormalizedWitness[], learner?: LearnerId,
): readonly TextbookBlock[] {
  if (!['full', 'cheatsheet'].includes(draft.mode) || !['storage', 'teaching'].includes(purpose))
    invalid('教材模式或用途无效。');
  const { sections, blocks, summary } = draft;
  if ((sections === undefined) === (blocks === undefined) && summary === undefined) invalid('请提供教材正文或结构块。');
  if (sections !== undefined && (!Array.isArray(sections) || !sections.length || sections.length > 64))
    invalid('教材章节须为 1–64 节。');
  if (blocks !== undefined) return Array.isArray(blocks) ? blocks : invalid('教材块须为列表。');
  const intro = summary?.trim() ? [textBlock('summary', clean(summary, '摘要'))] : [];
  return [...intro, ...(sections ?? []).flatMap((section, index) => sectionBlocks(section, index, candidates, learner))];
}

function chapterSources(draft: AuthoredTextbookDraftInput, witnesses: readonly NormalizedWitness[], explained: ReadonlySet<string>) {
  const selected = new Set([
    ...cleanList(draft.sourceIds, '来源引用', 128), ...(draft.sections ?? []).flatMap(s => cleanList(s.sourceIds, '章节来源引用', 128)),
  ]);
  const preferred: { witness: NormalizedWitness; kind: KnowledgeEndpointKind }[] = [];
  const fallback: typeof preferred = [];
  for (const witness of witnesses) {
    if (explained.has(witness.id)) continue;
    const kind = authoringEndpointKind(witness);
    const group = selected.has(witness.id) ? preferred : fallback;
    if (kind) group.push({ witness, kind });
  }
  return [...preferred, ...fallback].slice(0, 8);
}

export async function buildAuthoredTextbookDraft(input: {
  readonly requestId: string; readonly context: TextbookAuthoringContextInput;
  readonly draft: AuthoredTextbookDraftInput; readonly purpose?: 'storage' | 'teaching';
}) {
  const requestId = clean(input.requestId, 'requestId', 128);
  const { context, draft, purpose = 'teaching' } = input;
  const witnesses = collectWitnesses(context);
  const candidates = witnesses.filter(w => w.type === 'content.asset:question' &&
    context.candidateQuestions?.some(q => q.questionId === w.id && q.rev === w.rev));
  const rawBlocks = textbookBlocks(draft, purpose, candidates, context.learner);
  const targets = new Set(context.conceptIds);
  if (context.conceptId) targets.add(context.conceptId);
  if (context.concept) targets.add(context.concept.id);
  if (targets.size > textbookConceptLimit) invalid(`教材最多关联 ${textbookConceptLimit} 个知识点。`);
  const concept = witnesses.find(
    w => authoringEndpointKind(w) === 'concept' && (context.concept?.id === w.id || context.conceptId === w.id),
  );
  const topicKey = context.conceptId ?? context.concept?.id ?? context.topic ?? context.conceptTitle ?? witnesses[0]!.id;
  const pageId = await contentStableId('content.authoredTextbookPage', requestId, draft.mode, concept?.id ?? clean(topicKey, '主题', 240));
  const basis = parseTextbookBasis(witnesses.map(w => ({ id: w.id, rev: w.rev, epoch: w.epoch, type: w.type.split(':')[0]! })));
  const tags = [...new Set([
    draft.mode === 'cheatsheet' ? 'cheatsheet' : 'live-textbook',
    'ai-authored',
    ...cleanList(draft.tags, '标签', 24).map(t => safeSlice(t, 120)),
  ])].slice(0, 24);
  const title = clean(draft.title, '标题', 240);
  try {
    const page = parseTextbookPage({ title, blocks: boundedBlocks(rawBlocks), tags, basis });
    checkTextbookCreation(page, 'automatic');
    const edges: { key: string; value: JsonObject }[] = [];
    const pageUse = { id: pageId, rev: 1 as Revision, accessEpoch: '0' as Tick };
    const addEdge = async (key: string, kind: 'explains' | 'derived_from', witness: NormalizedWitness, toKind: KnowledgeEndpointKind) => {
      const id = await contentStableId(
        'content.authoredTextbookEdge', pageId, kind, witness.id, ...(kind === 'derived_from' ? [String(witness.rev)] : []),
      );
      try {
        const target = authoringSourceUse(witness);
        const edge = {
          kind, from: { kind: 'chapter', sourceUse: pageUse }, to: { kind: toKind, sourceUse: target },
          sourceUses: [pageUse, target], scope: title,
        };
        const payload = parseEdgeWrite({ id, purpose, edge }) as unknown as JsonObject;
        edges.push({ key, value: payload });
      } catch (error) { return invalid('知识边草稿无效。', error); }
    };
    const explained = new Set<string>();
    const addConcept = async (keyName: string, witness: NormalizedWitness) => {
      explained.add(witness.id);
      await addEdge(keyName, 'explains', witness, 'concept');
    };
    if (concept) await addConcept('concept', concept);
    for (const w of witnesses) {
      if (targets.has(w.id) && !explained.has(w.id) && authoringEndpointKind(w) === 'concept')
        await addConcept(`concept-${explained.size + 1}`, w);
    }
    if ([...targets].some(id => !explained.has(id))) invalid('教材知识点缺少有效见证。');
    for (const [idx, source] of chapterSources(draft, witnesses, explained).entries())
      await addEdge(`source-${idx + 1}`, 'derived_from', source.witness, source.kind);
    return {
      summary: { id: pageId, title: page.title, mode: draft.mode, blockCount: page.blocks.length, basisCount: basis.length },
      page: { id: pageId, clientEditSeq: 0, purpose: purpose === 'teaching' ? ['storage', 'teaching'] : ['storage'], page } satisfies JsonObject,
      edges,
    };
  } catch (error) {
    if (error instanceof TextbookAuthoringValidationError) throw error;
    return invalid('教材草稿不符合事实契约。', error);
  }
}

export async function buildCompanionTextbookRevisionDraft(
  page: {
    readonly id: FactId; readonly rev: Revision; readonly blocks: readonly TextbookBlock[]; readonly basis?: readonly TextbookBasis[];
    readonly retiredBlockIds?: readonly string[]; readonly movedBlocks?: readonly { readonly blockId: string }[]; readonly archived?: true;
  },
  update: CompanionTextbookRevisionInput,
) {
  const addition = clean(
    update.proposedAddition ?? update.suggestedAddition ?? [update.title, update.summary].filter(Boolean).join('\n\n'), '建议补充内容',
  );
  const changeSummary = clean(update.changeSummary ?? update.title ?? update.summary ?? update.rationale, '修订摘要', 1000);
  checkGrowth(page.rev, page.blocks, [{ kind: 'text', text: addition }]);
  if (page.blocks.some(b => b.body.kind === 'text' && b.body.text.trim() === addition)) invalid('教材已有这段内容。');
  const used = new Set([...page.blocks.map(b => b.id), ...(page.retiredBlockIds ?? []), ...(page.movedBlocks ?? []).map(m => m.blockId)]);
  let [nonce, blockId] = [0, ''];
  do {
    const raw = await contentStableId(
      'content.textbookProposalBlock', page.id, String(page.rev), update.dedupKey ?? changeSummary, addition, String(nonce++),
    );
    blockId = `companion-${raw.slice(-24).toLowerCase()}`;
  } while (used.has(blockId));
  const edit = textbookSupplement(page.blocks, blockId, { kind: 'text', text: addition });
  const addedBasis = dedupeBy(
    (update.basis ?? []).map(authoringWitness).filter((w): w is NormalizedWitness => w !== undefined)
      .map(w => ({ id: w.id as FactId, rev: w.rev as Revision, epoch: w.epoch, type: w.type.split(':')[0]! })),
    w => `${w.id}:${w.rev}`,
  );
  try {
    const revInput = parseTextbookRevision({
      id: page.id, expectedRev: page.rev, clientEditSeq: 0, edits: [edit],
      ...compact({ basis: addedBasis.length ? addedBasis : undefined }),
    });
    applyTextbookEdit(
      { title: '', blocks: page.blocks, ...compact({ basis: page.basis, archived: page.archived, retiredBlockIds: page.retiredBlockIds }) },
      revInput.edits[0]!,
    );
    return {
      key: update.dedupKey ?? `${page.id}:${page.rev}:${blockId}`,
      revision: revInput as TextbookRevision, blockId, changeSummary,
    };
  } catch (error) {
    return invalid('教材修订提议无效。', error);
  }
}
