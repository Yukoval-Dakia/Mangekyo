import { defineFact } from '@mangekyo/kernel';
import { campaignArcType, normalizeCampaignArcPhase } from '../views/campaign-arc.ts';
import { date, object, optionalNumbers, strategicValue, text } from './common/fields.ts';

const parse = strategicValue(row => {
  const manualOverride = normalizeCampaignArcPhase(row.manualOverride);
  if (row.manualOverride != null && !manualOverride) throw new Error('无效的备考阶段。');
  if (row.exams !== undefined && !Array.isArray(row.exams)) throw new Error('需要考试列表。');
  if (row.dormantScopes !== undefined && !Array.isArray(row.dormantScopes)) throw new Error('需要暂缓范围列表。');
  const data = {
    ...('manualOverride' in row ? { manualOverride } : {}),
    ...optionalNumbers(row, ['weeklyAvailableHours', 'weeksRemaining']),
    ...(typeof row.semesterSwitched === 'boolean' ? { semesterSwitched: row.semesterSwitched } : {}),
    ...(row.exams ? { exams: row.exams.map(input => {
      const exam = object(input);
      return {
        ref: text(exam.ref), date: date(exam.date),
        ...(typeof exam.title === 'string' ? { title: exam.title } : {}),
        ...(typeof exam.major === 'boolean' ? { major: exam.major } : {}),
      };
    }) } : {}),
    ...(row.dormantScopes ? { dormantScopes: row.dormantScopes.map(input => {
      const scope = object(input);
      return {
        scopeId: text(scope.scopeId), ...optionalNumbers(scope, ['wakeupDaysBeforeExam']),
        ...(typeof scope.label === 'string' ? { label: scope.label } : {}),
        ...(typeof scope.semesterTag === 'string' ? { semesterTag: scope.semesterTag } : {}),
      };
    }) } : {}),
  };
  if (!Object.keys(data).length) throw new Error('缺少备考安排。');
  return data;
});

export default defineFact({ type: campaignArcType, schema: { parse } });
