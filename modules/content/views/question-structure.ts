import type { JsonObject, Revision } from '@mangekyo/kernel';
import { publicQuestionBlocks, type Block, type QuestionAsset } from './asset-contract.ts';
import { pushMapValue } from './content-guard.ts';

export const questionStructureVersion = 'question-structure@1' as const;
const maxParts = 32;
const sentenceDelimiter = /(?<=[。！？；!?;])\s*/u;
const partNumber = /^\s*[（(](\d{1,2})[)）]/;
const texTail = new RegExp('\\\\\\\\(?=[A-Za-z()\\[\\]])', 'g');

export type StructuredTextBlock = { readonly kind: 'text'; readonly text: string; readonly id: string };
export type StructuredFormulaBlock = { readonly kind: 'formula'; readonly latex: string; readonly id: string };
export type StructuredTableBlock = { readonly kind: 'table'; readonly rows: readonly (readonly string[])[]; readonly id: string };
export type StructuredImageBlock = { readonly kind: 'image'; readonly alt: string; readonly id: string; readonly question?: { readonly id: string; readonly rev: number } };
export type StructuredInteractionBlock = { readonly kind: 'interaction'; readonly view: JsonObject; readonly id: string };
export type StructuredListBlock = { readonly kind: 'list'; readonly order: 'bullet' | 'number'; readonly items: readonly StructuredBlock[]; readonly id: string };
export type StructuredReferenceBlock = { readonly kind: 'reference'; readonly role: 'question' | 'work' | 'citation'; readonly id: string };
export type StructuredParagraph = {
  readonly number: number; readonly text: string; readonly anchor: string;
  readonly sentences: readonly { readonly anchor: string; readonly text: string }[];
};
export type StructuredMaterialSource = { readonly id: string; readonly rev: number; readonly type: string };
export type StructuredSharedMaterialBlock = {
  readonly kind: 'sharedMaterial'; readonly id: string; readonly title: string | null;
  readonly paragraphs: readonly StructuredParagraph[]; readonly source: StructuredMaterialSource | null;
};
export type StructuredBlock =
  | StructuredTextBlock | StructuredFormulaBlock | StructuredTableBlock | StructuredImageBlock
  | StructuredInteractionBlock | StructuredListBlock | StructuredReferenceBlock;
export type StructuredPart = {
  readonly id: string; readonly rev: number; readonly label: string; readonly order: number;
  readonly title: string; readonly prompt: string; readonly blocks: readonly StructuredBlock[]; readonly status?: string;
};
export type QuestionStructure = {
  readonly version: typeof questionStructureVersion; readonly title: string; readonly prompt: string;
  readonly blocks: readonly StructuredBlock[]; readonly sharedMaterial: StructuredSharedMaterialBlock | null;
  readonly parts: readonly StructuredPart[];
};
export type SharedMaterialPiece = { readonly blockId: string; readonly text: string; readonly title?: string | undefined; readonly source?: StructuredMaterialSource | undefined };
export type StructureMaterialInput =
  | { readonly kind: 'asset'; readonly asset: QuestionAsset; readonly title: string | null }
  | { readonly kind: 'pieces'; readonly pieces: readonly SharedMaterialPiece[] };
export type StructurePartInput = {
  readonly id: string; readonly rev: number; readonly order: number; readonly label: string;
  readonly title: string; readonly asset: QuestionAsset; readonly status?: string | undefined;
};
export type BuildQuestionStructureInput = {
  readonly asset: QuestionAsset; readonly blocks?: readonly StructuredBlock[];
  readonly material?: StructureMaterialInput | undefined; readonly parts?: readonly StructurePartInput[] | undefined;
};
export type StructureBankRow = {
  readonly id: string; readonly rev: Revision; readonly title: string; readonly prompt: string; readonly status: string;
  readonly structure: QuestionStructure | null;
  readonly partOf: { readonly id: string; readonly rev: Revision; readonly order: number } | null;
  readonly sharedMaterialParent: { readonly id: string; readonly rev: Revision } | null;
};
export type StructureBankGroup = { readonly key: string; readonly parent: StructureBankRow; readonly parts: readonly StructureBankRow[] };
export type GroupQuestionBankResult = { readonly rows: readonly StructureBankRow[]; readonly groups: readonly StructureBankGroup[]; readonly groupedIds: ReadonlySet<string> };

