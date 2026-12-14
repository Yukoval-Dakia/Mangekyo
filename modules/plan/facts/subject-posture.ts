import { defineFact } from '@mangekyo/kernel';
import { normalizeSubjectPosture, subjectPostureType } from '../views/capacity-ledger.ts';
import { object, optionalNumbers, strategicValue, text } from './common/fields.ts';

const parse = strategicValue(row => {
  if (!Array.isArray(row.subjects)) throw new Error('需要学科安排。');
  const subjects = row.subjects.map(input => {
    const item = object(input);
    const posture = normalizeSubjectPosture(item.posture);
    if (!posture) throw new Error('无效的学科姿态。');
    return {
      subjectId: text(item.subjectId), label: text(item.label), posture,
      ...optionalNumbers(item, ['requiredHours', 'requiredWeeklyMinutes', 'maintenanceHours', 'roiScore']),
    };
  });
  return { subjects };
});

export default defineFact({ type: subjectPostureType, schema: { parse } });
