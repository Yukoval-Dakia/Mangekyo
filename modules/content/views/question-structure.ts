import type { JsonObject, Revision } from '@mangekyo/kernel';
import { publicQuestionBlocks, type Block, type QuestionAsset } from './asset-contract.ts';
import { pushMapValue } from './content-guard.ts';
import { compact } from './parse.ts';

export const questionStructureVersion = 'question-structure@1' as const;
const maxParts = 32;
const sentenceDelimiter = /(?<=[。！？；!?;])\s*/u;
const partNumber = /^\s*[（(](\d{1,2})[)）]/;
const texTail = new RegExp('\\\\\\\\(?=[A-Za-z()\\[\\]])', 'g');

export type StructuredTextBlock = { readonly kind: 'text'; readonly text: string; readonly id: string };
export type StructuredFormulaBlock = { readonly kind: 'formula'; readonly latex: string; readonly id: string };
export type StructuredTableBlock = { readonly kind: 'table'; readonly rows: readonly (readonly string[])[]; readonly id: string };
export type StructuredImageBlock = {
  readonly kind: 'image';
  readonly alt: string;
  readonly id: string;
  readonly question?: { readonly id: string; readonly rev: number };
};
export type StructuredMkxBlock = Extract<Block['body'], { kind: 'mkx' }> & { readonly id: string };
export type StructuredInteractionBlock = { readonly kind: 'interaction'; readonly view: JsonObject; readonly id: string };
export type StructuredListBlock = {
  readonly kind: 'list';
  readonly order: 'bullet' | 'number';
  readonly items: readonly StructuredBlock[];
  readonly id: string;
};
export type StructuredReferenceBlock = { readonly kind: 'reference'; readonly role: 'question' | 'work' | 'citation'; readonly id: string };
export type StructuredParagraph = {
  readonly number: number;
  readonly text: string;
  readonly anchor: string;
  readonly sentences: readonly { readonly anchor: string; readonly text: string }[];
};
export type StructuredMaterialSource = { readonly id: string; readonly rev: number; readonly type: string };
export type StructuredSharedMaterialBlock = {
  readonly kind: 'sharedMaterial';
  readonly id: string;
  readonly title: string | null;
  readonly paragraphs: readonly StructuredParagraph[];
  readonly source: StructuredMaterialSource | null;
};
export type StructuredBlock =
  | StructuredTextBlock | StructuredFormulaBlock | StructuredTableBlock | StructuredImageBlock
  | StructuredMkxBlock | StructuredInteractionBlock | StructuredListBlock | StructuredReferenceBlock;
export type StructuredPart = {
  readonly id: string;
  readonly rev: number;
  readonly label: string;
  readonly order: number;
  readonly title: string;
  readonly prompt: string;
  readonly blocks: readonly StructuredBlock[];
  readonly status?: string;
};
export type QuestionStructure = {
  readonly version: typeof questionStructureVersion;
  readonly title: string;
  readonly prompt: string;
  readonly blocks: readonly StructuredBlock[];
  readonly sharedMaterial: StructuredSharedMaterialBlock | null;
  readonly parts: readonly StructuredPart[];
};
export type SharedMaterialPiece = {
  readonly blockId: string;
  readonly text: string;
  readonly title?: string | undefined;
  readonly source?: StructuredMaterialSource | undefined;
};
export type StructureMaterialInput =
  | { readonly kind: 'asset'; readonly asset: QuestionAsset; readonly title: string | null }
  | { readonly kind: 'pieces'; readonly pieces: readonly SharedMaterialPiece[] };
export type StructurePartInput = Omit<StructuredPart, 'prompt' | 'blocks' | 'status'> & {
  readonly asset: QuestionAsset;
  readonly status?: string | undefined;
};
export type BuildQuestionStructureInput = {
  readonly asset: QuestionAsset;
  readonly blocks?: readonly StructuredBlock[];
  readonly material?: StructureMaterialInput | undefined;
  readonly parts?: readonly StructurePartInput[] | undefined;
};
export type StructureBankRow = {
  readonly id: string;
  readonly rev: Revision;
  readonly title: string;
  readonly prompt: string;
  readonly status: string;
  readonly structure: QuestionStructure | null;
  readonly partOf: { readonly id: string; readonly rev: Revision; readonly order: number } | null;
  readonly sharedMaterialParent: { readonly id: string; readonly rev: Revision } | null;
};
export type StructureBankGroup = { readonly key: string; readonly parent: StructureBankRow; readonly parts: readonly StructureBankRow[] };
export type GroupQuestionBankResult = {
  readonly rows: readonly StructureBankRow[];
  readonly groups: readonly StructureBankGroup[];
  readonly groupedIds: ReadonlySet<string>;
};