export const normalizeStoredText = (text: string): string => text.replace(texTail, '\\');
export const normalizeStoredLatex = (latex: string): string => normalizeStoredText(latex).trim();
export const partLabel = (prompt: string, index: number): string => {
  const match = partNumber.exec(prompt);
  return match ? `(${match[1]})` : `(${index})`;
};
export const partOrderFromScope = (scope: string): number | null => {
  const match = /^question-part:(\d{1,3})$/.exec(scope);
  return match ? Number(match[1]) : null;
};

export function anchorSentences(paragraphAnchor: string, text: string): readonly { readonly anchor: string; readonly text: string }[] {
  const sentences: { anchor: string; readonly text: string }[] = [];
  for (const piece of text.split(sentenceDelimiter)) {
    if (piece) sentences.push({ anchor: `${paragraphAnchor}s${sentences.length + 1}`, text: piece });
  }
  return sentences;
}

const makeParagraph = (number: number, text: string, sentences?: readonly { readonly anchor: string; readonly text: string }[]): StructuredParagraph => {
  const anchor = `p${String(number).padStart(2, '0')}`;
  return { number, text, anchor, sentences: sentences ?? anchorSentences(anchor, text) };
};

export function numberParagraphs(text: string): readonly StructuredParagraph[] {
  const paragraphs: StructuredParagraph[] = [];
  for (const piece of normalizeStoredText(text).replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const body = piece.replace(/\s*\n\s*/g, '').trim();
    if (body) paragraphs.push(makeParagraph(paragraphs.length + 1, body));
  }
  return paragraphs;
}

function groupBlocksByParent(blocks: readonly Block[], rootId?: string) {
  const byParent = new Map<string | null, Block[]>();
  for (const block of blocks) pushMapValue(byParent, block.id === rootId ? null : block.parentId, block);
  return byParent;
}

export function orderedBlocks(asset: QuestionAsset): readonly Block[] {
  const byParent = groupBlocksByParent(asset.blocks);
  const out: Block[] = [];
  const walk = (parentId: string | null) => {
    for (const block of byParent.get(parentId) ?? []) {
      out.push(block);
      walk(block.id);
    }
  };
  walk(null);
  return out.length === asset.blocks.length ? out : asset.blocks;
}

