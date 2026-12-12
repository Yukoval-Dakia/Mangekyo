import { createCommandHandler, type CommandDefinition, type CommandRequest, type ReadTransaction } from '@mangekyo/kernel';
import { readCurrentSlotOutcome, type Db } from '@mangekyo/kernel/host-api';
import { savePacketTriageCommand } from '@mangekyo/module-content/views/packet-triage';
import { questionVerificationType } from '@mangekyo/module-content/views/question-verification';
import { beforeEach, expect, it, vi } from 'vitest';
import { stableId, studioLearner, studioModule } from '../../core/identity.ts';
import { readCurrentQuestionVerification } from '../iqdb.ts';
import { openPacketTriageService } from '../packet-triage.ts';

vi.mock('@mangekyo/kernel', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel')>(),
  createCommandHandler: vi.fn(),
}));
vi.mock('@mangekyo/kernel/host-api', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel/host-api')>(),
  readCurrentSlotOutcome: vi.fn(),
}));

const packet = { packetId: 'review', title: '复习包', items: [{ id: 'one', stem: '1 + 1' }] };
const id = stableId('packet-triage', packet.packetId);

beforeEach(() => { vi.clearAllMocks(); });

it('keeps packet reads and restores empty and rejects saves without storage', async () => {
  const service = openPacketTriageService();
  expect(service.getPacketTriage(id)).toBeNull();
  await expect(service.restorePacketItem(id, { itemId: 'one' })).resolves.toBeNull();
  await expect(service.triagePacket(packet)).rejects.toMatchObject({ status: 503 });
  expect(createCommandHandler).not.toHaveBeenCalled();
});

it('dispatches both learner edits through the registered content module with storage purpose', async () => {
  const content = await studioModule('content');
  const requests: CommandRequest[] = [];
  const unexpected = async (): Promise<never> => { throw new Error('unexpected proposal'); };
  const dispatch = async (command: CommandRequest) => {
    requests.push(command);
    throw new Error('stop before storage');
  };
  vi.mocked(createCommandHandler).mockReturnValue(Object.assign(dispatch, { propose: unexpected, decideProposal: unexpected }));
  const service = openPacketTriageService({ db: {} as Db });
  await expect(service.triagePacket(packet)).rejects.toThrow('stop before storage');
  await expect(service.restorePacketItem(id, { itemId: 'one' })).rejects.toThrow('stop before storage');
  expect(requests).toHaveLength(2);
  const registered = content.commands.get(savePacketTriageCommand) as CommandDefinition;
  for (const command of requests) {
    expect(registered.schema.parse(command.input)).toEqual(command.input);
    expect(command).toMatchObject({ type: savePacketTriageCommand, actor: 'learner', learner: studioLearner, purpose: 'storage', input: { id } });
  }
  expect(requests[1]!.input).toEqual({ id, itemId: 'one', decision: 'keep' });
  expect(registered.requiredPurpose).toBe('storage');
  expect(createCommandHandler).toHaveBeenCalledTimes(1);
  expect(vi.mocked(createCommandHandler).mock.calls[0]![1].modules[0] === content).toBe(true);
});

it('reads the teaching slot with the registered verification deriver', async () => {
  const content = await studioModule('content');
  const deriver = content.derivers.get('content/question-verification');
  const tx = { learner: studioLearner } as ReadTransaction;
  const slot = { type: questionVerificationType, learner: studioLearner, key: 'q:1:0:4' };
  expect(deriver?.slot).toBe(slot.type);
  await expect(readCurrentQuestionVerification(tx)(slot, { mode: 'following' })).rejects.toThrow('需要当前有效的独立核验');
  expect(readCurrentSlotOutcome).toHaveBeenCalledWith(tx, slot, deriver!.name, 'teaching');
});
