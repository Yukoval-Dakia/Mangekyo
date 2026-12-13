import { expect, it } from 'vitest';
import { createAgentCheckpointStore } from '@mangekyo/kernel/host-api';
import { acknowledgeStartedWork, relayPending } from '../../../../kernel/src/work/index.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { mockChat, model, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { first45Histories } from '@mangekyo/teaching';
import { sourceId, studioLearner } from '../../core/identity.ts';
import { currentPrompt, respondToInteraction } from '../interactions.ts';
import { getSession, openStudio } from '../sessions.ts';
import { authorizeInteraction, prepareSessionEvents } from '../stream.ts';
import { teach } from '../teach.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { loadStudioTestModules } from './modules.ts';

it('MAN-301 首日摸底读取授权旧作，暂停后按同一工具调用恢复', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('man-301-');
    config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
      id: 'default', label: '摸底', apiKey: 'test-key', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
      baseUrl: 'http://127.0.0.1:9/v1', protocol: 'openai', model, reasoningEffort: 'high',
    }] });
    try {
      const [activity] = await loadStudioTestModules('activity');
      await prepareSessionEvents(db);
      const studio = await openStudio(db, activity);
      const work = first45Histories.workedExample[0]!;
      await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
        kind: 'create', id: sourceId('workedExample', work.id), factType: 'activity.studyRecord',
        purpose: ['storage', 'teaching'], data: { title: work.title, text: work.body },
      }], 1);
      const worker = () => relayPending(db, async (_, intent) => {
        const ref = await acknowledgeStartedWork(db, intent, 'pending');
        if (ref) await teach(db, ref);
      }, 'pending');
      let resumed = '';
      mockChat((body, round) => {
        if (!round) return [toolCall('open', 'read_evidence', { id: work.id })];
        if (round === 1) return [toolCall('diagnose', 'ask_learner', {
          intent: 'diagnose', diagnosticLegs: [{ speed: 30, duration: 2 }, { speed: 60, duration: 1 }],
          diagnosticReasons: ['ambiguous_original', 'assisted_only'],
        })];
        resumed = JSON.stringify(body.messages.at(-1));
        return '你已经把两段路程加在一起了。';
      });
      const turn = (await studio.start('workedExample', 'first-intro')).id;
      await worker();
      const store = createAgentCheckpointStore(db, studioLearner, turn);
      expect(await store.status(turn), JSON.stringify(await getSession(db, turn))).toBe('suspended');
      const prompt = await db.snapshot({ learner: studioLearner }, tx => currentPrompt(tx, turn));
      expect(prompt?.fallback).toContain('2 小时');
      const answers = [{ slotId: 's', path: '', value: { kind: 'text', value: '(30×2+60)/3' } }];
      await respondToInteraction(db, activity, prompt!.checkId, { answers }, studio.requeueTurn,
        (session, id) => authorizeInteraction(db, session, id));
      await worker();
      expect(resumed).toContain('30×2+60');
      expect(await getSession(db, turn)).toMatchObject({
        status: 'ready', turns: [{ action: 'diagnostic_question', evidenceIds: [work.id], message: '你已经把两段路程加在一起了。' }],
      });
    } finally {
      config.close();
    }
  }, { postgres: false }));
