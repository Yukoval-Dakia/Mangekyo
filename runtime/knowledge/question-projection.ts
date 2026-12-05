import { createCommandReadContext, factId, type FactId, type Json, type ReadTransaction, type Revision } from '../../kernel/src/host-api.ts';
import { freezeQuestionAssessment, parseAsset, publicQuestionBlocks, type QuestionAsset } from '../../modules/content/asset.ts';
import { projectQuestionBlocks } from '../../modules/content/question-verification.ts';
import { readQuestionPartMaterial } from '../../modules/content/question-part-material.ts';
import { parseKnowledgeEdge } from '../../modules/content/knowledge-edge.ts';
import {
  backgroundSummary, buildQuestionStructure, groupQuestionBank, partOrderFromScope, type QuestionStructure, type StructureBankRow,
} from '../../modules/content/question-structure.ts';

export type BankListEntry = {
  readonly id: string; readonly rev: Revision; readonly title: string; readonly prompt: string; readonly status: string;
  readonly teachingAuthorized: boolean;
}
export type BankStructureWire = {
  readonly summary: string;
  readonly prompt: string;
  readonly material: QuestionStructure['sharedMaterial'];
  readonly blocks: readonly QuestionStructure['blocks'][number][];
  readonly parts: readonly {
    readonly id: string; readonly rev: number; readonly label: string; readonly order: number; readonly title: string;
    readonly prompt: string; readonly blocks: readonly QuestionStructure['blocks'][number][]; readonly status?: string;
  }[];
};
export type ProjectedBankEntry = BankListEntry & {
  readonly compound: { readonly key: string; readonly partCount: number; readonly practiceRefs: readonly { readonly id: string; readonly rev: Revision }[]; readonly readyCount: number } | null;
  readonly structure: BankStructureWire | null;
  readonly partOf: { readonly id: string; readonly rev: Revision; readonly order: number } | null;
};

const partOfEdgeSql = `
  SELECT e.id, r.data
  FROM facts e JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (e.learner_id, e.id, e.current_rev)
  WHERE e.learner_id = $1 AND e.type = 'content.knowledgeEdge' AND e.retracted_rev IS NULL
    AND e.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all']
    AND r.data->>'kind' = 'part_of' AND r.data->'from'->'sourceUse'->>'id' = ANY($2::text[])
  ORDER BY e.id`;

export async function workbookPartEdges(tx: ReadTransaction, ids: readonly string[]) {
  const { rows } = await tx.query<{ id: string; data: Json }>(partOfEdgeSql, [tx.learner, ids]);
  return Object.fromEntries([...questionPartLinks(rows)].map(([key, link]) => [key, link.id]));
}

function questionPartLinks(rows: readonly { readonly id: string; readonly data: unknown }[]) {
  const links = new Map<string, { id: string; edge: ReturnType<typeof parseKnowledgeEdge> }>();
  for (const row of rows) {
    try {
      const edge = parseKnowledgeEdge(row.data);
      const { from, to } = edge;
      if (edge.kind === 'part_of' && from.kind === 'question' && to.kind === 'question' && from.sourceUse.id !== to.sourceUse.id)
        links.set(`${from.sourceUse.id}:${from.sourceUse.rev}`, { id: row.id, edge });
    } catch {
      // 列表和发卷都跳过无法解析的关系。
    }
  }
  return links;
}

type PartOfEdge = { readonly partId: FactId; readonly parentId: FactId; readonly parentRev: Revision; readonly order: number };

function sharedMaterialParent(asset: QuestionAsset, learner: string): { readonly id: FactId; readonly rev: Revision } | null {
  for (const block of publicQuestionBlocks(asset)) {
    if (block.body.kind !== 'sharedMaterial' || block.body.source.type !== 'content.asset') continue;
    const { fact } = block.body.source;
    if (fact.learner === learner && fact.id && fact.rev) return { id: factId(fact.id), rev: fact.rev };
  }
  return null;
}

export type AuthorizedAssetReader = (id: string, rev: Revision) => Promise<QuestionAsset | null>;

/** 只用已授权读取器（teaching 用途、pinned 版本）读取题干资产；拒绝或不可读时返回 null，不绕过 ACL。 */
export function teachingAssetReader(tx: ReadTransaction): AuthorizedAssetReader {
  const read = createCommandReadContext(tx, 'teaching');
  return async (id, rev) => {
    try {
      const fact = await read.fact(factId(id), { mode: 'pinned', rev });
      if (fact.type !== 'content.asset') return null;
      const asset = parseAsset(fact.value);
      return asset.kind === 'question' ? asset : null;
    } catch {
      return null;
    }
  };
}

function toWire(structure: QuestionStructure): BankStructureWire {
  return {
    summary: backgroundSummary(structure),
    prompt: structure.prompt,
    material: structure.sharedMaterial,
    blocks: structure.blocks,
    parts: structure.parts.map(part => ({
      id: part.id, rev: part.rev, label: part.label, order: part.order, title: part.title, prompt: part.prompt, blocks: part.blocks,
      ...(part.status ? { status: part.status } : {}),
    })),
  };
}

