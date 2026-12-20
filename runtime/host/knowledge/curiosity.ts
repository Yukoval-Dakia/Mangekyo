import { listEffectReceipts, readObjectCatalog, type ReadTransaction } from '@mangekyo/kernel/host-api';
import openQuestion from '@mangekyo/module-learner/facts/open-question';
import {
  assertCuriosityFields, assertCuriosityWildernessPure, CURIOSITY_PURPOSE, isCuriosityIsolated, selectCuriosityEcho, type CuriosityNote,
} from '@mangekyo/module-learner/views/curiosity-isolation';
import { campaignArcType } from '@mangekyo/module-plan/views/campaign-arc';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { extractStrategicStateFromFacts } from '@mangekyo/module-plan/views/strategic-alignment';
import { asRecord, isValidIsoDay, localDay } from '@mangekyo/module-plan/views/validation';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { stableId } from '../core/identity.ts';

export const curiosityOwner = (learner: string) => stableId('curiosity-wilderness-v1', learner);
export const cooldownLabel = 'curiosity-echo-dismissed';

export async function readQuietHours(tx: ReadTransaction, now: number, timeZone?: string) {
  const [care, rows] = await Promise.all([
    readCarePauseStatus(tx, now),
    readObjectCatalog(tx, {
      types: [campaignArcType, planRuleType, 'plan.goal', 'activity.studyGoal'], purpose: 'storage', order: 'changed_desc',
    }),
  ]);
  const facts = rows.map(row => ({ ...row, data: asRecord(row.data) }));
  const { exams } = extractStrategicStateFromFacts(facts, []);
  const dates = facts.filter(row => row.type === 'plan.goal' || row.type === 'activity.studyGoal')
    .flatMap(({ data }) => [data.examDate, data.deadline, data.targetDate]);
  const asOf = new Date(now).toISOString();
  const today = timeZone ? localDay(asOf, timeZone) ?? asOf.slice(0, 10) : asOf.slice(0, 10);
  let hoursToNearestExam: number | null = null;
  for (const date of [...dates, ...exams.map(exam => exam.date)]) {
    if (typeof date !== 'string') continue;
    // A date-only milestone stays quiet through the exam day.
    const hours = isValidIsoDay(date) && (timeZone || date === today)
      ? (Date.parse(date) - Date.parse(today)) / 3_600_000
      : (Date.parse(date) - now) / 3_600_000;
    if (hours >= 0 && (hoursToNearestExam === null || hours < hoursToNearestExam)) hoursToNearestExam = hours;
  }
  return { carePaused: care.active, hoursToNearestExam };
}

export async function readOpenQuestions(tx: ReadTransaction) {
  const rows = await readObjectCatalog(tx, {
    types: [openQuestion.type], purpose: CURIOSITY_PURPOSE, order: 'changed_desc',
  });
  return rows.flatMap(row => {
    if (!isCuriosityIsolated(row) || row.purpose.length !== 1 || row.purpose[0] !== CURIOSITY_PURPOSE) return [];
    try {
      assertCuriosityFields(asRecord(row.data));
      return [{ id: row.id, rev: row.currentRev, purpose: row.purpose, ...openQuestion.schema.parse(row.data) }];
    } catch { return []; }
  });
}

export async function readCuriosity(tx: ReadTransaction, keywords: readonly string[], requestedHours?: number | null) {
  const now = new Date();
  const [questions, receipts, quiet] = await Promise.all([
    readOpenQuestions(tx),
    listEffectReceipts(tx, {
      ownerKind: 'session', ownerId: curiosityOwner(tx.learner), labels: ['curiosity-note', cooldownLabel],
    }),
    readQuietHours(tx, now.getTime()),
  ]);
  const legacy: CuriosityNote[] = [];
  let lastEchoAtIso: string | null = null;
  for (const row of receipts) {
    if (row.state !== 'done') continue;
    if (row.label === cooldownLabel) {
      const at = asRecord(row.result).at;
      if (typeof at === 'string' && (!lastEchoAtIso || at > lastEchoAtIso)) lastEchoAtIso = at;
    } else if (isCuriosityIsolated({ value: row.result })) {
      try { legacy.push(assertCuriosityWildernessPure(row.result)); }
      catch { /* Malformed historical notes cannot block a textbook or classroom read. */ }
    }
  }
  const active = questions.filter(q => q.status === 'active');
  const hoursToNearestExam = requestedHours == null ? quiet.hoursToNearestExam
    : Math.min(requestedHours, quiet.hoursToNearestExam ?? Infinity);
  const echo = selectCuriosityEcho([...active, ...legacy], {
    keywords, nowIso: now.toISOString(), lastEchoAtIso, hoursToNearestExam, carePaused: quiet.carePaused,
  });
  return { echo, active, legacy };
}
