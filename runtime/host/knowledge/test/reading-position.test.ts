import { expect, it } from 'vitest';
import { commandId, factId, readLearnerClock, undoCommand, type Db } from '@mangekyo/kernel/host-api';
import { projectGraphMastery } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import { readingPositionId } from '@mangekyo/module-content/views/reading-position';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { openIntakeLifecycle } from '../../core/intake-lifecycle.ts';
import { readMasterySnapshot } from '../graph-mastery-read.ts';
import { masteryEvaluator } from '../mastery-evaluator.ts';
import { createReadingPositionRoutePack } from '../reading-position.ts';

const id = (key: string) => factId(stableId('man169', key));
const material = { title: '位移讲义', text: '第一段。\n\n第二段。\n\n第三段。' };
const path = (key: string) => `/api/materials/${id(key)}/reading-position`;
const anchor = (key: string, n: number) => `${id(key)}-p0${n}`;
const savedAt = (n: number) => `2026-12-10T09:00:0${n}.000Z`;
const payload = (key: string, n: number) => ({
  paragraphAnchor: anchor(key, n), requestId: `man169-${key}-pos-${n}`, updatedAt: savedAt(n),
});

it('guards reading positions, keeps one live value, and erases its payload with the source', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('material'), 'activity.textMaterial', material, ['storage', 'teaching']);
      const temporary = { ...material, kind: 'text', purposePreset: 'ephemeral_24h' };
      await seedStudioFact(tx, tick, id('ephemeral'), 'capture.source', temporary, ['storage']);
    }));
    const [companion] = await loadStudioTestModules('companion');
    const care = openCarePause(db, companion);
    const http = await startStudioHttp(db, { routePacks: [createReadingPositionRoutePack(db)] });
    const api = studioJsonApi<{ undo_token?: string }>(http.origin, { strict: true });
    try {
      const empty = { position: null, canSave: true };
      expect((await api('GET', path('material'))).body).toEqual(empty);
      expect((await api('GET', path('ephemeral'))).body).toEqual({ position: null, canSave: false });
      const beforeEphemeral = await host.snapshot(readLearnerClock);
      expect((await api('POST', path('ephemeral'), payload('ephemeral', 1))).body).toEqual({ saved: false });
      expect(await host.snapshot(readLearnerClock)).toBe(beforeEphemeral);
      await care.pause('man169-pause');
      const beforePause = await host.snapshot(readLearnerClock);
      expect((await api('POST', path('material'), payload('material', 1))).body).toEqual({ saved: false });
      expect(await host.snapshot(readLearnerClock)).toBe(beforePause);
      expect((await api('GET', path('material'))).body).toEqual({ position: null, canSave: false });
      await care.resume();
      expect((await api('GET', path('material'))).body).toEqual(empty);

      const first = await api('POST', path('material'), payload('material', 1));
      expect(first.body).toEqual({ saved: true, undo_token: expect.any(String) });
      await undoCommand(db, {
        learner: studioLearner, actor: 'learner', commandId: commandId(first.body.undo_token!), requestId: 'man169-unmark',
      });
      expect((await api('GET', path('material'))).body).toEqual(empty);

      expect((await api('POST', path('material'), payload('material', 2))).body).toMatchObject({ saved: true });
      expect((await api('POST', path('material'), payload('material', 3))).body).toMatchObject({ saved: true });
      expect((await api('POST', path('material'), payload('material', 2))).body).toEqual({ saved: false });
      expect((await api('GET', path('material'))).body).toEqual({
        canSave: true, position: { sourceId: id('material'), paragraphAnchor: anchor('material', 3), updatedAt: savedAt(3) },
      });
      const bookmarkId = readingPositionId(id('material'));
      const facts = await db.query('SELECT id, sticky, to_json(purpose) AS purpose FROM facts WHERE type=$1', ['content.readingPosition']);
      expect(facts.rows).toEqual([{ id: bookmarkId, sticky: false, purpose: ['storage'] }]);

      await mutateFactAccess(db, id('material'), { purpose: ['teaching'] });
      expect(await api('GET', path('material'))).toMatchObject({ status: 404 });
      expect(await api('POST', path('material'), payload('material', 4))).toMatchObject({ status: 404 });
      await mutateFactAccess(db, id('material'), { purpose: ['storage'] });
      await openIntakeLifecycle(db, async () => {}).erase(id('material'), {
        requestId: 'man169-erase', expectedRev: 1, confirmation: 'permanently-delete-original',
      });
      expect(await api('GET', path('material'))).toMatchObject({ status: 404 });
      expect(await api('POST', path('material'), payload('material', 4))).toMatchObject({ status: 404 });
      await expect(host.snapshot(tx => storageRead(tx).fact(bookmarkId, { mode: 'following' }))).rejects.toThrow();
      expect((await db.query('SELECT id FROM commands WHERE type=$1', ['content.saveReadingPosition'])).rows).toEqual([]);
    } finally {
      await http.close();
    }
  }, { postgres: false });
});

