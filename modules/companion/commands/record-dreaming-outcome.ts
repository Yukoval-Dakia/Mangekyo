import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { readForCreation } from './research/current-fact.ts';
import { dreamingRecord } from '../facts/research/dreaming.ts';
import { isNonEmptyStr, optionalRev, requireObj, toJson } from '../facts/shared/values.ts';
import {
  dreamingOutcomeState, dreamingOutcomeType, MAX_DREAMING_OUTCOME_WINDOW, recordDreamingOutcomeCommand, type DreamingOutcomeState,
} from '../views/dreaming-outcome.ts';
import { researchPurpose } from '../views/research.ts';

function parseRecordDreamingOutcomeInput(value: unknown) {
  const raw = requireObj(value, 'Dreaming 记录指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('Dreaming 记录缺少稳定标识。');
  const record = dreamingRecord(raw.record as Record<string, unknown> | undefined);
  if (!record) throw new Error('Dreaming 记录缺少结算字段。');
  const existingRev = optionalRev(raw.existingRev);
  return { id, record, ...(existingRev !== undefined ? { existingRev } : {}) };
}

/** Append one settled cycle outcome; read-modify-write under the learner lock keeps the window monotonic. */
export default defineCommand({
  type: recordDreamingOutcomeCommand,
  destructive: false,
  schema: { parse: parseRecordDreamingOutcomeInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = factId(input.id);
    const fact = await readForCreation(ctx.read, id);
    if (fact && fact.type !== dreamingOutcomeType) throw new Error('Dreaming 状态标识被其他对象占用。');
    const history = fact ? dreamingOutcomeState(fact.value).outcomes : [];
    const data = toJson<DreamingOutcomeState>({
      outcomes: [...history, input.record].slice(-MAX_DREAMING_OUTCOME_WINDOW),
      outcomeVersion: 1,
    });
    return fact === null
      ? [{ kind: 'create', id, factType: dreamingOutcomeType, purpose: ['storage', researchPurpose], data }]
      : [{ kind: 'revise', id, expectedRev: fact.ref.rev, data }];
  },
});
