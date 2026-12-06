import { describe, expect, it } from 'vitest';
import { factId, type FactSnapshot, type Revision } from '../../../../kernel/src/host-api.ts';
import { FactReadDeniedError } from '../../../../kernel/src/commands/reads.ts';
import { issueBusCitation } from '../bus-surface.ts';
import { decodePassageRef, encodePassageRef, extractPassageBlocks, locateQuoteInBlocks, passagePayloadFromProjection, projectionFromPayload } from '../passage-citation.ts';

const ID = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');

describe('fixed-revision passage reference', () => {
  it('round-trips an opaque signed handle without quote text', () => {
    const ref = encodePassageRef({ v: 1, id: ID, rev: 2 as Revision, g: 'passage', b: 'b1', s: 4, e: 9, occ: 1, ch: '0123abcd' });
    expect(ref.startsWith('mkref1.')).toBe(true);
    expect(ref).not.toContain('秘密正文');
    expect(decodePassageRef(ref)).toMatchObject({ v: 1, id: ID, rev: 2, g: 'passage', b: 'b1', s: 4, e: 9, occ: 1 });
    expect(decodePassageRef(ref.slice(0, -1) + (ref.endsWith('a') ? 'b' : 'a'))).toBeUndefined();
    expect(decodePassageRef('mkref1.bad.badbadbadbadbadb')).toBeUndefined();
  });

  it('disambiguates duplicate quotes and resolves the same offsets', () => {
    const blocks = [{ id: 'p', text: '前句。同一原句。中段。同一原句。后句。' }];
    const projection = locateQuoteInBlocks(blocks, { quote: '同一原句。', occurrenceIndex: 1 });
    expect(projection).toMatchObject({ granularity: 'passage', start: 11, end: 16, occurrenceIndex: 1, quote: '同一原句。' });
    const payload = passagePayloadFromProjection(ID, 3 as Revision, projection!);
    expect(projectionFromPayload(blocks, payload)).toEqual(projection);
    expect(locateQuoteInBlocks(blocks, { quote: '不存在' })).toBeUndefined();
  });

  it('supports asset and nested capture block extraction', () => {
    const asset = { ref: { id: ID, rev: 1 }, type: 'content.asset', value: { blocks: [{ id: 'a', body: { kind: 'text', text: '正文' } }] } } as unknown as FactSnapshot;
    expect(extractPassageBlocks(asset)).toEqual([{ id: 'a', text: '正文' }]);
  });

  it('maps save-only or revoked material reads to a clean 403 rather than an unhandled failure', async () => {
    const db = {
      snapshot: async () => { throw new FactReadDeniedError('purpose', 'Fact purpose denied'); },
    } as never;
    await expect(issueBusCitation(db, { id: ID, quote: '正文' })).rejects.toMatchObject({
      status: 403,
      responseCode: 'storage_only',
      message: '这份材料当前设为「仅保存」或未开放学习使用，暂不可签发引文。',
    });
  });
});
