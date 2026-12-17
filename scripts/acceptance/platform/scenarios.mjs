import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { deletionWatermark, isExternalSourceUnconfirmed, storeSettledValue } from '../../../kernel/src/host-api.ts';
import { externalLearningReader, externalSelectionWitness } from '../../../modules/capture/views/external-selection.ts';
import { prepareExternalIngest } from '../../../modules/capture/views/external-source.ts';
import { captureSourceCommand } from '../../../modules/capture/views/source.ts';
import { studioHost, studioLearner } from '../../../runtime/host/core/identity.ts';
import { openStudioExternalSourceHost } from '../../../runtime/host/core/external-source-host.ts';
import { studioTestCommands } from '../../../runtime/host/companion/test/modules.ts';
import { openWorkbook } from '../../../runtime/host/classroom-workbook/workbook.ts';
import { asOf, id, scope, seed } from './profile.mjs';

export async function seedHistory(db, modules) {
  const { send, sendAs } = studioTestCommands(db, modules, seed + '-history', 'storage');
  await send('companion.setMemoryHold', 'hold', { target: id('concept', 39), held: true });
  await send('content.setQuestionTeaching', 'revoke', { id: id('q', 3), expectedRev: 1, allowed: false });
  const paperId = id('history-paper');
  const workbook = openWorkbook(db, modules[0]);
  const itemId = 'q1';
  const early = '2026-12-10T03:00:00.000Z';
  const submit = key => send('activity.submitWorkbookAttempt', key, {
    id: id(key), data: { paperId, requestId: id(key), submittedAt: new Date().toISOString(), answers: { q1: '1' } },
  });
  mock.timers.setTime(Date.parse(early));
  try {
    await send('activity.saveWorkbookPaper', 'history', {
      id: paperId, data: {
        title: 'P0', materialId: null, savedAt: early, questions: [{
          id: itemId, kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [id('concept', 2)],
        }],
      },
    });
    const display = { paper: { id: paperId, rev: 1 }, kind: 'question', items: [itemId] };
    const { permit } = await workbook.recordPresentation(paperId, { ...display, phase: 'permit' });
    await workbook.recordPresentation(paperId, { ...display, phase: 'displayed', permit });
    await submit('first');
  } finally {
    mock.timers.setTime(Date.parse(asOf));
  }
  for (let n = 0; n < 20; n++) {
    await sendAs('activity.saveWorkspaceEntry', 'rev' + n, {
      id: id('history'), ...(n ? { expectedRev: n } : {}), purpose: 'storage', basis: [],
      entry: { kind: 'page', title: 'P0', body: String(n), tags: [], links: [] },
    }, 'companion');
  }
  await submit('next');
  await workbook.correct(paperId, id('first'), {
    itemId, attemptRev: 1, answer: '2', note: 'P0',
  }, await studioHost(db).snapshot(deletionWatermark));
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    for (let i = 0; i < 64; i++) {
      const key = id('dependent', i);
      const inputs = [id('q', 0), id('check', i)].map(id => ({
        kind: 'fact', id, rev: 1, mode: 'following', accessEpoch: '0',
      }));
      await storeSettledValue(tx, tick, {
        kind: 'publish', key, id: key, previous: null, slotType: 'p0.fixture', deriver: seed,
        scope: {}, value: { index: i }, manifest: { version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick, inputs },
      }, { async onSlotChanged() {} });
    }
  }));
}

export async function seedExternal(db, modules) {
  const external = openStudioExternalSourceHost(db, modules[3]);
  const connectorId = 'notion';
  const root = { kind: 'page', id: '11111111-1111-1111-1111-111111111111' };
  const reader = { id: externalLearningReader.id, purpose: 'learning' };
  const selection = {
    learner: studioLearner, id: 'synthetic-selection', connectorId, root, active: true, selectionEpoch: '1',
    preset: 'learning', recipients: [reader],
    continuity: [{ id: studioLearner, purpose: 'storage', sinceEpoch: '1' }, { ...reader, sinceEpoch: '1' }],
  };
  await external.mutate(connectorId, 'grant', {
    requestId: id('grant-external'), deletionWatermark: '0', selectionId: selection.id, expectedEpoch: '0',
    root, preset: selection.preset, recipients: selection.recipients,
  });
  const ingest = await prepareExternalIngest(selection, {
    root, dispatch: externalSelectionWitness(selection), resourceId: root.id, title: 'P0', lastEditedTime: asOf,
    blocks: [{ id: '22222222-2222-2222-2222-222222222222', parentId: null, text: 'P0', body: { type: 'paragraph', data: {} } }],
  }, asOf, connectorId);
  await studioTestCommands(db, modules, seed + '-external', 'storage').send(captureSourceCommand, 'ingest', ingest);
  return ingest.id;
}

// Stub only the remote answer. Both snapshots, selection validation and the learner lock remain real.
export function remoteBoundary(db, capture, syntheticSource) {
  const external = openStudioExternalSourceHost(db, capture);
  const overrides = [];
  let outcome = syntheticSource ? 'authorized' : 'unconfirmed';
  let calls = 0;
  for (const connector of external.registry.list()) {
    if (!connector.confirmResourceAccess) continue;
    overrides.push(mock.method(connector, 'confirmResourceAccess', async ({ authorize }) => {
      await authorize();
      calls++;
      return outcome;
    }));
  }
  async function verify(sourceId) {
    const read = () => external.guard.readScope(studioLearner, { readOnly: true }).read(async (tx, check) => {
      const source = await studioHost(db).read(tx, 'storage').fact(sourceId, { mode: 'following' });
      await check(source);
    });
    const before = calls;
    if (syntheticSource) await read();
    outcome = 'unconfirmed';
    try {
      await assert.rejects(read(), isExternalSourceUnconfirmed);
      assert(calls > before);
      return { confirmed: Boolean(syntheticSource), unconfirmedBlocked: true, checks: calls - before };
    } finally {
      if (syntheticSource) outcome = 'authorized';
    }
  }
  return { verify, stop: () => overrides.forEach(fn => fn.mock.restore()) };
}
