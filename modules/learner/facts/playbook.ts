import { defineFact } from '@mangekyo/kernel';
import { playbookType } from '../views/playbook-values.ts';
import { parsePlaybook, withPlaybookExpiry } from './playbook/values.ts';

export default defineFact({
  type: playbookType,
  schema: { parse: value => withPlaybookExpiry(parsePlaybook(value)) },
});
