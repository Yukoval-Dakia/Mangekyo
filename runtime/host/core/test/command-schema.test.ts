import { expect, it } from 'vitest';
import { loadedCommandSchema, studioModule } from '../identity.ts';

it('loads only the two legacy task command names registered by plan', async () => {
  const plan = await studioModule('plan');
  const other = { ...plan, definition: (await studioModule('activity')).definition };
  for (const type of ['activity.organizerCreateTask', 'activity.organizerSetTaskDone']) {
    expect(loadedCommandSchema(plan, type).schema).toBe(plan.commands.get(type)?.schema);
    expect(() => loadedCommandSchema(other, type)).toThrow('incompatible command');
  }
  expect(() => loadedCommandSchema(plan, 'activity.organizerCreateTask2')).toThrow('incompatible command');
});
