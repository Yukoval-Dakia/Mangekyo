import { expect, it, vi } from 'vitest';
import type { Db, DbTransaction } from '@mangekyo/kernel/host-api';
import { builtInStudyMethodTemplates } from '@mangekyo/module-content/views/study-method-template';
import type { StudioRouteKit } from '../context.ts';
import {
  executeStudyMethodTool, instantiateStudyMethodForClassroom, studyMethodRoutePack, studyMethodTemplateOwnerId,
} from '../study-method.ts';

type Effect = { label: string; step_key: string; result: unknown; input_digest: string };
const effects: Effect[] = [];
const tx = {
  withLearnerWrite: (write: (tick: string) => unknown) => write('1'),
  insert: async (_table: string, row: Effect & { result: string }) => effects.unshift({ ...row, result: JSON.parse(row.result) }),
} as unknown as DbTransaction;
vi.mock('../identity.ts', async original => ({
  ...await original<typeof import('../identity.ts')>(),
  studioHost: () => ({ lockedTx: (run: (tx: DbTransaction) => Promise<unknown>) => run(tx) }),
}));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  listEffectReceipts: async () => [...effects],
  readEffectReceipt: async (_tx: unknown, key: { stepKey: string; label: string }) =>
    effects.find(e => e.step_key === key.stepKey && e.label === key.label),
}));

it('replays identical saves, rejects conflicting requests and restores the active classroom revision on undo', async () => {
  effects.length = 0;
  type Post = (input: unknown, params: string[], req: { headers: object }) => Promise<unknown>;
  const routes = new Map<string, Post>();
  studyMethodRoutePack({} as Db)({ get: vi.fn(), post: (path: string, run: Post) => routes.set(path, run) } as unknown as StudioRouteKit);
  const post = (input: unknown, suffix = '') => routes.get(`/api/study-method-templates${suffix}`)!(input, [], { headers: {} });
  const template = { ...builtInStudyMethodTemplates[0]!, templateId: 'custom' };
  const initial = await post({ ...template, requestId: 'initial' });
  await expect(post({ template, requestId: 'initial' })).resolves.toEqual(initial);
  await expect(post({ ...template, requestId: 'initial', name: '另一版' })).rejects.toMatchObject({ status: 409 });
  expect(effects).toHaveLength(1);
  const update = { ...template, version: 2, replacesVersion: 1, name: '新版本' };
  await expect(post({ ...update, undoToken: 'undo:method-template:custom:v2:from-v9' })).rejects.toMatchObject({ status: 400 });
  const undoToken = 'undo:method-template:custom:v2:from-v1';
  await expect(post(update)).resolves.toMatchObject({ undoToken });
  const open = (version: number) =>
    instantiateStudyMethodForClassroom(tx, studyMethodTemplateOwnerId, 'custom', version, 'lesson', '2026-12-12T00:00:00Z');
  await expect(open(2)).resolves.toMatchObject({ templateName: update.name });
  const undo = (token: string) => post({ undoToken: token, requestId: 'undo-revision' }, '/undo');
  const restored = await undo(undoToken);
  expect(restored).toMatchObject({ restoredVersion: 1 });
  await expect(undo(undoToken)).resolves.toEqual(restored);
  await expect(undo('undo:method-template:custom:v1')).rejects.toMatchObject({ status: 409 });
  expect(effects).toHaveLength(3);
  await expect(open(2)).resolves.toBeUndefined();
  await expect(open(1)).resolves.toMatchObject({ templateName: template.name });
  await expect(post({ undoToken: 'undo:method-template:custom:v1:create' }, '/undo')).resolves.toMatchObject({ restoredVersion: null });
  await expect(open(1)).resolves.toBeUndefined();
});

it('requires the companion to quote a learner request and reauthorize before each write', async () => {
  effects.length = 0;
  const template = { ...builtInStudyMethodTemplates[0]!, templateId: 'peer_method' };
  const answer = `请保存${template.name}`;
  const authorize = vi.fn(async () => {});
  const sessionId = 'A'.repeat(26);
  const value = { sessionId, answer, parentId: null, caseId: 'companion', model: 'offline', baseUrl: 'local' };
  const save = (confirmedExcerpt: string) => executeStudyMethodTool({ lockedTx: run => run(tx) }, {
    turn: sessionId, step: 1, args: { ...template, confirmedExcerpt }, authorize, readTurn: async () => ({ value }),
  });
  await expect(save(`同意保存${template.name}`)).resolves.toMatchObject({ ok: false });
  expect(effects).toHaveLength(0);
  await expect(save(answer)).resolves.toMatchObject({ ok: true, data: { template: { author: 'co_created' } } });
  authorize.mockRejectedValueOnce(new Error('withdrawn'));
  await expect(save(answer)).rejects.toThrow('withdrawn');
  expect(effects).toHaveLength(1);
});
