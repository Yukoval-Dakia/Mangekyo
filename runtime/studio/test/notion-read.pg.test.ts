import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { createLearningTurn } from '../../../executors/teaching/learning-turn.ts';
import { mockNotion } from '../../../executors/document-extraction/notion.test-fixture.ts';
import type { LearningTools } from '../../../executors/teaching/learning-tools.ts';
import { studyToolResults } from '../../../executors/teaching/study-tool-results.ts';
import { notionModelRecipient, studioLearner } from '../identity.ts';
import { openLearningTools } from '../learning-tools.ts';
import { confirmNotionRead, notionSendBasis, openStudioNotion } from '../notion.ts';
import { loadStudioTestModule } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { closeServer, listenLoopback } from './fixtures/studio-http.ts';

const page = '00000000-0000-0000-0000-000000000001';
const block = '00000000-0000-0000-0000-00000000000b';
const dataSource = '00000000-0000-0000-0000-00000000000d';
it.skipIf(!testDatabaseUrl)('wires notion_read through the authorized host port end to end', () =>
  withLearnerDatabase(studioLearner, async db => {
    const state = { edited: '2026-11-21T08:00:00.000Z', text: 'old text' };
    const fixture = await mockNotion(() => ({ url: `https://www.notion.so/${page}`, title: '微积分',
      page_last_edited_at: state.edited, text: '<page><content>markdown without block identity</content></page>' }));
    const list = (results: unknown[]) => ({ object: 'list', results, has_more: false, next_cursor: null });
    const metadata = () => ({ object: 'page', id: page, last_edited_time: state.edited,
      parent: { type: 'data_source_id', data_source_id: dataSource },
      properties: { Name: { id: 'title', type: 'title', title: [{ plain_text: '微积分' }] } } });
    const rest = createServer((req, res) => {
      const reply = req.url === `/v1/pages/${page}` ? metadata()
        : req.url?.startsWith(`/v1/blocks/${page}/children`) ? list([{
          object: 'block', id: block, type: 'paragraph', has_children: false, paragraph: { rich_text: [{ plain_text: state.text }] },
        }]) : req.url === `/v1/data_sources/${dataSource}/query` && req.method === 'POST' ? list([metadata()]) : null;
      res.writeHead(reply && req.headers.authorization === 'Bearer isolated-notion-fixture' ? 200 : 403,
        { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    });
    const config = openStudioTestConfig('mangekyo-notion-read-', { MANGEKYO_NOTION_TEST_ORIGIN: `http://127.0.0.1:${await listenLoopback(rest)}` });
    const baseUrl = 'https://model.example/v1';
    try {
      expect(await (await fixture.begin()).finish()).toEqual({ ok: true });
      config.writeSettings({version: 2, activeProviderId: 'alpha', allowSearch: false,
        mcpServers: [], providers: [{id: 'alpha', label: 'alpha', baseUrl, protocol: 'openai', model: 'm-a',
          reasoningEffort: 'high', apiKey: 'test', credentialRevision: 'cred-1'}]});
      config.writeAccess({version: 1,
        routes: {alpha: {enabled: true, baseUrl, protocol: 'openai', revision: 'rev-a', credentialRevision: 'cred-1'}}});
      const capture = await loadStudioTestModule('capture');
      let failWithdrawal = false;
      const notion = openStudioNotion(db, capture, async () => {
        if (failWithdrawal) throw new Error('notion withdrawal transaction failed');
      });
      const modelId = notionModelRecipient('alpha', baseUrl, 'openai', 'm-a', 'rev-a');
      const maySend = Object.assign(() => true, {notionRecipientId: modelId});
      await notion.mutate('grant', {requestId: 'nr-grant', deletionWatermark: '0', selectionId: 'course',
        expectedEpoch: '0', root: {kind: 'page', id: page}, preset: 'learning',
        recipients: [{id: 'studio:learning-reader', purpose: 'learning'}, {id: modelId, purpose: 'teaching'}]});
      const initial = await notion.mutate('sync', {requestId: 'nr-sync-page', deletionWatermark: '0', selectionId: 'course', expectedEpoch: '1'});
      expect(initial).toMatchObject({sources: [{rev: 1}]});
      if (!('sources' in initial)) throw new Error('Notion sync receipt is missing sources');
      const ingest = initial.sources[0]!;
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
      expect(body).toMatchObject({ok: true, data: {sourceId: ingest.id, status: 'refreshed',
        title: '微积分', blocks: [{id: block, text: 'old text'}]}});
      state.text = 'new text ' + 'x'.repeat(9000); state.edited = '2026-11-21T09:00:00.000Z';
      const fresh = await learning.execute('notion_read', {source_id: ingest.id, refresh: true}, 2, Promise.resolve());
      const freshBody = JSON.parse(fresh!.content);
      expect(freshBody).toMatchObject({ok: true, archived: true});
      const handle = freshBody.handle as string;
      const expanded = await learning.execute('open_tool_result', {handle}, 3, Promise.resolve());
      expect(JSON.parse(expanded!.content).text).toContain('"rev":2');
      expect(fixture.state.calls).toBe(0);

      const alternative = { requestId: 'nr-mcp-grant', deletionWatermark: '0', selectionId: 'mcp-page', expectedEpoch: '0',
        root: { kind: 'page', id: page }, remote: 'mcp', preset: 'storage', recipients: [] };
      await notion.mutate('grant', alternative);
      const query = {...alternative, requestId: 'nr-mcp-verify', expectedEpoch: '1'};
      await expect(notion.verifyPage(query)).resolves.toEqual({selectionId: 'mcp-page', epoch: '1', verified: true});
      const calls = fixture.state.calls;
      for (const error of ['restricted_resource', 'object_not_found']) {
        fixture.state.error = error;
        await expect(notion.verifyPage(query)).rejects.toMatchObject({status: 403});
        fixture.state.error = '';
        expect(await notion.verifyPage(query)).toEqual({selectionId: 'mcp-page', epoch: '1', verified: true});
      }
      await expect(notion.mutate('sync', { requestId: 'nr-mcp-sync', deletionWatermark: '0', selectionId: 'mcp-page', expectedEpoch: '1' }))
        .rejects.toMatchObject({status: 422});
      failWithdrawal = true;
      await expect(notion.disconnectOAuth()).rejects.toThrow('notion withdrawal transaction failed');
      expect((await notion.settings()).oauth).toMatchObject({state: 'disconnecting', connected: false});
      await expect(notion.verifyPage(query)).rejects.toMatchObject({status: 503});
      failWithdrawal = false;
      expect(await notion.disconnectOAuth()).toMatchObject({disconnected: true, remoteRevoked: true});
      await expect(notion.verifyPage(query)).rejects.toMatchObject({status: 409});
      expect(fixture.state.calls).toBe(calls + 4);
      await expect(notion.disconnectOAuth()).resolves.toMatchObject({disconnected: true});
      expect((await notion.settings()).oauth.state).toBe('none');
      expect((await notion.settings()).watermark).toBe('0');
      expect((await notion.settings()).selections).toEqual(expect.arrayContaining([
        expect.objectContaining({selectionId: 'course', active: true}), expect.objectContaining({selectionId: 'mcp-page', active: false}),
      ]));
      const after = await learning.execute('open_tool_result', {handle}, 4, Promise.resolve());
      expect(JSON.parse(after!.content).text).toContain('"rev":2');
      await notion.mutate('grant', {requestId: 'nr-db-grant', deletionWatermark: '0', selectionId: 'database', expectedEpoch: '0',
        root: {kind: 'data-source', id: dataSource}, preset: 'storage', recipients: []});
      await expect(notion.mutate('sync', {requestId: 'nr-db-sync', deletionWatermark: '0', selectionId: 'database', expectedEpoch: '1'}))
        .resolves.toMatchObject({sources: [{rev: 1}]});
      await notion.mutate('revoke', {requestId: 'nr-revoke', deletionWatermark: '0', selectionId: 'course',
        expectedEpoch: '1', recipient: {id: modelId, purpose: 'teaching'}});
      const denied = await learning.execute('notion_read', {source_id: ingest.id}, 5, Promise.resolve());
      expect(JSON.parse(denied!.content)).toMatchObject({ok: false, code: 'access_revoked', field: 'source_id'});
      const opened = await learning.execute('open_tool_result', {handle}, 6, Promise.resolve());
      expect(JSON.parse(opened!.content)).toMatchObject({ok: false, code: 'access_revoked'});
      expect(opened!.content).not.toContain('new text');
    } finally {
      config.close();
      await closeServer(rest);
      await fixture.close();
    }
  }));
