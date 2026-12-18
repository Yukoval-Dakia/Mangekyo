import { expect, it, vi } from 'vitest';
import { createTurnWitnessLedger } from './turn-witness.ts';
import { checkQuotations, recalledEvidence } from './recall-evidence.ts';

it('MAN-568 a linked method name may be quoted but earns no step credit even if the step contains it', () => {
  const w = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 2, epoch: '3', type: 'learner.playbook' };
  const evidence = recalledEvidence('turn'), message = '「Pair terms」[[cite:' + w.id + ']]';
  const source = new Map([[w.id, ['Match each pair once.']]]);
  expect(checkQuotations(message, source, new Map([[w.id, 'Pair terms']])).inaccurate.size).toBe(0);
  expect(checkQuotations(message, source, new Map([['other', 'Pair terms']])).inaccurate.has(w.id)).toBe(true);
  evidence.deliver(w, ['Pair terms by sign.'], 'Pair terms');
  expect(evidence.settle(message, [w])[0]?.quotation).toBeUndefined();
  expect(evidence.settle(message.replace('terms', 'terms by sign.'), [w])[0]?.quotation?.text).toBe('Pair terms by sign.');
});

it('MAN-203 only a complete admitted packet in this request counts after checkpoint and compaction', () => {
  const root = { id: 'target', rev: 2, epoch: '3', type: 'activity.workspaceEntry' };
  const sibling = { ...root, id: 'other' };
  const bundle = { intent: 'tutoring', data: { keypoints: [{ keypoints: [
    { lane: 'soft', factRef: root, text: 'primary' }, { lane: 'hard', factRef: sibling, text: 'secondary' },
  ] }] } };
  const open = () => createTurnWitnessLedger({
    slotType: 'turn', toInput: () => { throw Error('unexpected input'); }, proofKey: w => w.id, canonicalKey: JSON.stringify,
  });
  const first = open();
  first.trackMemory({ context: JSON.stringify(bundle), receipt: { digest: 'page', basis: [], sent: [root, sibling] } });
  const resumed = open();
  resumed.restoreMemoryReads(JSON.parse(JSON.stringify(first.memoryReads())));
  resumed.trackContext({ digest: 'first', refs: [], fragments: [], recalledIds: [] });
  const content = JSON.stringify({ ok: true, data: bundle });
  const tool = { role: 'tool' as const, tool_call_id: 'context', content };
  const request = {
    purpose: 'teaching', providerId: 'local', protocol: 'openai', workspaceRevision: '1',
    step: { index: 2, provider: 'local', model: 'test', requestDigest: 'second' },
  };
  const expose = vi.fn();
  expect(resumed.prepareMemorySend([tool, tool])).toEqual({
    excerpts: new Map([[root.id, ['primary']]]), uses: new Map(), titles: new Map(),
  });
  expect(resumed.buildMemorySend(request)?.fragments).toEqual([root, sibling]);
  resumed.exposeDeliveredRead(content, expose);
  expect(expose.mock.calls).toEqual([[root, ['primary']]]);
  for (const window of [[], [{ ...tool, content: content.slice(0, -3) }], [{ ...tool, is_error: true }],
    [{ ...tool, content: content.replace('target', 'substitute') }]]) {
    expect(resumed.prepareMemorySend(window)).toBeUndefined();
    expect(resumed.buildMemorySend(request)?.fragments).toEqual([]);
    resumed.exposeDeliveredRead(content, expose);
  }
  expect(expose).toHaveBeenCalledTimes(1);
});
