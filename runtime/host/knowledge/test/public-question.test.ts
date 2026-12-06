import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { derivationId, factId, learnerId, type FactId, type FactSnapshot, type Json, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import type { Db } from '../../../../kernel/src/host-api.ts';
import { freezeWorkbookBank, readFrozenWorkbookBank } from '../../../../modules/activity/workbook-bank.ts';
import { workbookPaper, workbookQuestionView } from '../../../../modules/activity/views/workbook-values.ts';
import { questionStateId, questionStateType, questionVerificationMethodVersion } from '../../../../modules/content/views/question-state.ts';
import { readQuestionImage } from '../routes.ts';
import { projectQuestionBankStructure } from '../iqdb.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const child = factId('01KFS4AAA00000000000000001'), parent = factId('01KFS4AAA00000000000000002');
const photo = factId('01KFS4AAA00000000000000003'), paperId = factId('01KFS4AAA00000000000000004');
const rev = 1 as Revision, epoch = '5' as Tick;
const fact = (id: FactId, type: string, value: Json): FactSnapshot => ({
  ref: { id, rev, learner }, accessEpoch: epoch, purpose: ['teaching'], type, value,
});
const facts = new Map<FactId, FactSnapshot>();
const read: ReadContext = {
  async fact<Value>(id: FactId, options: Parameters<ReadContext['fact']>[1]) {
    const snapshot = facts.get(id);
    if (!snapshot || (options.mode === 'pinned' && options.rev !== snapshot.ref.rev)) throw new Error('missing revision');
    return snapshot as FactSnapshot<Value>;
  },
  async slot<Value>(slot: Parameters<ReadContext['slot']>[0]) {
    const value = {
      status: 'ready', solutions: ['SECRET'],
      basis: { id: child, rev, accessEpoch: epoch, recheck: 0, methodVersion: questionVerificationMethodVersion },
      executions: ['1', '2', '3', '4'].map(hex => ({
        kind: 'local_wasm', moduleDigest: hex.repeat(64), executableDigest: hex.repeat(64), feeMicroUsd: 0,
      })),
    } as Value;
    return { slot, id: derivationId(child), outcome: { kind: 'value', value } };
  },
  async range() { throw new Error('unexpected range'); },
};
const tx = { learner, query: async () => ({ rows: [], rowCount: 0 }) };
const readPage = vi.fn();
vi.mock('../../../../kernel/src/host-api.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../kernel/src/host-api.ts')>(), createCommandReadContext: () => read,
}));
vi.mock('../../core/identity.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../core/identity.ts')>(),
  studioHost: () => ({ snapshot: (open: (tx: object) => unknown) => open(tx) }),
}));
vi.mock('../../core/intake-lifecycle.ts', () => ({ openIntakeObjects: () => ({ readPage }) }));

