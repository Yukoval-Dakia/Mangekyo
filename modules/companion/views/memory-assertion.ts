import type { FactId, Tick } from '@mangekyo/kernel';
import { assertionId, assertionRevision } from '../facts/memory/assertion-fields.ts';
import { memoryReviewRequest, type MemoryReviewDirection } from './understanding.ts';

export const memoryAssertionType = 'companion.memoryAssertion';
export const manageMemoryAssertionCommand = 'companion.manageMemoryAssertion';
export const hiddenMemoryPurpose = 'memory-undo';
export const memoryLinkKinds = ['source', 'concept', 'family'] as const;
export type MemoryLink = { kind: typeof memoryLinkKinds[number]; id: FactId };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('记忆断言格式无效。');
  return value as Record<string, unknown>;
}

function dateBoundary(value: string | undefined): void {
  if (value !== undefined && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value))
    throw new Error('记忆的起止时间须为 UTC ISO 时间。');
}

function assertionData(value: unknown) {
  const input = record(value);
  const { assertion: { text, scope } } = memoryReviewRequest({ requestId: 'validate',
    assertion: { id: 'validate', text: input.text, scope: input.scope }, evidence: [] });
  const { validFrom, validUntil } = scope;
  dateBoundary(validFrom);
  dateBoundary(validUntil);
  if (validFrom && validUntil && validFrom >= validUntil) throw new Error('记忆的有效期无效。');
  if (!Array.isArray(input.links) || !input.links.length || input.links.length > 8 ||
      !Array.isArray(input.evidence) || !input.evidence.length || input.evidence.length > 4)
    throw new Error('记忆须有适用关联及一至四份原始作答。');
  const links = input.links.map((item): MemoryLink => {
    const link = record(item);
    const kind = memoryLinkKinds.find(kind => kind === link.kind);
    if (!kind) throw new Error('记忆关联类型无效。');
    return { kind, id: assertionId(link.id) };
  });
  const evidence = input.evidence.map(item => {
    const source = record(item);
    const { itemId, direction } = source;
    if (typeof itemId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(itemId) ||
        (direction !== 'support' && direction !== 'contradict' && direction !== 'unresolved'))
      throw new Error('记忆证据须指向作答位并标明证据方向。');
    return { id: assertionId(source.id), rev: assertionRevision(source.rev), itemId, direction: direction as MemoryReviewDirection };
  });
  if (new Set(evidence.map(source => source.id)).size !== evidence.length)
    throw new Error('同一次原始作答只能计一次。');
  return { text, scope, links, evidence };
}

export function memoryAssertion(value: unknown) {
  const fields = assertionData(value);
  const stored = record(value).evidence as unknown[];
  return { ...fields, evidence: fields.evidence.map((source, i) => {
    const { accessEpoch } = record(stored[i]);
    if (typeof accessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(accessEpoch))
      throw new Error('记忆证据缺少访问代次。');
    return { ...source, accessEpoch: accessEpoch as Tick };
  }) };
}
