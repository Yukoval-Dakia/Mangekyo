import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner, listExternalSourceDenials,
  learnerId,
} from '@mangekyo/kernel';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { createCredentialVault } from '../credential-vault.ts';
import { createConnectorRegistry } from '../registry.ts';
import { createNotionConnector, NOTION_CONNECTOR_DESCRIPTOR } from './index.ts';

const pgIt = testDatabaseUrl ? it : it.skip;

describe('Notion SourceConnector plugin (PG18 + Vault + Mock REST)', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    delete process.env.MANGEKYO_NOTION_TEST_ORIGIN;
    delete process.env.MANGEKYO_NOTION_TEST_DIR;
  });

  pgIt('supports Vault config, REST fetch, remote revocation -> PG denial tombstone, and disconnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mangekyo-notion-connector-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    process.env.MANGEKYO_NOTION_TEST_DIR = dir;

    const pageId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const blockId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    let revoked = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (revoked) {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'object_not_found' }));
        return;
      }
      if (url.pathname === `/v1/pages/${pageId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          object: 'page',
          id: pageId,
          archived: false,
          in_trash: false,
          last_edited_time: '2026-12-01T10:00:00.000Z',
          properties: { title: { id: 'title', type: 'title', title: [{ plain_text: '线性代数笔记' }] } },
        }));
        return;
      }
      if (url.pathname === `/v1/blocks/${pageId}/children`) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          object: 'list',
          results: [{
            object: 'block',
            id: blockId,
            type: 'paragraph',
            has_children: false,
            archived: false,
            in_trash: false,
            paragraph: { rich_text: [{ plain_text: '特征值与特征向量' }] },
          }],
          has_more: false,
          next_cursor: null,
        }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    process.env.MANGEKYO_NOTION_TEST_ORIGIN = `http://127.0.0.1:${addr.port}`;

    const vault = createCredentialVault({ dir });
    const connector = createNotionConnector(vault);
    const registry = createConnectorRegistry();
    registry.register(connector);

    expect(connector.descriptor).toMatchObject({
      id: NOTION_CONNECTOR_DESCRIPTOR.id,
      legacyRoutePrefix: '/api/notion',
      readToolAlias: 'read_notion_source',
    });
    expect(registry.legacyPrefixOwners().map(o => o.prefix)).toContain('/api/notion');

    // Save REST OAuth config into AES-256-GCM Vault and verify status.
    const savedCfg = await connector.saveConfig!({ clientId: 'cid-1', clientSecret: 'csec-1' }, '127.0.0.1:4317');
    expect(savedCfg).toMatchObject({ hasClientConfig: true });

    // Fetch page resources & confirm access while authorized.
    const root = connector.normalizeRoot!({ kind: 'page', id: pageId });
    const resources = await connector.fetchSelectionResources!({ root, authorize: async () => {} });
    expect(resources).toHaveLength(1);
    expect(resources[0]!.title).toBe('线性代数笔记');
    expect(resources[0]!.blocks[0]!.text).toBe('特征值与特征向量');
    expect(await connector.confirmResourceAccess!({ root, resourceId: pageId, authorize: async () => {} })).toBe('authorized');

    // Revoke remotely -> confirmResourceAccess returns selection-withdrawn -> persist tombstone in PG18.
    revoked = true;
    const outcome = await connector.confirmResourceAccess!({ root, resourceId: pageId, authorize: async () => {} });
    expect(outcome === 'withdrawn' || outcome === 'selection-withdrawn').toBe(true);

    const learner = learnerId('01J00000000000000000000099');
    const ownerId = externalSourceDenialOwner('notion-pg-sel', '1');
    await withLearnerDatabase(learner, async db => {
      await recordLocalRead(db, {
        learner,
        ownerKind: 'session',
        ownerId,
        stepKey: pageId,
        label: EXTERNAL_SOURCE_DENIAL_LABEL,
        input: { connectorId: 'notion' },
      }, async () => 'denied', async () => {});
      const denials = await db.snapshot({ learner }, tx => listExternalSourceDenials(tx, [ownerId]));
      expect(denials.has(pageId)).toBe(true);
    });

    // Two-phase disconnect clears local state cleanly.
    let clearedMode = '';
    const disc = await connector.disconnect!('rest', async mode => { clearedMode = mode; });
    expect(disc.disconnected).toBe(true);
    expect(clearedMode).toBe('rest');
  });
});
