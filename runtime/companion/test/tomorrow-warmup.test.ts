import { expect, it } from 'vitest';
import type { FactSnapshot } from '../../../kernel/src/index.ts';
import { todayCompletion, todayPaper, todaySettings } from '../../../modules/activity/today-values.ts';
import { projectOrganizerCandidatesForDay } from '../../knowledge/organizer.ts';
import {
  gradeWorkbook,
  workbookAttemptType,
  workbookGradingVersion,
  workbookPaper,
  workbookPaperType,
} from '../../../modules/activity/workbook-values.ts';
import { TomorrowWarmupConflict, type PlanRule } from '../../../modules/plan/rules.ts';
import { resolveTomorrowWarmupPreview, tomorrowWarmupDay } from '../../../modules/plan/today-host-extras.ts';
import { translateOrganizerError } from '../../knowledge/organizer.ts';
import { RequestError } from '../sessions.ts';

function makeFact(id: string, rev: number, type: string, value: unknown): FactSnapshot {
  return {
    ref: { id, rev },
    type,
    value,
    createdAt: '2026-11-29T01:00:00Z',
    updatedAt: '2026-11-29T01:00:00Z',
    accessEpoch: 1,
  } as unknown as FactSnapshot;
}

it('re-projects paper completion state for tomorrow so completed today papers still surface and stay locked for tomorrow warmup', () => {
  const now = '2026-11-29T02:00:00Z';
  const timeZone = 'Asia/Shanghai';
  const { dayOf } = todaySettings(new URLSearchParams({ timeZone }), now);
  const today = dayOf(now);
  const tomorrowTarget = tomorrowWarmupDay(now, timeZone);

  const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const savedAt = '2026-11-28T10:00:00.000Z';
  const paper = workbookPaper({
    title: '单题热身卷',
    savedAt,
    questions: [
      { id: 'q1', prompt: '1 + 1 = ?', kind: 'numeric', answer: 2, tolerance: 0, unit: null, explanation: null },
    ],
  });
  const graded = gradeWorkbook(paper, { q1: '2' });
  const paperFact = makeFact(paperId, 1, workbookPaperType, paper);
  const attemptFact = makeFact('01ARZ3NDEKTSV4RRFFQ69G5FAW', 1, workbookAttemptType, {
    paperId,
    requestId: 'req-tomorrow-warmup-1',
    submittedAt: '2026-11-29T01:30:00.000Z',
    gradingVersion: workbookGradingVersion,
    paper,
    answers: graded.answers,
    feedback: graded.feedback,
  });

  const todayCompleted = new Set<string | null>([todayCompletion(attemptFact, today, dayOf)]);
  const tomorrowCompleted = new Set<string | null>([todayCompletion(attemptFact, tomorrowTarget.day, dayOf)]);

  const todayCandidates = projectOrganizerCandidatesForDay([paperFact], todayCompleted, today, now, [], [], [], todayPaper);
  expect(todayCandidates).toHaveLength(1);
  expect(todayCandidates[0]?.state).toBe('completed');
  expect(todayCandidates[0]?.date).toBe(today);

  const tomorrowCandidates = projectOrganizerCandidatesForDay([paperFact], tomorrowCompleted, tomorrowTarget.day, tomorrowTarget.startsAt, [], [], [], todayPaper);
  expect(tomorrowCandidates).toHaveLength(1);
  expect(tomorrowCandidates[0]?.state).toBeUndefined();

  const baseInput = {
    now,
    timeZone,
    includeBuiltinPacks: false,
    candidates: tomorrowCandidates,
    constraints: { budget_min: null, locks: [], deadlines: [] },
  };

  expect(resolveTomorrowWarmupPreview(now, timeZone, false, { ...baseInput, rules: [] })).toMatchObject({
    state: 'suggested',
    day: tomorrowTarget.day,
    activityId: `${paperId}@1`,
    minutes: 3,
  });

  const lockRule: PlanRule = {
    kind: 'lock',
    date: tomorrowTarget.day,
    activityId: `${paperId}@1`,
    warmup: { timeZone, open: { kind: 'activity', id: paperId, rev: 1 } },
  };
  expect(resolveTomorrowWarmupPreview(now, timeZone, false, { ...baseInput, rules: [lockRule] })).toMatchObject({
    state: 'locked',
    day: tomorrowTarget.day,
    activityId: `${paperId}@1`,
    minutes: 3,
  });
});

it('translates TomorrowWarmupConflict into HTTP 409 RequestError so client clears pending rule state', () => {
  const translated = translateOrganizerError(new TomorrowWarmupConflict('热身活动版本已变化。'));
  expect(translated).toBeInstanceOf(RequestError);
  expect((translated as RequestError).status).toBe(409);
  expect(translated.message).toBe('热身活动版本已变化。');
});
