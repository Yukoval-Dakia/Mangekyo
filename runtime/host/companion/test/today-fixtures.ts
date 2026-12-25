import { expect, vi } from 'vitest';
import type { Db } from '@mangekyo/kernel/host-api';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { vocabDeckChunkId, vocabDeckChunkType, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { openIntake } from '../../core/intake.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openMemorize } from '../../classroom-workbook/memorize.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { hooks, numericQ, seedStudio } from './companion-test-helpers.ts';
import { stableId } from '../../core/identity.ts';

export async function man407Harness(db: Db) {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  let date = '2027-01-05';
  const now = () => date + 'T12:00:00.000Z';
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, now);
  const { send } = studioTestCommands(db, [activity], 'man379', 'storage');
  const config = openStudioTestConfig('man407-', {}, { intake: true });
  const intake = openIntake(db, ...await loadStudioTestModules('capture', 'content'));
  const { origin, close } = await startStudioHttp(db, { organizer, intake, workbook: openWorkbook(db, activity) });
  const api = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(origin);
  const today = async () => {
    const res = await api('GET', '/api/today?timeZone=UTC');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const scope = ['物理', '化学', '生物'], materialId = stableId('intake-material', 'man407-first');
  const seal = async (requestId: string, hour: string, paper = false, examReturnedAt?: string) => {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2027-01-05T' + hour + ':00:00.000Z');
    try {
      const body = uploadForm({
        requestId: 'man407-' + requestId, title: '【考后封存】期末卷', purposePreset: 'save_only',
        deletionWatermark: (await intake.lifecycle.state()).watermark,
        intent: paper ? 'exam-return' : undefined, examReturnedAt,
      }, [{ filename: 'exam.txt', mediaType: 'text/plain', content: requestId }]);
      const res = await fetch(origin + '/api/intake', { method: 'POST', body });
      expect(res.status).toBe(201);
      const receipt = await res.json() as { id: string; teaching: boolean; examReturn?: true };
      expect(receipt.teaching).toBe(false);
      expect(receipt.examReturn).toBe(paper || undefined);
      return receipt.id;
    } finally { vi.useRealTimers(); }
  };
  const share = (id: string, enabled = true) =>
    send('activity.setWorkspaceTeaching', id + enabled, { id, expectedRev: enabled ? 1 : 2, enabled });
  const submit = async (name: string, answers: Record<string, string>, sourceId: string | null = materialId) => {
    const paperId = stableId('paper', name), id = stableId('attempt', name);
    const at = sourceId ? '2027-01-05T12:00:00.000Z' : '2027-01-02T09:00:00.000Z';
    const questions = Object.keys(answers).map(key => ({
      ...(key === 'pending'
        ? { kind: 'rubric', prompt: '说明理由', rubric: '解释', rubricVersion: workbookRubricVersion, explanation: null }
        : numericQ),
      id: key, conceptIds: (key === 'mixed' ? ['a', 'b'] : [key === 'b' ? 'b' : 'a']).map(k => stableId('concept', k)),
    }));
    await send('activity.saveWorkbookPaper', name, { id: paperId, data: { title: name, materialId: sourceId, savedAt: at, questions } });
    await share(paperId);
    await send('activity.submitWorkbookAttempt', name + '-attempt', { id, data: { paperId, requestId: name, submittedAt: at, answers } });
    await share(id);
    return id;
  };
  const enable = (id: string) => api('POST', '/api/materials/' + id + '/enable-learning', {
    expectedRev: 1, expectedMaterialRev: 1, teachingConfirmed: true, unsealConfirmed: true, backgroundResearch: false,
  });
  await organizer.rule({ requestId: 'exam-379', expectedRev: null, data: { kind: 'exam', date: '2027-01-04', title: '期末', scope, weights: [] } });
  await seedStudio(db, async seed => {
    for (const [key, subject] of [['a', 'physics'], ['b', '化学']] as const)
      await seed(stableId('concept', key), 'activity.workspaceEntry',
        { kind: 'concept', title: key, body: key, basis: [], tags: ['学科：' + subject], links: [] }, ['storage', 'teaching']);
    await seed(stableId('policy'), 'plan.triagePolicy', { entries: [{ scopeId: '化学', tier: 'parked' }] }, ['storage']);
  });
  return {
    api, today, organizer, send, scope, materialId, now, origin, seal, share, submit, enable, intake, activity,
    setDate: (next: string) => { date = next; },
    close: async () => { await close(); config.close(); },
  };
}

export async function man446Setup(db: Db) {
  const [activity, plan, capture, content] = await loadStudioTestModules('activity', 'plan', 'capture', 'content');
  const organizer = openOrganizer(db, activity, plan, hooks);
  const config = openStudioTestConfig('man446-', {}, { intake: true });
  const intake = openIntake(db, capture, content);
  const { origin, close } = await startStudioHttp(
    db, { organizer, intake, routePacks: [openMemorize(db, hooks).routes] });
  return {
    activity, plan, capture, content, organizer, intake, origin,
    deckId: stableId('deck'), hold: stableId('hold'), grant: ['storage', 'teaching'],
    words: ['red', 'blue', 'green', 'black', 'white', 'pink', 'yellow', 'purple', 'silver', 'bronze'],
    mark: stableId('mark'), cue: stableId('cue'), questionMark: stableId('question-mark'),
    close: async () => { await close(); config.close(); },
  };
}

export async function man485Setup(db: Db) {
  const deckId = stableId('man485-deck');
  const entries = [{ head: 'alpha', lang: 'en', gloss: '甲', mediaKeys: [], tags: [] }];
  await seedStudio(db, async seed => {
    await seed(deckId, vocabDeckType, { title: 'MAN-485', lang: 'en', enabled: true,
      entryCount: 1, mediaCount: 0, mediaManifest: [],
      importedAt: new Date(Date.now() - 86_400_000).toISOString() }, ['storage']);
    await seed(vocabDeckChunkId(deckId, 0), vocabDeckChunkType, { deckId, entries, index: 0 }, ['storage']);
  });
  const { origin, close } = await startStudioHttp(db, { routePacks: [openMemorize(db, hooks).routes] });
  return { deckId, entries, origin, close };
}
