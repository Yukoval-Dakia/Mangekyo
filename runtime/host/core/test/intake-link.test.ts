import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { jsonBody, startMockServer, startStudioHttp } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { storageRead, studioLearner } from '../identity.ts';
import { openIntake } from '../intake.ts';

it('保存和打开链接仅写地址，不抓取，按用途隔离且可重放与擦除', { timeout: 20_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    let reads = 0;
    const site = await startMockServer((_req, res) => { reads++; res.end('正文'); });
    const config = openStudioTestConfig('intake-link-', {}, { intake: true });
    const [capture, content] = await loadStudioTestModules('capture', 'content');
    const studio = await startStudioHttp(db, { intake: openIntake(db, capture, content) });
    const url = site.origin + '/notes#unit';
    const submit = (purpose: string, text = url) => {
      const body = new FormData();
      body.set('file', new File([text], '公开链接.uri', { type: 'text/uri-list' }));
      body.set('requestId', 'link-' + purpose);
      body.set('deletionWatermark', '0');
      body.set('purposePreset', purpose);
      body.set('title', '课堂笔记');
      return fetch(studio.origin + '/api/intake', { method: 'POST', body });
    };
    try {
      expect((await submit('ephemeral_24h')).status).toBe(400);
      expect((await submit('save_only', 'https://me:pass@host.test')).status).toBe(400);
      expect((await submit('save_only', 'https://one.test\nhttps://two.test')).status).toBe(400);
      const ids: string[] = [];
      for (const purposePreset of ['save_only', 'learning', 'turn_only']) {
        const response = await submit(purposePreset);
        const saved = await response.json() as { id: string };
        expect(response.status, JSON.stringify(saved)).toBe(201);
        expect(response.headers.get('x-deletion-watermark')).toBe('0');
        expect(saved).toMatchObject({
          purposePreset, kind: 'url', text: url, fullText: null, original: { mediaType: 'text/uri-list' },
        });
        ids.push(saved.id);
        const fact = await db.snapshot({ learner: studioLearner }, tx =>
          storageRead(tx).fact(factId(saved.id), { mode: 'following' }));
        expect(sourceEnvelope(fact.value)).toMatchObject({ kind: 'url', url, originals: [], unit: { blocks: [] } });
        expect(fact.purpose.includes('teaching')).toBe(purposePreset === 'learning');
        expect(await (await submit(purposePreset)).json()).toEqual(saved);
        expect((await submit(purposePreset, url + '2')).status).toBe(409);
        expect(await (await fetch(studio.origin + '/api/materials/' + saved.id)).json()).toEqual(saved);
      }
      const list = await (await fetch(studio.origin + '/api/workspace')).json() as { materials: unknown[] };
      expect(list.materials).toHaveLength(3);
      expect(list.materials).toContainEqual(expect.objectContaining({ id: ids[1], kind: 'url', text: url, learningUse: true }));
      const upgrade = (index: number) => fetch(studio.origin + '/api/materials/' + ids[index] + '/enable-learning', {
        method: 'POST', ...jsonBody({ expectedRev: 1 }),
      });
      expect((await upgrade(2)).ok).toBe(false);
      const upgraded = await (await upgrade(0)).json() as { revision: number };
      expect(upgraded).toMatchObject({ kind: 'url', purposePreset: 'learning', fullText: null });
      expect(reads).toBe(0);
      const removed = await fetch(studio.origin + '/api/materials/' + ids[0] + '/erasure', {
        method: 'POST',
        ...jsonBody({ confirmation: 'permanently-delete-original', expectedRev: upgraded.revision, requestId: 'link-delete' }),
      });
      expect(removed.ok, await removed.text()).toBe(true);
      expect((await submit('save_only')).ok).toBe(false);
    } finally {
      await studio.close();
      await site.close();
      config.close();
    }
  }, { postgres: false }));
