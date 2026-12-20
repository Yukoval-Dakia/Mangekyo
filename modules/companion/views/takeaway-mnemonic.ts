import { factId, type FactId, type Revision, type Tick } from '@mangekyo/kernel';
import { saveOwnWordsTakeawayInput } from '@mangekyo/module-activity/views/takeaway-values';
import { isPositiveRevision, isTick, isUlid } from '@mangekyo/module-activity/views/validation';

export const saveTakeawayMnemonicCommand = 'companion.saveTakeawayMnemonic';

export type TakeawayQuoteSource = Readonly<{
  id: FactId;
  rev: Revision;
  accessEpoch: Tick;
  start: number;
  end: number;
}>;

function parseQuoteSource(raw: unknown): TakeawayQuoteSource {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('助记必须绑定学习者逐字原话位置。');
  }
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || !isUlid(row.id)) throw new Error('原话来源标识无效。');
  if (!isPositiveRevision(row.rev)) throw new Error('原话来源版本无效。');
  if (!isTick(row.accessEpoch)) throw new Error('原话来源代次无效。');
  const start = row.start;
  const end = row.end;
  if (
    typeof start !== 'number' || typeof end !== 'number' ||
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
    start < 0 || end <= start
  ) {
    throw new Error('原话逐字切片位置无效。');
  }
  return {
    id: factId(row.id),
    rev: row.rev as Revision,
    accessEpoch: row.accessEpoch,
    start,
    end,
  };
}

export function saveTakeawayMnemonicInput(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('助记保存参数无效。');
  }
  const row = input as Record<string, unknown>;
  const { quoteSource, ...rest } = row;
  return {
    ...saveOwnWordsTakeawayInput(rest),
    quoteSource: parseQuoteSource(quoteSource),
  };
}
