import { defineFact } from '@mangekyo/kernel';
import { isValidIsoDay } from '../views/validation.ts';
import { boundedText, object } from './common/fields.ts';

function organizerTask(input: unknown) {
  const value = object(input);
  const done = value.done;
  if (typeof done !== 'boolean') throw new Error('完成状态无效。');
  const title = boundedText(value.title, 240, '标题无效。').trim();
  const date = boundedText(value.date, 10, '日期无效。');
  if (!isValidIsoDay(date) || date < '1900-01-01' || date > '2200-12-31') throw new Error('请选择有效日期。');
  return { title, date, done } as const;
}

export default defineFact({
  type: 'activity.organizerTask',
  schema: { parse: organizerTask },
  correctableFields: () => ['/title', '/date', '/done'],
});
