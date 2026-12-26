import { defineCommand, factId } from '@mangekyo/kernel';
import rule from '../facts/rule.ts';
import { object, text } from '../facts/common/fields.ts';
import { dayDistance } from '../views/validation.ts';

export default defineCommand({
  type: 'plan.recordSchoolRule',
  destructive: false,
  requiredPurpose: 'storage',
  schema: {
    parse(input: unknown) {
      const raw = object(input);
      const data = rule.schema.parse(raw.data);
      const local = data.kind === 'rest' || (data.kind === 'progress' && data.change);
      if (raw.expectedRev !== null || (data.kind !== 'schoolwork' && data.kind !== 'storm' &&
          !(local && raw.learnerAuthorized === true))) throw new Error('仅限获准的校内局部安排。');
      if (data.kind === 'storm' && dayDistance(data.date, data.until) > 2)
        throw new Error('临时保护最多覆盖三天。');
      if (data.kind === 'schoolwork' && (data.minutes < 5 || data.minutes > 240))
        throw new Error('校内作业时长超出范围。');
      return { id: factId(text(raw.id)), data };
    },
  },
  write: (_ctx, { id, data }) => [{ kind: 'create', id, factType: rule.type, data, purpose: ['storage'] }],
});
