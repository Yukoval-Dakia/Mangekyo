import { createCommandReadContext, factId, type FactId, type Json, type ReadTransaction, type Revision } from '../../../kernel/src/host-api.ts';
import { freezeQuestionAssessment, parseAsset, publicQuestionBlocks, type QuestionAsset } from '../../../modules/content/views/asset-contract.ts';
import { parseKnowledgeEdge } from '../../../modules/content/views/knowledge-edge.ts';
import { readQuestionPartMaterial } from '../../../modules/content/question-part-material.ts';
import { backgroundSummary, buildQuestionStructure, groupQuestionBank, partOrderFromScope, type QuestionStructure, type StructureBankRow } from '../../../modules/content/question-structure.ts';
import { projectQuestionBlocks } from '../../../modules/content/question-verification.ts';

export type BankListEntry = { readonly id: string; readonly rev: Revision; readonly title: string; readonly prompt: string; readonly status: string; readonly teachingAuthorized: boolean };
export type BankStructureWire = {
  readonly summary: string; readonly prompt: string; readonly material: QuestionStructure['sharedMaterial'];
  readonly blocks: readonly QuestionStructure['blocks'][number][];
  readonly parts: readonly { readonly id: string; readonly rev: number; readonly label: string; readonly order: number; readonly title: string; readonly prompt: string; readonly blocks: readonly QuestionStructure['blocks'][number][]; readonly status?: string }[];
};
export type ProjectedBankEntry = BankListEntry & {
  readonly compound: { readonly key: string; readonly partCount: number; readonly practiceRefs: readonly { readonly id: string; readonly rev: Revision }[]; readonly readyCount: number } | null;
  readonly structure: BankStructureWire | null;
  readonly partOf: { readonly id: string; readonly rev: Revision; readonly order: number } | null;
};
export type AuthorizedAssetReader = (id: string, rev: Revision) => Promise<QuestionAsset | null>;

const partOfEdgeSql = `
  SELECT e.id, r.data
  FROM facts e JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (e.learner_id, e.id, e.current_rev)
  WHERE e.learner_id = $1 AND e.type = 'content.knowledgeEdge' AND e.retracted_rev IS NULL
    AND e.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all']
    AND r.data->>'kind' = 'part_of' AND r.data->'from'->'sourceUse'->>'id' = ANY($2::text[])
  ORDER BY e.id`;

async function loadPartOfLinks(tx: ReadTransaction, ids: readonly string[]) {
  const { rows } = await tx.query<{ readonly id: string; readonly data: Json }>(partOfEdgeSql, [tx.learner, ids]);
  const links = new Map<string, { id: FactId; edge: ReturnType<typeof parseKnowledgeEdge> }>();
  for (const row of rows) {
    try {
      const edge = parseKnowledgeEdge(row.data);
      const { from, to } = edge;
      if (edge.kind === 'part_of' && from.kind === 'question' && to.kind === 'question' && from.sourceUse.id !== to.sourceUse.id) {
        links.set(`${from.sourceUse.id}:${from.sourceUse.rev}`, { id: factId(row.id), edge });
      }
    } catch { /* 列表和发卷都跳过无法解析的关系。 */ }
  }
  return links;
}

export async function workbookPartEdges(tx: ReadTransaction, ids: readonly string[]) {
  return Object.fromEntries([...(await loadPartOfLinks(tx, ids))].map(([k, link]) => [k, link.id]));
}

function sharedMaterialParent(asset: QuestionAsset, learner: string): { readonly id: FactId; readonly rev: Revision } | null {
  for (const block of publicQuestionBlocks(asset)) {
    if (block.body.kind !== 'sharedMaterial' || block.body.source.type !== 'content.asset') continue;
    const { fact } = block.body.source;
    if (fact.learner === learner && fact.id && fact.rev) return { id: factId(fact.id), rev: fact.rev };
  }
  return null;
}

/** 只用已授权读取器（teaching 用途、pinned 版本）读取题干资产；拒绝或不可读时返回 null，不绕过 ACL。 */
export function teachingAssetReader(tx: ReadTransaction): AuthorizedAssetReader {
  const read = createCommandReadContext(tx, 'teaching');
  return async (id, rev) => {
    try {
      const fact = await read.fact(factId(id), { mode: 'pinned', rev });
      const asset = fact.type === 'content.asset' ? parseAsset(fact.value) : null;
      return asset?.kind === 'question' ? asset : null;
    } catch { return null; }
  };
}

