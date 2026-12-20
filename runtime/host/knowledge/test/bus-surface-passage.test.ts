import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { studioLearner } from '../../core/identity.ts';
import { citationSigner, createCitationSigner, initCitationSigner } from '../../core/settings.ts';
import { canonicalJsonString, factId, type FactSnapshot, type Revision } from '@mangekyo/kernel/host-api';
import { locateQuoteInBlocks } from '@mangekyo/module-capture/views/passage-location';
import { FactReadDeniedError } from '../../../../kernel/src/commands/reads.ts';
import { decodePassageRef, encodePassageRef, extractPassageBlocks, issueBusCitation, passagePayloadFromProjection, projectionFromPayload } from '../bus-surface.ts';

const ID = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');

describe('fixed-revision passage reference', () => {
  it('MAN-236 persists a private signer, rejects legacy signatures and honors explicit rotation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mk-citation-'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    const env = 'MANGEKYO_CITATION_SECRET';
    vi.stubEnv('MANGEKYO_VAULT_DIR', dir).stubEnv(env, ' ');
    await initCitationSigner();
    const payload = { v: 1, id: ID, rev: 1 as Revision, g: 'document' } as const, ref = encodePassageRef(payload);
    expect([statSync(join(dir, 'citation-signer.enc')).mode & 0o777, JSON.stringify(citationSigner)])
      .toEqual([0o600, '{"temporary":false}']);
    for (const suffix of ['', studioLearner]) {
      const key = createHash('sha256').update('mangekyo-passage-citation-v1').update(suffix).digest();
      const forged = createHmac('sha256', key).update(canonicalJsonString(payload)).digest('base64url').slice(0, 16);
      expect(decodePassageRef(ref.slice(0, -16) + forged)).toBeUndefined();
    }
    vi.stubEnv(env, ' short ');
    await expect(initCitationSigner()).rejects.toThrow(env);
    vi.stubEnv(env, ' explicit-test-key ');
    await initCitationSigner();
    expect([
      citationSigner.sign('p'), decodePassageRef(ref), JSON.stringify(citationSigner).includes('explicit-test-key'),
    ]).toEqual([createCitationSigner('explicit-test-key').sign('p'), undefined, false]);
    vi.stubEnv(env, undefined);
    await initCitationSigner();
    expect(decodePassageRef(ref)).toEqual(payload);
  });

  it('round-trips handles, disambiguates duplicate quotes, extracts asset blocks and maps 403 denials', async () => {
    const ref = encodePassageRef({
      v: 1, id: ID, rev: 2 as Revision, g: 'passage', b: 'b1', s: 4, e: 9, occ: 1, ch: '0123abcd',
    });
    const blocks = [{ id: 'p', text: '前句。同一原句。中段。同一原句。后句。' }];
    const projection = locateQuoteInBlocks(blocks, { quote: '同一原句。', occurrenceIndex: 1 });
    const payload = passagePayloadFromProjection(ID, 3 as Revision, projection!);
    const asset = {
      ref: { id: ID, rev: 1 }, type: 'content.asset', value: { blocks: [{ id: 'a', body: { kind: 'text', text: '正文' } }] },
    } as unknown as FactSnapshot;
    expect([
      ref.startsWith('mkref1.'), ref.includes('秘密正文'), decodePassageRef(ref),
      decodePassageRef(ref.slice(0, -1) + (ref.endsWith('a') ? 'b' : 'a')),
      decodePassageRef('mkref1.bad.badbadbadbadbadb'), projection,
      projectionFromPayload(blocks, payload), locateQuoteInBlocks(blocks, { quote: '不存在' }),
      extractPassageBlocks(asset),
    ]).toMatchObject([
      true, false, { v: 1, id: ID, rev: 2, g: 'passage', b: 'b1', s: 4, e: 9, occ: 1 },
      undefined, undefined, { granularity: 'passage', start: 11, end: 16, occurrenceIndex: 1, quote: '同一原句。' },
      projection, undefined, [{ id: 'a', text: '正文' }],
    ]);
    const db = { snapshot: async () => { throw new FactReadDeniedError('purpose', 'Fact purpose denied'); } } as never;
    await expect(issueBusCitation(db, { id: ID, quote: '正文' })).rejects.toMatchObject({
      status: 403, responseCode: 'storage_only',
      message: '这份材料当前设为「仅保存」或未开放学习使用，暂不可签发引文。',
    });
  });
});
