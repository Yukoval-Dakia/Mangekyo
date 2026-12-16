import { useEffect, useRef, useState } from 'react';
import { ApiError, formatLearnerError, requestId, type Settings } from '../api.ts';
import { selectedRoute } from '../model-route.ts';
import { assessRubric } from './api.ts';
import type { WorkbookV2Attempt } from './types.ts';

const CONCURRENCY = 2;

async function gradeQuestions(ids: readonly string[], signal: AbortSignal, grade: (id: string) => Promise<void>) {
  const queue = ids.values();
  async function worker() {
    while (!signal.aborted) {
      const item = queue.next();
      if (item.done) return;
      await grade(item.value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(ids.length, CONCURRENCY) }, worker));
}

// Each response is a whole-paper snapshot. Only its requested question is
// authoritative here: an older snapshot can arrive after another score.
function mergeQuestion(previous: WorkbookV2Attempt, incoming: WorkbookV2Attempt, id: string): WorkbookV2Attempt {
  if (previous.id !== incoming.id || previous.rev !== incoming.rev || previous.paperRev !== incoming.paperRev) return previous;
  const grade = incoming.assessments?.find(a => a.questionId === id);
  if (!grade) return previous;
  const feedback = incoming.feedback?.find(f => f.questionId === id);
  const steps = incoming.stepVerdicts?.[id];
  const replaceMembership = (prior: readonly string[] = [], next: readonly string[] = []) =>
    next.includes(id) ? [...new Set([...prior, id])] : prior.filter(item => item !== id);
  return {
    ...previous,
    assessments: [...(previous.assessments ?? []).filter(a => a.questionId !== id), grade],
    ...(feedback && previous.feedback && { feedback: previous.feedback.map(f => f.questionId === id ? feedback : f) }),
    correctionItemIds: replaceMembership(previous.correctionItemIds, incoming.correctionItemIds),
    correctedItemIds: replaceMembership(previous.correctedItemIds, incoming.correctedItemIds),
    ...(steps && { stepVerdicts: { ...previous.stepVerdicts, [id]: steps } }),
  };
}

export function useRubricGrading(scope: string) {
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState('');
  const [errors, setErrors] = useState(new Map<string, { message: string; unknown: boolean }>());
  useEffect(() => {
    setErrors(new Map());
    setProgress('');
    return () => active.current?.abort();
  }, [scope]);

  async function run(
    ids: readonly string[], settings: Settings, paperId: string, attempt: WorkbookV2Attempt,
    publish: (update: (previous: WorkbookV2Attempt) => WorkbookV2Attempt) => void,
  ) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const route = selectedRoute(settings);
    let graded = 0;
    let failed = 0;
    const status = () => `正在批改（已批 ${graded} / ${ids.length} 题${failed ? `，${failed} 题未完成` : ''}）…`;
    setProgress(status());
    setErrors(previous => {
      const next = new Map(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
    try {
      await gradeQuestions(ids, signal, async questionId => {
        try {
          const next = await assessRubric(paperId, attempt.id, {
            requestId: requestId(), questionId, consent: 'send-question-answer-rubric',
            providerBaseUrl: settings.baseUrl, ...(route ? { route } : {}),
            localOnly: settings.localZeroCost === true, accountRevision: settings.accountRevision,
          });
          if (signal.aborted) return;
          const incoming = next.attempts?.find(a => a.id === attempt.id);
          if (next.id !== paperId || !incoming || incoming.rev !== attempt.rev || incoming.paperRev !== attempt.paperRev) {
            controller.abort();
            throw new Error('作答版本已变化，请重新打开试卷。');
          }
          const grade = incoming.assessments?.find(a => a.questionId === questionId);
          if (grade) publish(previous => mergeQuestion(previous, incoming, questionId));
          if (!grade || (grade.verdict === 'pending' && !grade.critique)) throw new Error('暂未取得批改结果。');
          graded++;
        } catch (error) {
          if (signal.aborted) throw error;
          failed++;
          const message = formatLearnerError(error, '批改没有完成。');
          const unknown = error instanceof ApiError && error.code === 'grading_unknown';
          setErrors(previous => new Map(previous).set(questionId, { message, unknown }));
        }
        setProgress(status());
      });
    } finally {
      active.current = null;
      setProgress('');
    }
  }
  return { run, progress, errors };
}