const toWire = (s: QuestionStructure): BankStructureWire => ({
  summary: backgroundSummary(s), prompt: s.prompt, material: s.sharedMaterial, blocks: s.blocks,
  parts: s.parts.map(({ status, ...part }) => ({ ...part, ...(status ? { status } : {}) })),
});

/** 为题库列表补上结构化投影：读取 `part_of` 边与父题干资产，把父题干与小问折叠为复合卡。 */
export async function projectQuestionBankStructure(
  tx: ReadTransaction, entries: readonly BankListEntry[], options: { readonly readAsset?: AuthorizedAssetReader } = {},
): Promise<{ readonly rows: readonly ProjectedBankEntry[]; readonly groupedIds: ReadonlySet<string> }> {
  if (!entries.length) return { rows: [], groupedIds: new Set() };
  const read = options.readAsset ?? teachingAssetReader(tx);
  const sources = createCommandReadContext(tx, 'teaching');
  const [assets, structures, allowed] = [new Map<string, QuestionAsset>(), new Map<string, QuestionStructure>(), new Map<string, Revision>()];
  const authorized = entries.filter(e => e.teachingAuthorized);
  const partLinks = await loadPartOfLinks(tx, authorized.map(e => e.id));

  for (const entry of authorized) {
    const asset = await read(factId(entry.id), entry.rev).catch(() => null);
    if (!asset) continue;
    try {
      const ref = { id: factId(entry.id), rev: entry.rev };
      const slots = asset.response_schema && asset.assessment_contract && asset.blocks.some(b => b.body.kind === 'interaction')
        ? freezeQuestionAssessment(asset, ref).items[0]?.slots : undefined;
      const projected = await projectQuestionBlocks(sources, asset, slots, ref, true);
      if (projected.kind === 'blocked') continue;
      structures.set(entry.id, buildQuestionStructure({ asset, blocks: projected.blocks }));
    } catch { continue; }
    assets.set(entry.id, asset);
    allowed.set(entry.id, entry.rev);
  }

  const edgeByPart = new Map<string, { readonly id: FactId; readonly rev: Revision; readonly order: number }>();
  const restricted = new Set<string>();
  for (const { edge, id } of partLinks.values()) {
    const [child, parent] = [edge.from.sourceUse, edge.to.sourceUse];
    if (allowed.get(child.id) !== child.rev) continue;
    if (!sharedMaterialParent(assets.get(child.id)!, tx.learner)) restricted.add(child.id);
    if (allowed.get(parent.id) !== parent.rev) continue;
    try {
      await readQuestionPartMaterial(sources, child, (await sources.fact(id, { mode: 'following' })).ref);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      continue;
    }
    restricted.delete(child.id);
    edgeByPart.set(child.id, { id: parent.id, rev: parent.rev, order: partOrderFromScope(edge.scope) ?? Number.MAX_SAFE_INTEGER });
  }

  const grouped = groupQuestionBank(entries.map((entry): StructureBankRow => {
    const [edge, asset, structure] = [edgeByPart.get(entry.id), assets.get(entry.id), structures.get(entry.id) ?? null];
    const parent = asset ? sharedMaterialParent(asset, tx.learner) : null;
    const shared = parent && parent.id !== entry.id && allowed.get(parent.id) === parent.rev ? parent : null;
    return {
      id: entry.id, rev: entry.rev, status: restricted.has(entry.id) ? 'restricted' : entry.status,
      title: structure?.title || entry.title, prompt: structure?.prompt || entry.prompt, structure,
      partOf: edge && (!parent || shared?.id === edge.id) ? edge : null, sharedMaterialParent: shared,
    };
  }));
  const originals = new Map(entries.map(e => [e.id, e]));
  const compoundByParent = new Map(grouped.groups.map(group => {
    const practiceRefs = group.parts.filter(p => p.status === 'release_ready').map(p => ({ id: p.id, rev: p.rev }));
    return [group.parent.id, { key: `${group.parent.id}:${group.parent.rev}`, partCount: group.parts.length, practiceRefs, readyCount: practiceRefs.length }] as const;
  }));
  return {
    rows: grouped.rows.map((row): ProjectedBankEntry => ({
      ...originals.get(row.id)!, ...(restricted.has(row.id) ? { status: 'restricted' } : {}),
      title: row.title, prompt: row.prompt, partOf: row.partOf,
      compound: compoundByParent.get(row.id) ?? null, structure: row.structure ? toWire(row.structure) : null,
    })),
    groupedIds: grouped.groupedIds,
  };
}
