import { isDeepStrictEqual } from 'node:util';
import {
  listLiveFactRows, readCommandsLog, stableId, type ReadTransaction, type snapshotFactReaders,
} from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { assetType, parseAsset, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import {
  createKnowledgeEdgeCommand, KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeUseKey,
  parseKnowledgeEdge, type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { boardProposalId, boardScope } from '../core/capture-receipt.ts';
import { purpose } from '../core/identity.ts';
import { isMaterialIntakePair } from '../core/reading.ts';
import { trySync } from '../core/read-support.ts';

export const isBoardCandidate = (edge: KnowledgeEdge) => edge.scope === boardScope && edge.from.kind === 'source';

// 附加概念没有端点可供核对。按交入版本找回生产时的提议，不能靠当前标题重新猜测。
export function boardBasisReader(tx: ReadTransaction, read: ReturnType<ReturnType<typeof snapshotFactReaders>>) {
  const commands = new Map<string, unknown>();
  function matches(edge: KnowledgeEdge) {
    const id = boardProposalId(edge.from.sourceUse);
    return isDeepStrictEqual(commands.get(id), {
      actor: 'companion', purpose, input: { id: stableId('board-edge', id), purpose, edge },
    });
  }

  async function preload(edges: readonly KnowledgeEdge[]) {
    const ids = edges.map(edge => boardProposalId(edge.from.sourceUse)).filter(id => !commands.has(id));
    if (!ids.length) return;
    const rows = await readCommandsLog(tx, { types: [createKnowledgeEdgeCommand], states: ['proposed'], ids });
    for (const id of ids) commands.set(id, undefined);
    for (const { id, input } of rows) commands.set(id, typeof input === 'string' ? trySync(() => JSON.parse(input)) : input);
    await read.preloadFollowing(edges.filter(matches).flatMap(edge => edge.sourceUses.map(use => use.id)));
  }

  // 仅遍历到板书时批量核对本跳候选，普通图谱读取无需加载板书提议。
  let batch: readonly { id: string }[] = [];
  function candidates(rows: typeof batch) { batch = rows; }

  async function verify(edge: KnowledgeEdge, pending: boolean) {
    const { from, to, sourceUses } = edge;
    const [document, material, target, extra] = sourceUses;
    const chapter = edge.kind === 'maps_to_chapter' && to.kind === 'chapter';
    if (!isBoardCandidate(edge) || (!chapter && !(edge.kind === 'related_to' && to.kind === 'concept')) ||
        !document || !material || !target || sourceUses.length > (chapter ? 4 : 3) ||
        knowledgeUseKey(document) !== knowledgeUseKey(from.sourceUse) || knowledgeUseKey(target) !== knowledgeUseKey(to.sourceUse)) {
      throw new KnowledgeEdgeBasisError('板书关系方向或来源不符。');
    }
    if (batch.length && !commands.has(boardProposalId(document))) {
      const rows = await listLiveFactRows(tx, {
        ids: batch.map(row => row.id), types: [knowledgeEdgeType], purpose, jsonField: ['scope', boardScope],
      });
      batch = [];
      await preload(rows.flatMap(row => trySync(() => parseKnowledgeEdge(row.data)) ?? []));
    }
    await preload([edge]);
    if (!matches(edge)) throw new KnowledgeEdgeBasisError('板书来源与原提议不符。');

    const source = await read.reopen({ ...document, mode: 'following', type: intakeFactType });
    const doc = trySync(() => intakeDocument(source.value));
    if (!doc || doc.purposePreset !== 'learning' || doc.extraction.artifactKind !== 'board_or_notes' ||
        !isMaterialIntakePair(material.id, source)) throw new KnowledgeEdgeBasisError('板书交入与原件不符。');
    await read.reopen({ ...material, mode: 'following', type: materialType });
    // 已确认的终点可保留原固定版本，交入、原件和附加概念必须仍是当前版本。
    const endpoint = await read.reopen({
      ...target, mode: pending ? 'following' : 'pinned', type: chapter ? textbookPageType : assetType,
    });
    const concept = extra ? await read.reopen({ ...extra, mode: 'following', type: assetType }) : chapter ? undefined : endpoint;
    if (concept) {
      const asset = trySync(() => parseAsset(concept.value));
      if (asset?.kind !== 'concept' || asset.merged_into) throw new KnowledgeEdgeBasisError('板书概念不可用。');
    }
    return doc;
  }
  return { candidates, preload, verify };
}
