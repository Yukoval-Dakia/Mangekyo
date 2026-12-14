import { defineFact } from '@mangekyo/kernel';
import { normalizeTriageTier, triagePolicyType } from '../views/triage-policy.ts';
import { instant, object, oneOf, optionalNumbers, strategicValue, text } from './common/fields.ts';
import { integer } from '../views/validation.ts';

const parse = strategicValue(row => {
  if (!Array.isArray(row.entries)) throw new Error('需要战略分层列表。');
  const entries = row.entries.map(input => {
    const item = object(input);
    const tier = normalizeTriageTier(item.tier);
    if (!tier) throw new Error('需要有效的战略分层。');
    return {
      scopeId: text(item.scopeId), tier, updatedAt: instant(item.updatedAt), ...optionalNumbers(item, ['roiScore']),
      ...(typeof item.label === 'string' ? { label: item.label } : {}),
      ...(typeof item.subjectId === 'string' ? { subjectId: item.subjectId } : {}),
      ...(typeof item.capBoundary === 'string' ? { capBoundary: item.capBoundary } : {}),
      ...(typeof item.revisitCondition === 'string' ? { revisitCondition: item.revisitCondition } : {}),
      ...(item.source === undefined ? {} : { source: oneOf(item.source, ['companion_utterance', 'stop_loss_proposal', 'manual']) }),
    };
  });
  return { entries, maxFocusFronts: integer(row.maxFocusFronts, 1, 3) };
});

export default defineFact({ type: triagePolicyType, schema: { parse } });
