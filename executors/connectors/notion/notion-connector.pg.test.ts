import { expect, it, onTestFinished, vi } from 'vitest';
import { localOrigin, tempDir } from '../test/local.ts';
import {
  EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner, learnerId, listExternalSourceDenials,
} from '@mangekyo/kernel';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { createCredentialVault } from '../credential-vault.ts';
import { createNotionConnector } from './index.ts';

it.skipIf(!testDatabaseUrl)('Notion persists withdrawn page access in PG and disconnects the vault', async () => {
  const dir = await tempDir('mangekyo-notion-connector-');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv('MANGEKYO_NOTION_TEST_DIR', dir);
  const pageId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', blockId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  let revoked = false;
  const origin = await localOrigin((req, res) => {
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
  vi.stubEnv('MANGEKYO_NOTION_TEST_ORIGIN', origin);

  const connector = createNotionConnector(createCredentialVault({ dir }));
  expect(await connector.saveConfig!({ clientId: 'cid-1', clientSecret: 'csec-1' }, '127.0.0.1:4317'))
    .toMatchObject({ hasClientConfig: true });
  const root = connector.normalizeRoot!({ kind: 'page', id: pageId });
  const selection = { root, authorize: async () => {} };
  const resources = await connector.fetchSelectionResources!(selection);
  expect(resources).toMatchObject([{ title: '线性代数笔记', blocks: [{ text: '特征值与特征向量' }] }]);
  const confirm = () => connector.confirmResourceAccess!({ ...selection, resourceId: pageId });
  expect(await confirm()).toBe('authorized');
  revoked = true;
  expect(await confirm()).toBe('selection-withdrawn');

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
