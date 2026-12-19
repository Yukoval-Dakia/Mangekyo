import { factId, type FactId } from '@mangekyo/kernel';
import { helpRef } from './help-exposure-values.ts';
import { ITEM_ID_PATTERN } from './validation.ts';
import { object } from './study-values.ts';

export const workbookPresentationType = 'activity.workbookPresentation';
export const recordWorkbookPresentationCommand = 'activity.recordWorkbookPresentation';
export const recordWorkbookExposureCommand = 'activity.recordWorkbookExposure';
export class WorkbookPresentationError extends Error {}

export function workbookPresentation(value: unknown) {
  try { return parsePresentation(value); }
  catch { throw new WorkbookPresentationError('卷面呈现见证格式无效。'); }
}

function parsePresentation(value: unknown) {
  const row = object(value);
  const { kind, items, phase } = row;
  if ((kind !== 'question' && kind !== 'solution') || !Array.isArray(items) || !items.length || items.length > 100 ||
      !items.every((id): id is string => typeof id === 'string' && ITEM_ID_PATTERN.test(id)) || new Set(items).size !== items.length) throw new Error('卷面呈现见证格式无效。');
  const paper = helpRef(row.paper);
  let gate: { phase?: 'permit' | 'displayed'; permit?: FactId } = {};
  if (phase === 'permit' && row.permit === undefined) gate = { phase };
  else if (phase === 'displayed' && typeof row.permit === 'string') gate = { phase, permit: factId(row.permit) };
  else if (phase !== undefined || row.permit !== undefined) throw new Error('无效的卷面呈现许可。');
  if (row.issuanceId !== undefined && (row.attemptRef !== undefined || kind !== 'question' || phase === undefined || typeof row.issuanceId !== 'string')) throw new Error('无效的纸面发放标识。');
  const print = row.issuanceId === undefined ? {} : { issuanceId: factId(row.issuanceId) };
  return kind === 'solution'
    ? { kind: 'solution' as const, paper, items: [...items].sort(), submission: helpRef(row.submission), ...gate }
    : { kind: 'question' as const, paper, items: [...items].sort(), ...gate, ...print, ...(row.attemptRef === undefined ? {} : { attemptRef: helpRef(row.attemptRef) }) };
}

function displayItem(value: unknown) {
  if (typeof value !== 'string' || !ITEM_ID_PATTERN.test(value)) throw new WorkbookPresentationError('题位无效。');
  return value;
}

export function presentationRequest(value: unknown) {
  const row = object(value);
  return row.kind === 'classroom'
    ? { kind: 'classroom' as const, owner: helpRef(row.owner), itemId: displayItem(row.itemId) }
    : workbookPresentation(row);
}

export function bankExposureRequest(value: unknown) {
  const row = object(value);
  const owner = helpRef(row.owner);
  if (!Array.isArray(row.items) || !row.items.length || row.items.length > 100) {
    throw new WorkbookPresentationError('题库曝光题位无效。');
  }
  return { owner, items: [...new Set(row.items.map(displayItem))].sort() };
}

export function presentationFact(value: unknown) {
  const row = object(value);
  if (row.kind !== 'bank_display') return workbookPresentation(row);
  if (typeof row.epoch !== 'string' || !/^\d+$/.test(row.epoch)) throw new WorkbookPresentationError('用途见证无效。');
  return {
    kind: 'bank_display' as const, owner: helpRef(row.owner), itemId: displayItem(row.itemId), epoch: row.epoch,
  };
}