it('previews and freezes only public parent and child blocks, and rechecks the crop when serving it', async () => {
  // Two pixels on one page. Only the left pixel belongs to the question.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNg+M/wn4EBAAf/Af8JElnAAAAAAElFTkSuQmCC', 'base64');
  const original = { mediaType: 'image/png', size: png.length, sha256: createHash('sha256').update(png).digest('hex') };
  readPage.mockResolvedValue(png);
  const region = (layer: string, bbox: number[]) => ({ id: layer, parentId: null,
    body: { kind: 'capture', layer, status: 'known', text: layer, crop_ref: { original: 0, page: 1, bbox } } });
  const source = (right: number) => fact(photo, 'capture.source', {
    kind: 'photo', retentionPolicy: 'retained', originals: [{ ...original, name: 'page.png', blobRef: photo }],
    unit: { kind: 'capture', title: '原题', blocks: [region('prompt', [0, 0, right, 1]), region('reference-answer', [0.5, 0, 1, 1])] },
  });
  facts.set(photo, source(0.5));
  const common = { kind: 'question', title: '读图', promptBlockId: 'prompt' };
  const prompt = { id: 'prompt', parentId: null, body: { kind: 'text', text: '读图' } };
  const secret = { id: 'solution', parentId: null, body: { kind: 'text', text: 'SECRET' } };
  const ref = (id: FactId, type: string) => ({ fact: { id, rev, learner }, type, anchor: { kind: 'block', blockId: 'prompt' } });
  facts.set(parent, fact(parent, 'content.asset', { ...common, basis: [{ id: photo, rev, epoch, type: 'capture.source' }],
    blocks: [prompt, secret, { id: 'diagram', parentId: 'prompt', body: { kind: 'image', alt: '题图', source: ref(photo, 'capture.source') } }],
  }));
  const choice = { kind: 'selection', id: 'pick', label: '选点', layout: 'beats', items: [{ id: 'green', label: '绿' }], tail: '' };
  const view = { version: 1, fallback: '读图', title: 'SECRET', sections: [{ title: 'SECRET', nodes: [
    { ...choice, selected: [] }, { kind: 'action', id: 'submit', intent: 'submit', inputs: ['pick'], label: 'SECRET' },
  ] }] };
  facts.set(child, fact(child, 'content.asset', { ...common, basis: [{ id: parent, rev, epoch, type: 'content.asset' }],
    blocks: [prompt, secret, { id: 'shared', parentId: null, body: { kind: 'sharedMaterial', source: ref(parent, 'content.asset') } },
      { id: 'eq', parentId: 'prompt', body: { kind: 'formula', latex: 'x^2' } },
      { id: 'ui', parentId: null, body: { kind: 'interaction', view } }],
    response_schema: [{ slotId: 'pick', schemaVersion: '1', fields: [{ kind: 'structured', path: '' }] }],
    assessment_contract: [{ criterionId: 'color', inputs: [{ slotId: 'pick', path: '' }], maximum: 1, missingEvidence: 'insufficient-evidence',
      evaluator: { id: 'frozen-value-match', version: '1' }, parameters: { value: { kind: 'selection', ids: ['green'] } } }],
  }));
  const stateId = await questionStateId(child);
  facts.set(stateId, fact(stateId, questionStateType, { questionId: child, restrictions: [], last: null, recheck: 0 }));
  const entries = [parent, child].map(id => ({ id, rev, title: '读图', prompt: '读图', status: 'release_ready', teachingAuthorized: true }));
  const preview = await projectQuestionBankStructure(tx as Parameters<typeof projectQuestionBankStructure>[0], entries);
  const image = { kind: 'image', id: 'diagram', alt: '题图', question: { id: parent, rev } };
  const formula = { kind: 'formula', id: 'eq', latex: 'x^2' };
  const interaction = { controls: [choice] };
  expect(preview.rows[0]?.structure).toMatchObject({ blocks: [image], parts: [{ blocks: [formula, { view: interaction }] }] });
  const draft = { title: '读图', questions: [{ sourceQuestionRef: { id: child, rev } }] };
  const freeze = () => freezeWorkbookBank(read, paperId, draft, '2026-12-05T00:00:00.000Z');
  const paper = workbookPaper(JSON.parse(JSON.stringify(await freeze())));
  const issued = workbookQuestionView(paper.questions[0]!, paper.assessmentRelease);
  expect(issued).toMatchObject({ blocks: [formula], interaction, sharedMaterials: [{ blocks: [image] }] });
  expect(JSON.stringify([preview.rows, issued])).not.toMatch(/SECRET|blobRef|sha256|crop_ref|selected/);

  const linked = facts.get(child)!;
  const data = linked.value as { blocks: { id: string }[] };
  facts.set(child, fact(child, 'content.asset', { ...data, basis: [], blocks: data.blocks.filter(b => b.id !== 'shared') }));
  const edge = factId('01KFS4AAA00000000000000005');
  const use = (id: FactId) => ({ id, rev, accessEpoch: epoch });
  facts.set(edge, fact(edge, 'content.knowledgeEdge', { kind: 'part_of', scope: 'question-part:1',
    from: { kind: 'question', sourceUse: use(child) }, to: { kind: 'question', sourceUse: use(parent) }, sourceUses: [use(child), use(parent)] }));
  const byEdge = await freezeWorkbookBank(read, paperId, { ...draft, partEdges: { [`${child}:${rev}`]: edge } }, paper.savedAt);
  expect(workbookQuestionView(byEdge.questions[0]!, byEdge.assessmentRelease)).toMatchObject({ sharedMaterials: [{ blocks: [image] }] });
  facts.set(edge, { ...facts.get(edge)!, purpose: ['storage'] });
  await expect(readFrozenWorkbookBank(read, byEdge)).rejects.toThrow();
  facts.set(child, linked);

  const serve = () => readQuestionImage({} as Db, parent, rev, 'diagram');
  const crop = await serve();
  expect(crop?.readUInt32BE(16)).toBe(1);
  expect(readPage).toHaveBeenCalledWith(photo, 1, original);
  for (const right of [0.75, 1]) {
    facts.set(photo, source(right));
    expect(await serve()).toBeUndefined();
    await expect(freeze()).rejects.toThrow();
  }
  facts.set(photo, { ...source(0.5), purpose: ['storage'] });
  await expect(serve()).rejects.toThrow();
  await expect(readFrozenWorkbookBank(read, paper)).rejects.toThrow();
  expect(readPage).toHaveBeenCalledTimes(1);
});
