import { expect, it, vi } from 'vitest';
import { stableId, type Db, type LoadedModule } from '@mangekyo/kernel/host-api';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { manageMemoryAssertionCommand } from '@mangekyo/module-companion/views/memory-assertion';
import { recallPacket } from '@mangekyo/module-companion/views/recall-packet';
import { claimUndoToken } from '../../core/identity.ts';
import { openMemoryManagement, openTurnMemory } from '../memory-management.ts';

const id = stableId('memory-target');
const db = { snapshot: (_scope: unknown, run: (tx: object) => unknown) => run({}) } as Db;
const write = vi.fn(async (command: { id: string }) => ({
  commandId: command.id, state: 'done', wrote: [{ id, rev: 3 }], proposals: [],
}));
const openClaim = vi.fn();
vi.mock('@mangekyo/kernel', async original => ({ ...await original<object>(), createCommandHandler: () => write }));
vi.mock('@mangekyo/kernel/host-api', async original => ({ ...await original<object>(), listFactsStatus: async () => [{}] }));
vi.mock('../../research/memory-overview.ts', async original => ({
  ...await original<object>(), openClaimFact: () => openClaim(),
}));
vi.mock('@mangekyo/executor-memory-engine/embedding-client', () => ({ embedTextLocal: async () => [1] }));
vi.mock('@mangekyo/executor-memory-engine/link-before-create', () => ({
  evaluateLinkBeforeCreate: async () => ({ decision: 'merge', targetId: id }),
}));

it('validates extracted edits before dispatch, keeps the witness and issues an undo receipt on hide', async () => {
  const { manage } = openMemoryManagement(db, {} as LoadedModule, {} as LoadedModule);
  const ref = { id, rev: 2, accessEpoch: '3' };
  const edit = (action: string, fields = {}) => manage(id, { ...ref, action, requestId: 'memory-' + action, ...fields });
  const text = '字'.repeat(600);
  await expect(edit('toggle_sticky', { sticky: 1 })).rejects.toMatchObject({ status: 400, message: '锁定状态无效。' });
  await expect(edit('correct', { text: text + '字' })).rejects.toMatchObject({ status: 400 });
  await expect(edit('forget', { accessEpoch: '03' })).rejects.toMatchObject({ status: 400 });
  expect(write).not.toHaveBeenCalled();
  expect(await edit('toggle_sticky', { sticky: false })).toMatchObject({ status: 'unlocked' });
  expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ input: { ...ref, action: 'toggle-sticky', sticky: false } }));
  expect(await edit('correct', { text })).toMatchObject({ status: 'corrected' });
  expect(write).toHaveBeenLastCalledWith(expect.objectContaining({
    purpose: 'storage', type: manageMemoryAssertionCommand, input: { ...ref, action: 'correct-extracted', text },
  }));
  const token = claimUndoToken(stableId('learner-understanding-command', id, 'memory-forget'), id);
  expect(await edit('forget')).toMatchObject({ id, rev: 3, memory: { action: 'forget', undo_token: token } });
  expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ input: { ...ref, action: 'hide-for-undo' } }));
});

it('requires full delivery and current authorization for explicit edits, but drops unavailable suggested links', async () => {
  const answer = '请用短句';
  const authorize = vi.fn(async () => {});
  const memory = openTurnMemory({
    db, answer, turn: stableId('turn'), source: { rev: 1, accessEpoch: '0' }, authorize, retrieve: vi.fn(),
  });
  const value = { id, rev: 2 };
  const sent = [{ ...value, type: claimType, epoch: '3' }];
  const packet = recallPacket('management', ['claims'], new Map([['claims', [{ value, sent }]]]), 2048, stableId);
  memory.offerManagement(1, { ...packet, sentPreferences: [] });
  const output = packet.context;
  const split = output.indexOf(id) + 1;
  const args = { category: 'directive', kind: 'preference', quote_excerpt: answer };
  const update = () => memory.execute('save_belief', { ...args, action: 'update', supersedes: id }, 2);
  memory.onDelivered({ step: 1, output, start: 0, end: split });
  expect(JSON.parse(await update())).toMatchObject({ code: 'invalid_memory' });
  expect(authorize).not.toHaveBeenCalled();
  memory.onDelivered({ step: 1, output, start: split, end: output.length });
  authorize.mockRejectedValueOnce(new Error('revoked'));
  await expect(update()).rejects.toThrow('revoked');
  expect(openClaim).not.toHaveBeenCalled();
  openClaim.mockResolvedValueOnce({ ref: { id, rev: 2 }, accessEpoch: '4' });
  expect(JSON.parse(await update())).toMatchObject({ code: 'invalid_memory', message: '目标记忆已变化。' });
  expect(memory.hasPending()).toBe(false);
  openClaim.mockRejectedValueOnce(new Error('unavailable'));
  const result = await memory.execute('save_belief', { ...args, action: 'remember' }, 3);
  expect(JSON.parse(result)).toMatchObject({ status: 'pending', action: 'remember' });
  expect(openClaim).toHaveBeenCalledTimes(2);
});
