import { createHmac, timingSafeEqual } from 'node:crypto';
import { derivationId, factId } from '@mangekyo/kernel/host-api';
import { recallText, type RecallMount } from '@mangekyo/module-activity/views/recall-values';
import { exactRecordParser, isUlid, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookRequestId } from '@mangekyo/module-activity/views/workbook-values';

const exactRecord = exactRecordParser(() => new Error('回忆题请求字段无效。'));

export function parseRecallMount(value: unknown): RecallMount {
  const { turnId, derivationId: version, itemId } = exactRecord(value, ['turnId', 'derivationId', 'itemId']);
  if (typeof turnId !== 'string' || typeof version !== 'string' || typeof itemId !== 'string') throw new Error('回忆题挂载标识无效。');
  return { turnId: factId(turnId), derivationId: derivationId(version), itemId: factId(itemId) };
}

export const recallRevealInput = (value: unknown) => {
  const { mount, requestId } = exactRecord(value, ['mount', 'requestId']);
  return { mount: parseRecallMount(mount), requestId: workbookRequestId(requestId) };
};
export const recallSubmitInput = (value: unknown) => {
  const { mount, requestId, answer } = exactRecord(value, ['mount', 'requestId', 'answer']);
  return { mount: parseRecallMount(mount), requestId: workbookRequestId(requestId), answer: recallText(answer, 4000) };
};

export class RecallRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const recallDisplayToken = 'x-recall-display-token';
export type DisplayReceipt = { sessionId: string; mount: RecallMount; revealId: string; requestId: string; token: string };
export type DisplayHeaders = Record<string, string | string[] | undefined>;

const parseOr400 = <T>(fn: () => T, msg: string): T => {
  const result = tryOr(fn);
  if (result === undefined) throw new RecallRequestError(400, msg);
  return result;
};
export const readMount = (value: unknown) => parseOr400(() => parseRecallMount(value), '回忆题挂载标识无效。');
export const readRequestId = (value: unknown) => parseOr400(() => workbookRequestId(value), '这次回忆题操作无效，请重试。');

export const displaySigner = (learner: string, key: Buffer) =>
  ({ sessionId, mount, revealId, requestId }: Omit<DisplayReceipt, 'token'>) =>
    createHmac('sha256', key).update(JSON.stringify([
      learner, sessionId, mount.turnId, mount.derivationId, mount.itemId, revealId, requestId,
    ])).digest();

export function verifyDisplayReceipt(receipt: unknown, sign: ReturnType<typeof displaySigner>) {
  const report = receipt as DisplayReceipt;
  const supplied = Buffer.from(report.token, 'hex');
  return supplied.length === 32 && timingSafeEqual(supplied, sign(report)) ? { mount: report.mount, revealId: report.revealId } : null;
}

export function parseDisplayBody(body: Record<string, unknown>, headers: DisplayHeaders) {
  const token = headers[recallDisplayToken];
  const { revealId, requestId, observed } = body;
  if (headers['sec-fetch-site'] !== 'same-origin' || typeof token !== 'string' ||
    !/^[0-9a-f]{64}$/.test(token) || observed !== 'mounted-visible') {
    throw new RecallRequestError(403, '缺少获准的回忆题显示回执。');
  }
  if (Object.keys(body).length !== 4 || !isUlid(revealId)) throw new RecallRequestError(400, '回忆题显示回执格式无效。');
  return { mount: readMount(body.mount), requestId: readRequestId(requestId), revealId, token };
}
