import { expect, it } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel/host-api';
import { studioModule } from '../identity.ts';
import {
  encodeCursor, prepareOrganizerNote, todaySettings, workspaceCatalogPage, workspaceCatalogQuery, WorkspaceCatalogInputError,
} from '../activity-requests.ts';
import {
  displaySigner, parseDisplayBody, readMount, recallDisplayToken, RecallRequestError, recallSubmitInput, verifyDisplayReceipt,
} from '../../companion/recall-http-support.ts';

const id = factId('1'.repeat(26));
const source = factId('2'.repeat(26));

it('preserves first parameter, clock skew and workspace catalog cursor semantics', () => {
  const params = new URLSearchParams('mode=voice&mode=any&timeZone=Asia/Tokyo&lastOpenedAt=2026-12-10');
  const now = '2026-12-08T15:30:00.000Z';
  expect(todaySettings(params, now)).toMatchObject({ mode: 'voice', timeZone: 'Asia/Tokyo', lastOpenedAt: now });
  expect(() => todaySettings(new URLSearchParams('mode=invalid'), now)).toThrow('学习模式无效');
  const cursor = encodeCursor({ id, createdTick: '9007199254740993' as Tick });
  const query = new URLSearchParams('category=note&kind=page&limit=100&query=+重点+');
  query.set('cursor', cursor);
  expect(workspaceCatalogQuery(query)).toEqual({
    query: '重点', limit: 50, cursor: { tick: '9007199254740993', id }, kind: 'page', types: ['activity.organizerNote'],
  });
  expect(workspaceCatalogPage(new URLSearchParams('offset=0&limit=12001'))).toEqual({ offset: 0, limit: 12000 });
  for (const bad of ['cursor=!', 'category=bad', 'kind=invalid', 'limit=0', 'query=a%00b']) {
    expect(() => workspaceCatalogQuery(new URLSearchParams(bad))).toThrow(WorkspaceCatalogInputError);
  }
  expect(() => workspaceCatalogPage(new URLSearchParams('offset=01'))).toThrow('内容位置无效');
});

it('normalizes note drafts, revisions and restores with the loaded activity command schemas', async () => {
  const activity = await studioModule('activity');
  const draft = { title: '  笔记 ', markdown: ' 内容 ', materialId: source };
  const create = prepareOrganizerNote(activity, draft, id);
  const fields = { id, title: '笔记', markdown: ' 内容 ', materialId: source };
  expect(create).toEqual({ type: 'activity.organizerCreateNote', input: fields });
  expect(prepareOrganizerNote(activity, { ...draft, id, rev: 4 }, source)).toEqual({
    type: 'activity.organizerSaveNote', input: { ...fields, expectedRev: 4 },
  });
  expect(prepareOrganizerNote(activity, { id, expectedRev: 3, rev: 4, restoreRev: 2 }, source)).toEqual({
    type: 'activity.organizerRestoreNote', input: { id, expectedRev: 3, restoreRev: 2 },
  });
  expect(() => prepareOrganizerNote(activity, { id, rev: 3, restoreRev: 3 }, source)).toThrow('只能恢复更早的版本');
  expect(() => prepareOrganizerNote({ ...activity, commands: new Map() }, draft, id)).toThrow('activity.organizerCreateNote');
});

it('binds a visible display token to the learner, session, mounted item and reveal', () => {
  const mount = readMount({ turnId: source, derivationId: id, itemId: id });
  const sessionId = source;
  const receipt = { sessionId, mount, requestId: 'request-1', revealId: id };
  const sign = displaySigner('learner', Buffer.alloc(32, 1));
  const headers = { 'sec-fetch-site': 'same-origin', [recallDisplayToken]: sign(receipt).toString('hex') };
  const body = { mount, requestId: receipt.requestId, revealId: id, observed: 'mounted-visible' };
  const parsed = parseDisplayBody(body, headers);
  expect(verifyDisplayReceipt({ ...parsed, sessionId }, sign)).toEqual({ mount, revealId: id });
  const otherLearner = displaySigner('another-learner', Buffer.alloc(32, 1));
  expect(verifyDisplayReceipt({ ...parsed, sessionId }, otherLearner)).toBeNull();
  expect(verifyDisplayReceipt({ ...parsed, sessionId, mount: { ...mount, itemId: source } }, sign)).toBeNull();
  expect(verifyDisplayReceipt({ ...parsed, sessionId: id }, sign)).toBeNull();
  expect(verifyDisplayReceipt({ ...parsed, sessionId, revealId: source }, sign)).toBeNull();
  expect(() => parseDisplayBody(body, { ...headers, 'sec-fetch-site': 'cross-site' })).toThrow(RecallRequestError);
  expect(() => parseDisplayBody({ ...body, observed: 'hidden' }, headers)).toThrow(RecallRequestError);
  expect(() => recallSubmitInput({ mount, requestId: receipt.requestId, answer: '回答', extra: 1 })).toThrow('请求字段无效');
});
