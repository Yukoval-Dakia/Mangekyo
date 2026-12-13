import { useState } from 'react';
import { Button, runOptimisticUndoAction } from '../ui';
import { postCognitiveRebuttal, undoCognitiveRebuttal } from './memory-overview-data';

type Declaration = Parameters<typeof postCognitiveRebuttal>[0];

export function recordCorrection(body: Declaration, message: string, onUndo: () => void) {
  return runOptimisticUndoAction({
    pendingMessage: '正在记下…',
    successMessage: message,
    errorMessage: '这次没能记下，请稍后再试。',
    execute: () => postCognitiveRebuttal(body),
    getUndoToken: receipt => receipt.undo_token,
    onUndo: async (_, receipt) => {
      await undoCognitiveRebuttal({ id: receipt.ref.id, undoToken: receipt.undo_token });
      onUndo();
    },
  });
}

export function AnswerCorrection({
  conceptId, targetSubmissionId, guessed = false, onChange,
}: {
  conceptId: string; targetSubmissionId?: string | undefined; guessed?: boolean;
  onChange?: (() => void) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  if (!conceptId.trim() || (guessed && !targetSubmissionId)) return null;

  async function record() {
    if (busy || saved) return;
    setBusy(true);
    const result = await recordCorrection({
      conceptId, kind: guessed ? 'lucky_guess' : 'execution_slip',
      ...(targetSubmissionId ? { targetSubmissionId } : {}),
    }, guessed ? '记下了，这次猜对了，原来的得分不变。' : '记下了，这次是手滑，原来的错题还在。', () => {
      setSaved(false);
      onChange?.();
    });
    setBusy(false);
    if (result.ok) {
      setSaved(true);
      onChange?.();
    }
  }

  return (
    <Button variant="text" size="sm" loading={busy} disabled={saved}
      title={guessed ? undefined : '写错了或看错了条件'} onClick={() => void record()}>
      {saved ? '已记下' : guessed ? '其实是蒙的 / 还不太稳' : '那次只是手滑'}
    </Button>
  );
}

export function submissionTarget(attemptId: string | undefined, questionId: string) {
  return attemptId && questionId ? `${attemptId}#${questionId}` : undefined;
}