async function seedLearningEvidence(db: Db) {
  const [activity] = await loadStudioTestModules('activity');
  const { send } = studioTestCommands(db, [activity], 'man169-evidence', 'storage');
  const host = studioHost(db);
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id('material'), 'activity.textMaterial', material, ['storage', 'teaching']);
    const concept = { kind: 'concept', title: '位移', blocks: [] };
    await seedStudioFact(tx, tick, id('concept'), 'content.asset', concept, ['storage', 'teaching']);
  }));
  const paperId = id('paper');
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId,
    data: {
      title: '计算位移', savedAt: savedAt(1),
      questions: [{ id: 'q1', kind: 'exact', prompt: '位移是多少？', answers: ['2'], conceptIds: [id('concept')] }],
    },
  });
  await send('activity.setWorkspaceTeaching', 'grant-paper', { id: paperId, expectedRev: 1, enabled: true });
  await displayPaperItems(openWorkbook(db, activity), paperId, 2, ['q1']);
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: id('attempt'), data: { paperId, requestId: 'man169-attempt', submittedAt: savedAt(2), answers: { q1: '2' } },
  });
  await send('activity.setWorkspaceTeaching', 'grant-attempt', { id: id('attempt'), expectedRev: 1, enabled: true });
}

it('keeps the cognition@6.1 wire input and mastery projection byte-identical at the same evidence cutoff', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await seedLearningEvidence(db);
    const python = createPythonDeriverHost();
    const host = studioHost(db);
    // Keep the evidence cutoff and wall clock fixed while comparing raw Python input bytes.
    const clockWatermark = await host.snapshot(readLearnerClock);
    const project = () => host.snapshot(async tx => {
      const asOf = '2026-12-11T00:00:00.000Z';
      const { read, graph } = await readMasterySnapshot(tx, 'teaching', async () => {}, asOf);
      const inputs: string[] = [];
      const evaluator = masteryEvaluator('graph', {
        derive(method, input) {
          expect(method).toBe('learner/cognition@6.1');
          inputs.push(JSON.stringify(input));
          return python.derive(method, input);
        },
      }, async refs => {
        for (const ref of refs) await read.reopen(ref);
        return refs;
      });
      const { mastery } = await projectGraphMastery({
        tx, read, links: graph.questionConceptLinks, isUnavailable: () => false, concepts: [id('concept')],
        scope: { learner: studioLearner, purpose: 'teaching', recipientId: studioLearner, asOf, clockWatermark },
      }, evaluator);
      expect(inputs).toHaveLength(1);
      expect(mastery.get(id('concept'))?.independentCount).toBeGreaterThan(0);
      return { inputs, mastery: JSON.stringify([...mastery]) };
    });
    const http = await startStudioHttp(db, { routePacks: [createReadingPositionRoutePack(db)] });
    try {
      const before = await project();
      const write = await studioJsonApi(http.origin)('POST', path('material'), payload('material', 2));
      expect(write.body).toMatchObject({ saved: true });
      expect(await project()).toEqual(before);
    } finally {
      await http.close();
      await python.close();
    }
  }, { postgres: false });
});