export function projectSharedMaterialBlock(input: StructureMaterialInput): StructuredSharedMaterialBlock | null {
  const paragraphs: StructuredParagraph[] = [];
  let title: string | null = null;
  let source: StructuredMaterialSource | null = null;
  if (input.kind === 'asset') {
    title = input.title?.trim() || null;
    for (const { body } of orderedBlocks({ ...input.asset, blocks: publicQuestionBlocks(input.asset) })) {
      if (body.kind === 'text') paragraphs.push(...numberParagraphs(body.text));
      else if (body.kind === 'formula') {
        const latex = normalizeStoredLatex(body.latex);
        const anchor = `p${String(paragraphs.length + 1).padStart(2, '0')}`;
        paragraphs.push(makeParagraph(paragraphs.length + 1, `$$${latex}$$`, [{ anchor: `${anchor}s1`, text: latex }]));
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
  if (body.kind === 'formula') return { kind: 'formula', id, latex: normalizeStoredLatex(body.latex) };
  if (body.kind === 'table') return { kind: 'table', id, rows: body.rows.map(row => row.map(normalizeStoredText)) };
  if (body.kind === 'reference') return { kind: 'reference', id, role: body.role };
  return null;
}

export function structuredBlocks(
  asset: QuestionAsset, checked?: ReadonlyMap<string, StructuredImageBlock | StructuredInteractionBlock>,
): readonly StructuredBlock[] {
  const byParent = groupBlocksByParent(publicQuestionBlocks(asset), asset.promptBlockId);
  const children = (parent: string | null): StructuredBlock[] => {
    const out: StructuredBlock[] = [];
    for (const block of byParent.get(parent) ?? []) {
      const items = children(block.id);
      if (block.body.kind === 'list') {
        if (items.length) out.push({ kind: 'list', id: block.id, order: block.body.order, items });
      } else {
        const projected = checked?.get(block.id) ?? structuredBlock(block);
        if (projected && block.id !== asset.promptBlockId) out.push(projected);
        out.push(...items);
      }
    }
    return out;
  };
  return children(null);
}

export function buildQuestionStructure(input: BuildQuestionStructureInput): QuestionStructure {
  const { asset } = input;
  const parts = [...(input.parts ?? [])].sort((a, b) => a.order - b.order).slice(0, maxParts).map(part => ({
    id: part.id, rev: part.rev, label: part.label, order: part.order,
    title: normalizeStoredText(part.title), prompt: promptOf(part.asset), blocks: structuredBlocks(part.asset),
    ...(part.status ? { status: part.status } : {}),
  }));
  return {
    version: questionStructureVersion, title: normalizeStoredText(asset.title), prompt: promptOf(asset),
    blocks: input.blocks ?? structuredBlocks(asset),
    sharedMaterial: input.material ? projectSharedMaterialBlock(input.material) : null, parts,
  };
}

export function groupQuestionBank(rows: readonly StructureBankRow[]): GroupQuestionBankResult {
  const byId = new Map(rows.map(row => [row.id, row] as const));
  const partsByParent = new Map<string, StructureBankRow[]>();
  const children = new Set<string>();
  for (const row of rows) {
    const ref = row.partOf ?? row.sharedMaterialParent;
    const parent = ref && byId.get(ref.id);
    if (!parent || parent.rev !== ref.rev || parent.partOf || parent.sharedMaterialParent) continue;
    children.add(row.id);
    pushMapValue(partsByParent, parent.id, row);
  }
  const groups: StructureBankGroup[] = [];
  const groupedIds = new Set<string>();
  const kept: StructureBankRow[] = [];
  const orderOf = (row: StructureBankRow) => row.partOf && row.partOf.order < Number.MAX_SAFE_INTEGER
    ? row.partOf.order : Number(partNumber.exec(row.prompt)?.[1] ?? Number.MAX_SAFE_INTEGER);
  for (const row of rows) {
    const parts = partsByParent.get(row.id);
    if (parts?.length) {
      parts.sort((a, b) => orderOf(a) - orderOf(b));
      groups.push({ key: `${row.id}:${row.rev}`, parent: row, parts });
      groupedIds.add(row.id);
      for (const part of parts) groupedIds.add(part.id);
      kept.push({
        ...row,
        structure: row.structure ? {
          ...row.structure,
          parts: parts.map((p, i) => ({
            id: p.id, rev: p.rev, order: i + 1, label: partLabel(p.prompt, i + 1),
            title: p.title, prompt: p.prompt, blocks: p.structure?.blocks ?? [], ...(p.status ? { status: p.status } : {}),
          })),
        } : null,
      });
    } else if (!children.has(row.id)) kept.push(row);
  }
  return { rows: kept, groups, groupedIds };
}

export function backgroundSummary(structure: QuestionStructure | null, limit = 120): string {
  if (!structure) return '';
  const material = structure.sharedMaterial?.paragraphs.map(p => p.text).join('');
  const stem = structure.blocks.flatMap(b => (b.kind === 'text' ? [b.text] : [])).join(' ');
  const value = (material || stem || structure.prompt).replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}