export const normalizeStoredText = (text: string): string => text.replace(texTail, '\\');
export const normalizeStoredLatex = (latex: string): string => normalizeStoredText(latex).trim();
export const partLabel = (prompt: string, index: number): string => `(${partNumber.exec(prompt)?.[1] ?? index})`;
export const partOrderFromScope = (scope: string): number | null => {
  const match = /^question-part:(\d{1,3})$/.exec(scope);
  return match ? Number(match[1]) : null;
};

const makeParagraph = (
  number: number,
  text: string,
  sentences?: readonly { readonly anchor: string; readonly text: string }[],
): StructuredParagraph => {
  const anchor = `p${String(number).padStart(2, '0')}`;
  return {
    number, text, anchor,
    sentences: sentences ?? text.split(sentenceDelimiter).filter(Boolean).map((piece, i) => ({ anchor: `${anchor}s${i + 1}`, text: piece })),
  };
};

export const numberParagraphs = (text: string): readonly StructuredParagraph[] =>
  normalizeStoredText(text).replace(/\r\n?/g, '\n').split(/\n{2,}/)
    .map(piece => piece.replace(/\s*\n\s*/g, '').trim()).filter(Boolean)
    .map((body, i) => makeParagraph(i + 1, body));

function groupBlocksByParent(blocks: readonly Block[], rootId?: string) {
  const byParent = new Map<string | null, Block[]>();
  for (const block of blocks) pushMapValue(byParent, block.id === rootId ? null : block.parentId, block);
  return byParent;
}

export function orderedBlocks(asset: Pick<QuestionAsset, 'blocks'>): readonly Block[] {
  const byParent = groupBlocksByParent(asset.blocks);
  const walk = (parentId: string | null): Block[] => (byParent.get(parentId) ?? []).flatMap(block => [block, ...walk(block.id)]);
  const out = walk(null);
  return out.length === asset.blocks.length ? out : asset.blocks;
}

export function projectSharedMaterialBlock(input: StructureMaterialInput): StructuredSharedMaterialBlock | null {
  const paragraphs: StructuredParagraph[] = [];
  let [title, source]: [string | null, StructuredMaterialSource | null] = [null, null];
  if (input.kind === 'asset') {
    title = input.title?.trim() || null;
    for (const { body } of orderedBlocks({ ...input.asset, blocks: publicQuestionBlocks(input.asset) })) {
      if (body.kind === 'text') paragraphs.push(...numberParagraphs(body.text));
      else if (body.kind === 'mkx') paragraphs.push(...numberParagraphs(body.fallback));
      else if (body.kind === 'formula') {
        const latex = normalizeStoredLatex(body.latex);
        const n = paragraphs.length + 1;
        paragraphs.push(makeParagraph(n, `$$${latex}$$`, [{ anchor: `p${String(n).padStart(2, '0')}s1`, text: latex }]));
      }
    }
  } else {
    for (const piece of input.pieces) {
      if (!title && piece.title?.trim()) title = piece.title.trim();
      if (!source && piece.source) source = piece.source;
      paragraphs.push(...numberParagraphs(piece.text));
    }
  }
  return paragraphs.length ? { kind: 'sharedMaterial', id: 'shared', title, paragraphs, source } : null;
}

export function promptOf(asset: QuestionAsset): string {
  const body = asset.blocks.find(block => block.id === asset.promptBlockId)?.body;
  return body?.kind === 'text' ? normalizeStoredText(body.text) : '';
}

function structuredBlock({ id, body }: Block): StructuredBlock | null {
  if (body.kind === 'text') {
    const t = normalizeStoredText(body.text).trim();
    return t ? { kind: 'text', id, text: t } : null;
  }
  if (body.kind === 'mkx') return { id, ...body };
  if (body.kind === 'formula') return { kind: 'formula', id, latex: normalizeStoredLatex(body.latex) };
  if (body.kind === 'table') return { kind: 'table', id, rows: body.rows.map(row => row.map(normalizeStoredText)) };
  return body.kind === 'reference' ? { kind: 'reference', id, role: body.role } : null;
}

export function structuredBlocks(
  asset: QuestionAsset,
  checked?: ReadonlyMap<string, StructuredImageBlock | StructuredInteractionBlock>,
): readonly StructuredBlock[] {
  const byParent = groupBlocksByParent(publicQuestionBlocks(asset), asset.promptBlockId);
  const children = (parent: string | null): StructuredBlock[] =>
    (byParent.get(parent) ?? []).flatMap(block => {
      const items = children(block.id);
      if (block.body.kind === 'list') return items.length ? [{ kind: 'list', id: block.id, order: block.body.order, items }] : [];
      const projected = block.id === asset.promptBlockId ? null : (checked?.get(block.id) ?? structuredBlock(block));
      return projected ? [projected, ...items] : items;
    });
  return children(null);
}

