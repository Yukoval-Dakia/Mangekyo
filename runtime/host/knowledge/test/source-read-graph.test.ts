import { expect, it, vi } from 'vitest';
import { factId, type FactId, type FactSnapshot } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { stableId, studioLearner as learner, teachingRead } from '../../core/identity.ts';
import { openKnowledgeEdge, openKnowledgeEdgeEvidence, type SourceTrack } from '../source-read.ts';

it('MAN-91 边与证明共用端点投影，固定版本只取一次，每次打开仍核验接收人', async () => {
  await withLearnerDatabase(learner, async db => {
    const id = (key: string) => factId(stableId('source-read-graph', key));
    const [left, right, proof, edge] = [id('left'), id('right'), id('proof'), id('edge')] as const;
    const write = factWriter(db, { learner, purpose: 'storage' });
    const purpose = ['storage', 'teaching'];
    await write([left, right].map(key => ({
      kind: 'create', id: key, factType: assetType, purpose,
      data: { kind: 'concept', title: key, blocks: [], aliases: [], merged_into: null },
    })), 1);
    const sourceUses = await db.snapshot({ learner }, async tx => {
      const use = async (id: FactId) => {
        const fact = await teachingRead(tx).fact(id, { mode: 'following' });
        return { id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch };
      };
      return [await use(left), await use(right)] as const;
    });
    const claim = {
      kind: 'prereq_of', scope: '力学', sourceUses,
      from: { kind: 'concept', sourceUse: sourceUses[0] }, to: { kind: 'concept', sourceUse: sourceUses[1] },
    };
    await write([
      { kind: 'create', id: proof, factType: knowledgeEdgeEvidenceType, purpose, data: { method: 'trusted_source', edge: claim } },
      { kind: 'create', id: edge, factType: knowledgeEdgeType, purpose, data: claim },
    ], 2);
    await db.snapshot({ learner }, async tx => {
      const query = vi.spyOn(tx, 'query');
      const track = vi.fn<SourceTrack>();
      const maySend = vi.fn((_fact: FactSnapshot) => true);
      const access = { recipient: 'workspace' as const, maySend, track };
      const opened = await openKnowledgeEdge(tx, edge, access);
      expect(opened?.value).toMatchObject({ id: edge, author: 'learner', kind: 'prereq_of', scope: '力学' });
      expect(opened?.opened.map(([fact, mode]) => [fact.ref.id, mode])).toEqual([
        [left, 'pinned'], [right, 'pinned'], [edge, 'following'],
      ]);
      expect(maySend.mock.calls.map(([fact]) => fact.ref.id)).toEqual([edge, left, left, right, right]);
      const evidence = await openKnowledgeEdgeEvidence(tx, proof, access);
      expect(evidence).toMatchObject({
        method: 'trusted_source', from: opened!.value.from, to: opened!.value.to, sources: opened!.value.sources,
      });
      expect(track.mock.calls.map(([fact, mode]) => [fact.ref.id, mode])).toEqual([
        [left, 'pinned'], [right, 'pinned'], [proof, 'pinned'],
      ]);
      track.mockClear();
      let checked = 0;
      maySend.mockImplementation(fact => fact.ref.id !== right || ++checked === 1);
      expect(await openKnowledgeEdgeEvidence(tx, proof, access)).toBeUndefined();
      expect(track).not.toHaveBeenCalled();
      expect(query.mock.calls.filter(([, params]) => params?.[1] === left)).toHaveLength(3);
      const failure = new Error('读取接收人失败');
      maySend.mockImplementationOnce(() => { throw failure; });
      await expect(openKnowledgeEdgeEvidence(tx, proof, access)).rejects.toBe(failure);
      expect(track).not.toHaveBeenCalled();
    });
  }, { postgres: false });
}, 20_000);
