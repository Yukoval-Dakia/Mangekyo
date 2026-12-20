import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner, learnerId, listExternalSourceDenials,
} from '@mangekyo/kernel';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { createCredentialVault } from '../credential-vault.ts';
import { createNotionConnector } from './index.ts';

describe('Notion SourceConnector plugin (PG18 + Vault + Mock REST)', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    delete process.env.MANGEKYO_NOTION_TEST_ORIGIN;
    delete process.env.MANGEKYO_NOTION_TEST_DIR;
  });

  it.skipIf(!testDatabaseUrl)('persists withdrawn page access in PG and disconnects the vault', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mangekyo-notion-connector-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    process.env.MANGEKYO_NOTION_TEST_DIR = dir;
    const pageId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', blockId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    let revoked = false;
    const server = createServer((req, res) => {
      const send = (status: number, body: unknown) =>
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (revoked) return send(404, { code: 'object_not_found' });
      if (url.pathname === `/v1/pages/${pageId}`) {
        return send(200, {
          object: 'page', id: pageId, archived: false, in_trash: false,
          last_edited_time: '2026-12-01T10:00:00.000Z',
          properties: { title: { id: 'title', type: 'title', title: [{ plain_text: '线性代数笔记' }] } },
        });
      }
      if (url.pathname === `/v1/blocks/${pageId}/children`) {
        return send(200, {
          object: 'list', has_more: false, next_cursor: null,
          results: [{
            object: 'block', id: blockId, type: 'paragraph', has_children: false, archived: false, in_trash: false,
            paragraph: { rich_text: [{ plain_text: '特征值与特征向量' }] },
          }],
        });
      }
      return res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    process.env.MANGEKYO_NOTION_TEST_ORIGIN = `http://127.0.0.1:${addr.port}`;

    const connector = createNotionConnector(createCredentialVault({ dir }));
    expect(await connector.saveConfig!({ clientId: 'cid-1', clientSecret: 'csec-1' }, '127.0.0.1:4317'))
      .toMatchObject({ hasClientConfig: true });
    const root = connector.normalizeRoot!({ kind: 'page', id: pageId });
    const resources = await connector.fetchSelectionResources!({ root, authorize: async () => {} });
    expect(resources).toMatchObject([{ title: '线性代数笔记', blocks: [{ text: '特征值与特征向量' }] }]);
    expect(resources).toHaveLength(1);
    const confirm = () => connector.confirmResourceAccess!({ root, resourceId: pageId, authorize: async () => {} });
    expect(await confirm()).toBe('authorized');
    revoked = true;
    expect(['withdrawn', 'selection-withdrawn']).toContain(await confirm());

    const learner = learnerId('01J00000000000000000000099');
    const ownerId = externalSourceDenialOwner('notion-pg-sel', '1');
    await withLearnerDatabase(learner, async db => {
      await recordLocalRead(db, {
        learner, ownerKind: 'session', ownerId, stepKey: pageId,
        label: EXTERNAL_SOURCE_DENIAL_LABEL, input: { connectorId: 'notion' },
      }, async () => 'denied', async () => {});
      expect((await db.snapshot({ learner }, tx => listExternalSourceDenials(tx, [ownerId]))).has(pageId)).toBe(true);
    });

    let clearedMode = '';
    const disc = await connector.disconnect!('rest', async mode => { clearedMode = mode; });
    expect([disc.disconnected, clearedMode]).toEqual([true, 'rest']);
  });
});