const makePart = (p: Omit<StructuredPart, 'status'> & { readonly status?: string | undefined }): StructuredPart => ({
  id: p.id, rev: p.rev, label: p.label, order: p.order, title: p.title, prompt: p.prompt, blocks: p.blocks,
  ...compact({ status: p.status || undefined }),
});

export function buildQuestionStructure(input: BuildQuestionStructureInput): QuestionStructure {
  const { asset } = input;
  const parts: StructuredPart[] = [...(input.parts ?? [])]
    .sort((a, b) => a.order - b.order)
    .slice(0, maxParts)
    .map(p => makePart({
      id: p.id, rev: p.rev, label: p.label, order: p.order,
      title: normalizeStoredText(p.title), prompt: promptOf(p.asset), blocks: structuredBlocks(p.asset), status: p.status,
    }));
  return {
    version: questionStructureVersion,
    title: normalizeStoredText(asset.title),
    prompt: promptOf(asset),
    blocks: input.blocks ?? structuredBlocks(asset),
    sharedMaterial: input.material ? projectSharedMaterialBlock(input.material) : null,
    parts,
  };
}

export function groupQuestionBank(rows: readonly StructureBankRow[]): GroupQuestionBankResult {
  const byId = new Map(rows.map(row => [row.id, row] as const));
  const [partsByParent, children] = [new Map<string, StructureBankRow[]>(), new Set<string>()];
  for (const row of rows) {
    const ref = row.partOf ?? row.sharedMaterialParent;
    const parent = ref && byId.get(ref.id);
    if (!parent || parent.rev !== ref.rev || parent.partOf || parent.sharedMaterialParent) continue;
    children.add(row.id);
    pushMapValue(partsByParent, parent.id, row);
  }
  const [groups, groupedIds, kept] = [[] as StructureBankGroup[], new Set<string>(), [] as StructureBankRow[]];
  const orderOf = (row: StructureBankRow) =>
    row.partOf && row.partOf.order < Number.MAX_SAFE_INTEGER
      ? row.partOf.order
      : Number(partNumber.exec(row.prompt)?.[1] ?? Number.MAX_SAFE_INTEGER);
  for (const row of rows) {
    const parts = partsByParent.get(row.id);
    if (!parts?.length) {
      if (!children.has(row.id)) kept.push(row);
      continue;
    }
    parts.sort((a, b) => orderOf(a) - orderOf(b));
    groups.push({ key: `${row.id}:${row.rev}`, parent: row, parts });
    for (const item of [row, ...parts]) groupedIds.add(item.id);
    kept.push({
      ...row,
      structure: row.structure
        ? {
            ...row.structure,
            parts: parts.map((p, i) => makePart({
              id: p.id, rev: p.rev, order: i + 1, label: partLabel(p.prompt, i + 1),
              title: p.title, prompt: p.prompt, blocks: p.structure?.blocks ?? [], status: p.status,
            })),
          }
        : null,
    });
  }
  return { rows: kept, groups, groupedIds };
}

const MATH_SPAN_RE = new RegExp(
  '(?<!\\\\)(?:\\$\\$(?:\\\\[\\s\\S]|(?!\\$\\$)[\\s\\S])+?\\$\\$|\\$(?!\\$)(?:\\\\.|[^$\\\\])+\\$|' +
    '\\\\\\[(?:\\\\[\\s\\S]|(?!\\\\\\])[\\s\\S])+?\\\\\\]|\\\\\\((?:\\\\[\\s\\S]|(?!\\\\\\))[\\s\\S])+?\\\\\\))',
  'g',
);

export function truncateSafeMath(text: string, limit: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  for (const match of value.matchAll(MATH_SPAN_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start >= limit) break;
    if (end > limit) {
      const prefix = start > 0 ? value.slice(0, start).trimEnd() : '';
      return prefix ? `${prefix}…` : end < value.length ? `${value.slice(0, end)}…` : value;
    }
  }
  return `${value.slice(0, limit).trimEnd()}…`;
}

export function backgroundSummary(structure: QuestionStructure | null, limit = 120): string {
  if (!structure) return '';
  const material = structure.sharedMaterial?.paragraphs.map(p => p.text).join('');
  const stem = structure.blocks.flatMap(b => b.kind === 'text' ? [b.text] : b.kind === 'mkx' ? [b.fallback] : []).join(' ');
  return truncateSafeMath(material || stem || structure.prompt, limit);
}
