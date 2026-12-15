import { factId } from '@mangekyo/kernel';
import { integer } from '@mangekyo/module-plan/views/validation';
import { fields } from './contract.ts';

const invalid = () => new Error('呈递回执无效。');
function token(input: unknown) {
  if (typeof input !== 'string') throw invalid();
  return factId(input);
}

function keys(input: unknown) {
  if (!Array.isArray(input) || input.length > 32 || !input.every(k => typeof k === 'string' && /^[a-z-]{1,48}$/.test(k)))
    throw invalid();
  return input as string[];
}

const instant = (v: unknown) => integer(v, 0, 8640000000000000);

export function parseActivity(value: unknown) {
  const common = ['action', 'at', 'digest', 'watermark'];
  const header = fields(value, [...common, 'id', 'revision', 'planRevision', 'surface', 'leaseId', 'until', 'reservation',
    'directiveId', 'reopenAt', 'subscription', 'order', 'pin', 'previewId', 'previewRevision']);
  const { action, watermark } = header;
  if (typeof watermark !== 'string' || !/^(0|[1-9]\d*)$/.test(watermark)) throw invalid();
  const base = { at: instant(header.at), digest: token(header.digest), watermark };
  if (action === 'preview' || action === 'save') {
    fields(value, [...common, 'order', 'pin', 'previewId', 'previewRevision']);
    return { ...base, action, order: keys(header.order), pin: keys(header.pin),
      previewId: token(header.previewId), previewRevision: token(header.previewRevision) } as const;
  }
  if (action === 'undo' || action === 'reopen') {
    fields(value, [...common, 'directiveId']);
    return { ...base, action, directiveId: token(header.directiveId) } as const;
  }
  const subject = [...common, 'id', 'revision', 'planRevision', 'surface'];
  const { surface } = header;
  if (surface !== 'today' && surface !== 'classroom' && surface !== 'companion' && surface !== 'materials' && surface !== 'me')
    throw invalid();
  const item = { ...base, surface, id: token(header.id), revision: integer(header.revision, 1, 2147483647),
    planRevision: token(header.planRevision) } as const;
  if (action === 'claim' || action === 'visible' || action === 'release') {
    fields(value, [...subject, 'leaseId', 'until', 'reservation']);
    if (header.reservation !== true) throw invalid();
    return { ...item, action, leaseId: token(header.leaseId), until: instant(header.until), reservation: true } as const;
  }
  if (action === 'later' || action === 'reject') {
    fields(value, [...subject, 'directiveId', 'reopenAt']);
    const reopenAt = action === 'later' ? instant(header.reopenAt) : null;
    if (reopenAt !== null && reopenAt <= base.at) throw invalid();
    return { ...item, action, directiveId: token(header.directiveId), reopenAt } as const;
  }
  if (action === 'subscribe' || action === 'unsubscribe') {
    fields(value, [...subject, 'subscription']);
    if (header.subscription !== item.id) throw invalid();
    return { ...item, action, subscription: item.id } as const;
  }
  fields(value, subject);
  if (action !== 'open' && action !== 'hide' && action !== 'use') throw invalid();
  return { ...item, action } as const;
}
