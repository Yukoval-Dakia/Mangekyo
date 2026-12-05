import { defineFact } from '@mangekyo/kernel';
import { playbook, playbookType, playbookValidUntil } from '../playbook.ts';

export default defineFact({
  type: playbookType,
  schema: {
    parse(value) {
      const data = playbook(value, { allowStatus: true });
      const validUntil = playbookValidUntil(data);
      return validUntil ? { ...data, valid_until: validUntil } : data;
    },
  },
});
