import {
  commandId, factId, type CommandDefinition, type CommandId, type FactSnapshot, type FactWrite,
  type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { stableId, studioLearner as learner, studioModule } from '../../core/identity.ts';
import { undoTextbookReceipt } from '../../core/decisions.ts';

const page = factId(stableId('undo', 'page'));
const token = commandId(stableId('undo', 'adoption'));
const proposalId = commandId(stableId('undo', 'proposal'));
const later = commandId(stableId('undo', 'later'));
const source = (key: string) => ({ id: factId(stableId('source', key)), type: 'content.material', rev: 1, epoch: '1' });
const shared = source('shared');
const basis = [shared, source('exclusive')];
const block = (id: string, text = id) => ({ id, parentId: null, body: { kind: 'text', text } });
const inserted = [block('a'), block('b')];
const edits = inserted.map(({ id, body }, i) => ({ kind: 'insert_after', blockId: id, afterId: i ? 'a' : 'intro', body }));
const ref = (rev: number) => ({ learner, id: page, rev: rev as Revision });
const receipt = (id: CommandId, rev: number) => ({ commandId: id, state: 'done' as const, wrote: [ref(rev)], proposals: [] });
const unused = async (): Promise<never> => { throw new Error('unexpected read'); };

const readVersions = (applied: readonly ReturnType<typeof block>[], cleared: boolean, storage: boolean): ReadContext => ({
  async fact<Value>(id: typeof page, options: Parameters<ReadContext['fact']>[1]) {
    const rev = options.mode === 'following' ? 3 : options.rev;
    const intro = block('intro', rev === 3 ? '后续修改' : '原文');
    const sources = rev === 3 && cleared ? [] : basis;
    const value = rev === 1 ? { title: '教材', blocks: [intro], ...(!storage ? { updateSource: 'material' } : {}) } : {
      title: '教材', blocks: [intro, ...applied], basis: sources,
      ...(!storage && rev === 2 ? { updatedAt: '2026-12-10T00:01:00Z' } : {}),
    };
    if (id !== page && id !== shared.id) throw new Error('unexpected source');
    const snapshot: FactSnapshot = {
      ref: { ...ref(rev), id }, type: id === page ? 'content.textbookPage' : shared.type,
      value: id === page ? value : {}, accessEpoch: '1' as Tick, purpose: ['storage'],
    };
    return snapshot as FactSnapshot<Value>;
  },
  slot: unused, range: unused,
});

async function undo(history: 'complete' | 'gap' | 'foreign' | 'unbound' | 'noJournal' | 'storage' | 'partial' | 'cleared') {
  const type = 'content.reviseTextbookPage';
  const storage = history === 'storage' || history === 'partial';
  const selection = storage ? { page, action: 'accept', confirmationId: stableId('undo', 'confirmation') } : ['a', 'b'];
  const read = readVersions(history === 'partial' ? [...inserted, block('c')] : inserted, history === 'cleared', storage);
  const laterInput = {
    id: page, expectedRev: 2, clientEditSeq: 2, basis: history === 'cleared' ? [] : [shared],
    edits: [{ kind: 'rewrite', blockId: 'intro', body: block('intro', '后续修改').body }],
  };
  let writes: readonly FactWrite[] = [];
  await undoTextbookReceipt({
    read,
    async recorded(id) {
      if (id === token) return {
        type, state: 'done', receipt: receipt(id, 2),
        input: { actor: 'learner', purpose: 'storage', input: { proposalId, selection } },
      };
      if (id === proposalId) return {
        type, state: 'proposed', receipt: undefined,
        input: {
          actor: 'companion', purpose: storage ? 'storage' : 'teaching',
          input: { id: page, expectedRev: 1, clientEditSeq: 1, edits, basis },
        },
      };
      if (id === later) return {
        type, state: 'done', input: { input: laterInput },
        receipt: { ...receipt(id, 3), wrote: [{ ...ref(3), id: history === 'foreign' ? shared.id : page }] },
      };
      return undefined;
    },
    ...(history === 'noJournal' ? {} : { revisionCommands: async () => history === 'gap' ? [] : [later] }),
    async send(request, bindRead) {
      // Fixed digest from the original undo journal. Persisted commands must remain replayable.
      expect(request.id).toBe('A12FEEEE31D50BCF4A85FA4758');
      expect(request).toMatchObject({ type: 'content.undoTextbookWrite', actor: 'learner', purpose: 'storage', learner });
      const command = (await studioModule('content')).commands.get(request.type) as CommandDefinition;
      const scoped = history === 'unbound' ? read : bindRead!(read);
      writes = await command.write({ learner, read: scoped }, command.schema.parse(request.input), undefined);
      return receipt(request.id, 4);
    },
  }, { learner, page, token, decisionId: async () => token, storageProposalId: async () => proposalId });
  return writes;
}

it.each(['complete', 'storage'] as const)('preserves the later edit and its source on %s group undo', async history => {
  expect(await undo(history)).toMatchObject([{
    kind: 'correct', id: page, expectedRev: 3, data: { blocks: [block('intro', '后续修改')], basis: [shared] },
  }]);
});

it('rejects a confirmed storage proposal when it covers only part of the inserted group', async () => {
  await expect(undo('partial')).rejects.toThrow('只有完整撤回教材插入组才能移除其来源');
});

it('omits empty basis when later history already cleared the exclusive sources', async () => {
  const [write] = await undo('cleared');
  expect(write).toMatchObject({ kind: 'correct', data: { blocks: [block('intro', '后续修改')] } });
  expect(write).not.toHaveProperty('data.basis');
});

it.each(['gap', 'foreign', 'unbound'] as const)('rejects %s evidence for a group undo', async history => {
  await expect(undo(history)).rejects.toThrow('无法核对后续教材修订的来源依赖');
});

it('refuses to merge away a changed basis without a revision journal', async () => {
  await expect(undo('noJournal')).rejects.toThrow('教材差异的依据已合入后续版本');
});