/**
 * 为题库列表补上结构化投影：读取 `part_of` 边与父题干资产，把父题干与小问折叠为复合卡。
 * 只投影已通过授权检查的题；任何读取失败都退回为无结构的平面行。
 */
export async function projectQuestionBankStructure(
  tx: ReadTransaction,
  entries: readonly BankListEntry[],
  options: { readonly readAsset?: AuthorizedAssetReader } = {},
): Promise<{ readonly rows: readonly ProjectedBankEntry[]; readonly groupedIds: ReadonlySet<string> }> {
  const read = options.readAsset ?? teachingAssetReader(tx);
  if (!entries.length) return { rows: [], groupedIds: new Set() };
  const assets = new Map<string, QuestionAsset>();
  const structures = new Map<string, QuestionStructure>();
  const sources = createCommandReadContext(tx, 'teaching');
  const allowed = new Map<string, Revision>();
  const authorized = entries.filter(entry => entry.teachingAuthorized);
  const { rows: edgeRows } = await tx.query<{ readonly id: string; readonly data: Json }>(partOfEdgeSql, [tx.learner, authorized.map(entry => entry.id)]);
  for (const entry of authorized) {
    const asset = await read(factId(entry.id), entry.rev).catch(() => null);
    if (!asset) continue;
    try {
      const ref = { id: factId(entry.id), rev: entry.rev };
      const slots = asset.response_schema && asset.assessment_contract && asset.blocks.some(block => block.body.kind === 'interaction')
        ? freezeQuestionAssessment(asset, ref).items[0]?.slots : undefined;
      const projected = await projectQuestionBlocks(sources, asset, slots, ref, true);
      if (projected.kind === 'blocked') continue;
      structures.set(entry.id, buildQuestionStructure({ asset, blocks: projected.blocks }));
    } catch {
      // A revoked source or invalid contract cannot contribute public blocks.
      continue;
    }
    assets.set(entry.id, asset);
    allowed.set(entry.id, entry.rev);
  }
  const edgeByPart = new Map<string, PartOfEdge>();
  const restricted = new Set<string>();
  for (const { edge, id } of questionPartLinks(edgeRows).values()) {
    const child = edge.from.sourceUse, parent = edge.to.sourceUse;
    if (allowed.get(child.id) !== child.rev) continue;
    if (!sharedMaterialParent(assets.get(child.id)!, tx.learner)) restricted.add(child.id);
    if (allowed.get(parent.id) !== parent.rev) continue;
    try {
      const link = await sources.fact(factId(id), { mode: 'following' });
      await readQuestionPartMaterial(sources, child, link.ref);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      continue;
    }
    restricted.delete(child.id);
    edgeByPart.set(child.id, { partId: child.id, parentId: parent.id, parentRev: parent.rev,
      order: partOrderFromScope(edge.scope) ?? Number.MAX_SAFE_INTEGER });
  }
  const rows = entries.map((entry): StructureBankRow => {
    const edge = edgeByPart.get(entry.id);
    const asset = assets.get(entry.id);
    const structure = structures.get(entry.id) ?? null;
    const parent = asset ? sharedMaterialParent(asset, tx.learner) : null;
    const shared = parent && parent.id !== entry.id && allowed.get(parent.id) === parent.rev ? parent : null;
    return {
      id: entry.id, rev: entry.rev, status: restricted.has(entry.id) ? 'restricted' : entry.status,
      title: structure?.title || entry.title,
      prompt: structure?.prompt || entry.prompt,
      structure,
      partOf: edge && (!parent || shared?.id === edge.parentId) ? { id: edge.parentId, rev: edge.parentRev, order: edge.order } : null,
      sharedMaterialParent: shared,
    };
  });
  const grouped = groupQuestionBank(rows);
  const originals = new Map(entries.map(entry => [entry.id, entry]));
  const compoundByParent = new Map(grouped.groups.map(group => {
    const practiceRefs = group.parts.filter(part => part.status === 'release_ready').map(part => ({ id: part.id, rev: part.rev }));
    return [group.parent.id, { key: `${group.parent.id}:${group.parent.rev}`, partCount: group.parts.length, practiceRefs, readyCount: practiceRefs.length }] as const;
  }));
  const rows_out = grouped.rows.map((row): ProjectedBankEntry => ({
    ...originals.get(row.id)!, ...(restricted.has(row.id) ? { status: 'restricted' } : {}), title: row.title, prompt: row.prompt, partOf: row.partOf,
    compound: compoundByParent.get(row.id) ?? null,
    structure: row.structure ? toWire(row.structure) : null,
  }));
  return { rows: rows_out, groupedIds: grouped.groupedIds };
}
