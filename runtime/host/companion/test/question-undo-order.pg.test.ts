import { expect } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { readQuestionState } from '@mangekyo/module-content/views/question-state';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { storageRead, stableId, studioHost } from '../../core/identity.ts';
import { simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

studioPgTest('MAN-212 题目修订撤回按处置出生时间判断，后续处置仍拦截', async db => {
  const modules = await loadStudioTestModules('activity', 'content', 'capture', 'plan');
  const { sendAs, send } = studioTestCommands(db, modules, 'question-undo-order', 'storage');
  const access = openWorkspaceAccess(db, ...modules);
  const createScenario = async (name: string) => {
    const id = factId(stableId('question-undo-order', name));
    await sendAs('content.saveQuestion', name + ':create', {
      id, asset: simpleQuestionAsset(name + '·原题'), purpose: 'storage',
    }, 'companion');
    await send('content.disposeQuestion', name + ':stop-before', {
      id, expectedRev: 1, stateRev: 1,
      disposition: { action: 'stop', scope: 'all', reason: '暂时停用。' },
    });
    await send('content.disposeQuestion', name + ':resume', {
      id, expectedRev: 1, stateRev: 2,
      disposition: { action: 'resume', scope: 'all', reason: '恢复使用。' },
    });
    const revision = await sendAs('content.saveQuestion', name + ':revise', {
      id, expectedRev: 1, patch: { title: name + '·修订' }, basis: [],
    }, 'companion');
    return { id, token: revision.commandId };
  };

  const before = await createScenario('先前处置');
  const restored = await access.undoQuestion(before.id, {
    confirmed: true, expectedRev: 2, undo_token: before.token,
  }, '0');
  expect(restored).toEqual({ status: 'reverted', ref: { id: before.id, rev: 3 } });
  await studioHost(db).snapshot(async tx => {
    const read = storageRead(tx);
    expect(await read.fact(before.id, { mode: 'following' })).toMatchObject({
      ref: { rev: 3 }, value: { title: '先前处置·原题' },
    });
    expect(await readQuestionState(read, before.id)).toMatchObject({
      snapshot: { ref: { rev: 3 } }, state: { restrictions: [] },
    });
  });

  const after = await createScenario('后续处置');
  await send('content.disposeQuestion', 'after:stop', {
    id: after.id, expectedRev: 2, stateRev: 3,
    disposition: { action: 'stop', scope: 'all', reason: '再次停用。' },
  });
  await expect(access.undoQuestion(after.id, {
    confirmed: true, expectedRev: 2, undo_token: after.token,
  }, '0')).rejects.toMatchObject({ status: 409 });
});
