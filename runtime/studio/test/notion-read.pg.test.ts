import { expect, it } from 'vitest';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { createCommandReadContext } from '../../../kernel/src/commands/reads.ts';
import { commandId } from '../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../kernel/src/declarations/types.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { notionSelectionWitness, readNotionSelection } from '../../../modules/capture/notion-selection.ts';
import { prepareNotionIngest } from '../../../modules/capture/notion-source.ts';
import { captureSourceCommand } from '../../../modules/capture/source.ts';
import { createLearningTurn } from '../../../executors/teaching/learning-turn.ts';
import { mockNotion } from '../../../executors/document-extraction/notion.test-fixture.ts';
import type { LearningTools } from '../../../executors/teaching/learning-tools.ts';
import { studyToolResults } from '../../../executors/teaching/study-tool-results.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { notionModelRecipient, stableId, studioLearner } from '../identity.ts';
import { openLearningTools } from '../learning-tools.ts';
import { confirmNotionRead, notionSendBasis, openStudioNotion } from '../notion.ts';
import { loadStudioTestModule } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';

const page = '00000000-0000-0000-0000-000000000001';
const block = '00000000-0000-0000-0000-00000000000b';
it.skipIf(!testDatabaseUrl)('wires notion_read through the authorized host port end to end', () =>
  withLearnerDatabase(studioLearner, async db => {
    const edited = '2026-11-21T08:00:00.000Z', secret = 'private Notion text ' + 'x'.repeat(3000);
    const fixture = await mockNotion(() => ({ url: `https://www.notion.so/${page}`, title: '微积分',
      page_last_edited_at: edited, text: '<page><content>markdown without block identity</content></page>' }));
    const config = openStudioTestConfig('mangekyo-notion-read-');
    const baseUrl = 'https://model.example/v1';
    try {
      expect(await (await fixture.begin()).finish()).toEqual({ ok: true });
      config.writeSettings({version: 2, activeProviderId: 'alpha', allowSearch: false,
        mcpServers: [], providers: [{id: 'alpha', label: 'alpha', baseUrl, protocol: 'openai', model: 'm-a',
          reasoningEffort: 'high', apiKey: 'test', credentialRevision: 'cred-1'}]});
      config.writeAccess({version: 1,
        routes: {alpha: {enabled: true, baseUrl, protocol: 'openai', revision: 'rev-a', credentialRevision: 'cred-1'}}});
      const capture = await loadStudioTestModule('capture');
      const notion = openStudioNotion(db, capture);
      const modelId = notionModelRecipient('alpha', baseUrl, 'openai', 'm-a', 'rev-a');
      const maySend = Object.assign(() => true, {notionRecipientId: modelId});
      await notion.mutate('grant', {requestId: 'nr-grant', deletionWatermark: '0', selectionId: 'course',
        expectedEpoch: '0', root: {kind: 'page', id: page}, preset: 'learning',
        recipients: [{id: 'studio:learning-reader', purpose: 'learning'}, {id: modelId, purpose: 'teaching'}]});
      const sel = (await db.snapshot({learner: studioLearner}, tx =>
        readNotionSelection(createCommandReadContext(tx, 'storage'), studioLearner, 'course')))!;
      const ingest = await prepareNotionIngest(sel, {
        root: sel.root, dispatch: notionSelectionWitness(sel), pageId: page, title: '微积分', lastEditedTime: edited,
        blocks: [{id: block, parentId: null, text: secret, body: {type: 'paragraph', data: {}}}],
      }, edited);
      await createCommandHandler(db, {modules: [capture], hooks: createStudioCommandHooks()})({
        learner: studioLearner, actor: 'companion', purpose: 'storage', id: commandId(stableId('ingest', 'nr')),
        type: captureSourceCommand, input: {...ingest, purpose: ['storage', 'learning', 'teaching']} as unknown as Json,
      });
      const tracked = new Map<string, {id: string; rev: number; epoch: string; type: string; mode?: string}>();
      const tools: LearningTools = openLearningTools({
        db, turn: 'turn-nr', manageBeliefs: false, maySend, notion,
        workspace: {presentationTool: undefined, knows: () => false, writes: () => [],
          executeRead: async () => '{}', execute: async () => '{}'} as never,
        authorize: async () => {}, trackRetention: () => {},
        track: witness => tracked.set(`${witness.id}:${witness.rev}`, witness),
        async authorizeRemote() {
          try {
            return await confirmNotionRead(db, studioLearner, async (tx, check) => {
              await notionSendBasis(tx, [...tracked.values()].map(w =>
                ({...w, type: 'capture.source'})), maySend, check);
              return true;
            });
          } catch { return false; }
        },
        onDelivered: () => {}, readContext: async () => undefined, saveBelief: async () => '',
      });
      const learning = createLearningTurn(tools, studyToolResults(), async (_, invoke) => invoke('r'), 'm');
      expect(learning.resident.map(t => t.function.name)).not.toContain('notion_read');
      expect(learning.discoverable.map(t => t.function.name)).toContain('notion_read');
      const read = await learning.execute('notion_read', {source_id: ingest.id}, 1, Promise.resolve());
      const body = JSON.parse(read!.content);
      expect(body).toMatchObject({ok: true, archived: true});
      const handle = body.handle as string;
      const fresh = await learning.execute('notion_read', {source_id: ingest.id, refresh: true}, 2, Promise.resolve());
      expect(JSON.parse(fresh!.content)).toMatchObject({ok: false, code: 'basis_stale'});
      const expanded = await learning.execute('open_tool_result', {handle}, 3, Promise.resolve());
      expect(JSON.parse(expanded!.content).text).toContain('private Notion text');
      const disconnected = await notion.disconnectOAuth();
      expect(BigInt(disconnected.watermark)).toBeGreaterThan(0n);
      expect((await notion.settings()).selections).toMatchObject([{ active: false, sources: [] }]);
      const denied = await learning.execute('notion_read', {source_id: ingest.id}, 5, Promise.resolve());
      expect(JSON.parse(denied!.content)).toMatchObject({ok: false, code: 'access_revoked', field: 'source_id'});
      const opened = await learning.execute('open_tool_result', {handle}, 6, Promise.resolve());
      expect(JSON.parse(opened!.content)).toMatchObject({ok: false, code: 'access_revoked'});
      expect(opened!.content).not.toContain('private Notion text');
    } finally {
      config.close();
      await fixture.close();
    }
  }));
