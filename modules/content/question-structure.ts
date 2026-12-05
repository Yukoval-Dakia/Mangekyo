import type { JsonObject, Revision } from '@mangekyo/kernel';
import { publicQuestionBlocks, type Block, type QuestionAsset } from './asset.ts';

export const questionStructureVersion = 'question-structure@1' as const;
const maxParts = 32;
const sentenceDelimiter = /(?<=[。！？；!?;])\s*/u;

export type StructuredTextBlock = { readonly kind: 'text'; readonly text: string; readonly id: string };
export type StructuredFormulaBlock = { readonly kind: 'formula'; readonly latex: string; readonly id: string };
export type StructuredTableBlock = { readonly kind: 'table'; readonly rows: readonly (readonly string[])[]; readonly id: string };
export type StructuredImageBlock = { readonly kind: 'image'; readonly alt: string; readonly id: string;
  readonly question?: { readonly id: string; readonly rev: number } };
export type StructuredInteractionBlock = { readonly kind: 'interaction'; readonly view: JsonObject; readonly id: string };
export type StructuredListBlock = {
  readonly kind: 'list';
  readonly order: 'bullet' | 'number';
  readonly items: readonly StructuredBlock[];
  readonly id: string;
};
export type StructuredReferenceBlock = {
  readonly kind: 'reference';
  readonly role: 'question' | 'work' | 'citation';
  readonly id: string;
};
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
  | StructuredTextBlock
  | StructuredFormulaBlock
  | StructuredTableBlock
  | StructuredImageBlock
  | StructuredInteractionBlock
  | StructuredListBlock
  | StructuredReferenceBlock;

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

/*
 * JSON 往返会把 LaTeX 的 `\` 翻成 `\\`（`\frac` → `\\frac`，`\(` → `\\(`）。
 * 只折叠转义层级、不碰公式语义：`\\` 后紧跟 TeX 控制名或定界符才折叠，单个 `\` 保持原样。
 */
const texTail = new RegExp("\\\\\\\\(?=[A-Za-z()])", "g");
const texTailBracket = new RegExp("\\\\\\\\(?=\\[|\\])", "g");

export function normalizeStoredLatex(latex: string): string {
  return latex.replace(texTail, '\\').replace(texTailBracket, '\\').trim();
}

export function normalizeStoredText(text: string): string {
  return text.replace(texTail, '\\').replace(texTailBracket, '\\');
}

export function anchorSentences(paragraphAnchor: string, text: string): readonly { readonly anchor: string; readonly text: string }[] {
  const sentences: { anchor: string; readonly text: string }[] = [];
  for (const piece of text.split(sentenceDelimiter)) {
    if (!piece) continue;
    sentences.push({ anchor: `${paragraphAnchor}s${sentences.length + 1}`, text: piece });
  }
  return sentences;
}

export function numberParagraphs(text: string): readonly StructuredParagraph[] {
  const paragraphs: StructuredParagraph[] = [];
  const push = (body: string) => {
    const anchor = `p${String(paragraphs.length + 1).padStart(2, '0')}`;
    paragraphs.push({ number: paragraphs.length + 1, text: body, anchor, sentences: anchorSentences(anchor, body) });
  };
  for (const piece of normalizeStoredText(text).replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const body = piece.replace(/\s*\n\s*/g, '').trim();
    if (body) push(body);
  }
  return paragraphs;
}

export type SharedMaterialPiece = {
  readonly blockId: string;
  readonly text: string;
  readonly title?: string | undefined;
  readonly source?: StructuredMaterialSource | undefined;
};

export type StructureMaterialInput =
  | { readonly kind: 'asset'; readonly asset: QuestionAsset; readonly title: string | null }
  | { readonly kind: 'pieces'; readonly pieces: readonly SharedMaterialPiece[] };

