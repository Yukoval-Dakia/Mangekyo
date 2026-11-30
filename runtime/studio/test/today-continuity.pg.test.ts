import { expect, it } from 'vitest';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { commandId, factId } from '../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { stableId, studioLearner } from '../identity.ts';
import { openOrganizer } from '../organizer.ts';
import { loadStudioTestModule } from './modules.ts';

const yesterday = () => new Date(Date.now() - 86_400_000).toISOString();

it.skipIf(!testDatabaseUrl)('empty no-model today starts a builtin pack and yesterday completion resumes', () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, plan] = await Promise.all(['activity', 'plan'].map(loadStudioTestModule));
    const hooks = { onFactsChanged: async () => {} };
    const noModel = async () => true;
    const organizer = openOrganizer(db, activity!, plan!, hooks, undefined, noModel);
    const today = (lastOpenedAt?: string) => organizer.today(new URLSearchParams({
      timeZone: 'UTC',
      ...(lastOpenedAt ? { lastOpenedAt } : {}),
    }));

    const cold = await today();
    const packCandidate = cold.items[0]?.candidate;
    expect(packCandidate?.open).toMatchObject({ kind: 'pack', rev: 1 });
    expect(packCandidate?.id.startsWith('pack/')).toBe(true);

    await organizer.submit({
      id: packCandidate!.open!.id, rev: packCandidate!.open!.rev,
      requestId: 'continuity-pack-attempt', choice: 0, consent: 'teaching',
    });
    const afterPack = await today();
    expect(afterPack.protectedItems[0]?.state).toBe('completed');
    expect(afterPack.protectedItems.some(item =>
      item.id === packCandidate!.id && item.state === 'completed',
    )).toBe(true);

    const handle = createCommandHandler(db, { modules: [activity!, plan!], hooks });
    const send = (type: string, input: unknown, key: string) => handle({
      learner: studioLearner, actor: 'learner', purpose: 'storage', type,
      id: commandId(stableId('today-continuity', key)), input: input as never,
    });
    const paperId = factId(stableId('today-continuity', 'paper'));
    await send('activity.saveWorkbookPaper', {
      id: paperId,
      data: {
        title: '昨天的复习卷', materialId: null, savedAt: new Date().toISOString(),
        questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null }],
      },
    }, 'paper');
    await send('activity.submitWorkbookAttempt', {
      id: factId(stableId('today-continuity', 'attempt')),
      data: { paperId, requestId: 'continuity-attempt', submittedAt: yesterday(), answers: { q1: '2' } },
    }, 'attempt');

    const resumed = await today(yesterday());
    expect(resumed.continuity).toMatchObject({ completedTitle: '昨天的复习卷' });
    expect(resumed.continuity?.nextTitle).toBe(resumed.items[0]?.candidate.title);
  }));
