import type { FactId, Revision } from '@mangekyo/kernel';
import { parseGraphEvolution, parseMergeKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import type { AssetReadContext } from './asset-contract.ts';
import { contentStableId, openKnowledgeEntity } from './knowledge-entity.ts';
import { hasPurpose } from './parse.ts';
import { knowledgeEdgeType, readKnowledgeUse } from './knowledge-edge.ts';

export class KnowledgeMergeConflict extends Error {}

export function checkMergePurposes(left: readonly string[], right: readonly string[]) {
  if (!left.every(p => hasPurpose(right, p)) || !right.every(p => hasPurpose(left, p)))
    throw new KnowledgeMergeConflict('请先核对两个概念的允许用途。');
}

export const mergeEntityCommand = 'content.mergeKnowledgeEntity';
export const evolveGraphCommand = 'content.evolveGraph';
export const splitConceptHierarchyEdgeId = (child: string, parent: string) =>
  contentStableId(knowledgeEdgeType, 'part_of', child, parent);

export async function projectGraphEvolution(access: AssetReadContext, commandType: string, input: unknown) {
  let change;
  try {
    change = commandType === mergeEntityCommand ? parseMergeKnowledgeEntity(input) : parseGraphEvolution(input);
  } catch {
    // 旧提议无法解析时仅跳过这一项，后续读取失败仍交由调用方处理。
    return;
  }
  const current = async (id: FactId, rev: Revision) => {
    const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
    return !redirects.length && snapshot.ref.rev === rev ? { id: snapshot.ref.id, title: entity.canonicalName } : undefined;
  };
  const target = current(change.id, change.expectedRev);
  if ('into' in change) {
    const [from, to] = await Promise.all([target, current(change.into, change.targetRev)]);
    if (!from || !to) return;
    const summary = `合并概念：${from.title} → ${to.title}`;
    return { fromId: from.id, fromTitle: from.title, toId: to.id, toTitle: to.title, summary };
  }
  const node = await target;
  if (!node) return;
  for (const child of change.children) for (const use of child.sources) await readKnowledgeUse(access, use);
  const summary = `拆分概念：${node.title} → ${change.children.map(c => c.entity.canonicalName).join('、')}`;
  return { targetId: node.id, summary };
}