export function projectSharedMaterialBlock(input: StructureMaterialInput): StructuredSharedMaterialBlock | null {
  const paragraphs: StructuredParagraph[] = [];
  let title: string | null = null;
  let source: StructuredMaterialSource | null = null;
  if (input.kind === 'asset') {
    title = input.title?.trim() || null;
    for (const block of orderedBlocks({ ...input.asset, blocks: publicQuestionBlocks(input.asset) })) {
      const body = block.body;
      if (body.kind === 'text') paragraphs.push(...numberParagraphs(body.text));
      else if (body.kind === 'formula') {
        const latex = normalizeStoredLatex(body.latex);
        const anchor = `p${String(paragraphs.length + 1).padStart(2, '0')}`;
        paragraphs.push({ number: paragraphs.length + 1, text: `$$${latex}$$`, anchor, sentences: [{ anchor: `${anchor}s1`, text: latex }] });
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

export function orderedBlocks(asset: QuestionAsset): readonly Block[] {
  const byParent = new Map<string | null, Block[]>();
  for (const block of asset.blocks) {
    const siblings = byParent.get(block.parentId) ?? [];
    siblings.push(block);
    byParent.set(block.parentId, siblings);
  }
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

export function promptOf(asset: QuestionAsset): string {
  const body = asset.blocks.find(block => block.id === asset.promptBlockId)?.body;
  return body?.kind === 'text' ? normalizeStoredText(body.text) : '';
}

function structuredBlock(block: Block): StructuredBlock | null {
  const { body } = block;
  switch (body.kind) {
    case 'text': {
      const text = normalizeStoredText(body.text).trim();
      return text ? { kind: 'text', id: block.id, text } : null;
    }
    case 'formula': return { kind: 'formula', id: block.id, latex: normalizeStoredLatex(body.latex) };
    case 'table': return { kind: 'table', id: block.id, rows: body.rows.map(row => row.map(normalizeStoredText)) };
    case 'reference': return { kind: 'reference', id: block.id, role: body.role };
    default: return null;
  }
}

export function structuredBlocks(asset: QuestionAsset,
  checked?: ReadonlyMap<string, StructuredImageBlock | StructuredInteractionBlock>,
): readonly StructuredBlock[] {
  const byParent = new Map<string | null, Block[]>();
  for (const block of publicQuestionBlocks(asset)) {
    const parent = block.id === asset.promptBlockId ? null : block.parentId;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(block);
    byParent.set(parent, siblings);
  }
  function children(parent: string | null): StructuredBlock[] {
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
  }
  return children(null);
}

export type StructurePartInput = {
  readonly id: string;
  readonly rev: number;
  readonly order: number;
  readonly label: string;
  readonly title: string;
  readonly asset: QuestionAsset;
  readonly status?: string | undefined;
};

export type BuildQuestionStructureInput = {
  readonly asset: QuestionAsset;
  readonly blocks?: readonly StructuredBlock[];
  readonly material?: StructureMaterialInput | undefined;
  readonly parts?: readonly StructurePartInput[] | undefined;
};

export function buildQuestionStructure(input: BuildQuestionStructureInput): QuestionStructure {
  const { asset } = input;
  const parts = [...(input.parts ?? [])]
    .sort((left, right) => left.order - right.order)
    .slice(0, maxParts)
    .map(part => ({
      id: part.id, rev: part.rev, label: part.label, order: part.order,
      title: normalizeStoredText(part.title), prompt: promptOf(part.asset),
      blocks: structuredBlocks(part.asset),
      ...(part.status ? { status: part.status } : {}),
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

export type StructureBankGroup = {
  readonly key: string;
  readonly parent: StructureBankRow;
  readonly parts: readonly StructureBankRow[];
};

export type GroupQuestionBankResult = {
  readonly rows: readonly StructureBankRow[];
  readonly groups: readonly StructureBankGroup[];
  readonly groupedIds: ReadonlySet<string>;
};

export function groupQuestionBank(rows: readonly StructureBankRow[]): GroupQuestionBankResult {
  const byId = new Map(rows.map(row => [row.id, row] as const));
  const partsByParent = new Map<string, StructureBankRow[]>();
  const children = new Set<string>();
  for (const row of rows) {
    const ref = row.partOf ?? row.sharedMaterialParent;
    const parent = ref && byId.get(ref.id);
    if (!parent || parent.rev !== ref.rev || parent.partOf || parent.sharedMaterialParent) continue;
    const parentId = parent.id;
    children.add(row.id);
    const list = partsByParent.get(parentId) ?? [];
    list.push(row);
    partsByParent.set(parentId, list);
  }
  const groups: StructureBankGroup[] = [];
  const groupedIds = new Set<string>();
  const kept: StructureBankRow[] = [];
  const orderOf = (row: StructureBankRow) => row.partOf && row.partOf.order < Number.MAX_SAFE_INTEGER
    ? row.partOf.order
    : Number(partNumber.exec(row.prompt)?.[1] ?? Number.MAX_SAFE_INTEGER);
  for (const row of rows) {
    const parts = partsByParent.get(row.id);
    if (parts?.length) {
      parts.sort((left, right) => orderOf(left) - orderOf(right));
      groups.push({ key: `${row.id}:${row.rev}`, parent: row, parts });
      groupedIds.add(row.id);
      for (const part of parts) groupedIds.add(part.id);
      kept.push({ ...row, structure: withParts(row, parts) });
    } else if (children.has(row.id)) {
      continue;
    } else {
      kept.push(row);
    }
  }
  return { rows: kept, groups, groupedIds };
}

function withParts(parent: StructureBankRow, parts: readonly StructureBankRow[]): QuestionStructure | null {
  if (!parent.structure) return null;
  return {
    ...parent.structure,
    parts: parts.map((part, index) => ({
      id: part.id, rev: part.rev, order: index + 1,
      label: partLabel(part.prompt, index + 1),
      title: part.title, prompt: part.prompt, blocks: part.structure?.blocks ?? [],
      ...(part.status ? { status: part.status } : {}),
    })),
  };
}

const partNumber = /^\s*[（(](\d{1,2})[)）]/;

export function partLabel(prompt: string, index: number): string {
  const match = partNumber.exec(prompt);
  return match ? `(${match[1]})` : `(${index})`;
}

export function backgroundSummary(structure: QuestionStructure | null, limit = 120): string {
  if (!structure) return '';
  const material = structure.sharedMaterial?.paragraphs.map(paragraph => paragraph.text).join('');
  const stem = structure.blocks.flatMap(block => (block.kind === 'text' ? [block.text] : [])).join(' ');
  const text = (material || stem || structure.prompt).replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function partOrderFromScope(scope: string): number | null {
  const match = /^question-part:(\d{1,3})$/.exec(scope);
  return match ? Number(match[1]) : null;
}
