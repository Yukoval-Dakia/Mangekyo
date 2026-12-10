import { useRef, useState } from 'react';
import { api, formatLearnerError, submissionId } from './api';
import { Disclosure } from './ui/Disclosure';

type Operation = 'add' | 'subtract' | 'multiply';
const OPERATIONS: readonly Operation[] = ['add', 'subtract', 'multiply'];

export function SealedPracticeAuthor() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ operation: Operation; requestId: string } | undefined>(undefined);

  async function open() {
    if (busy) return;
    // Reuse the pending request identity after a failure so a retry cannot mint a second paper.
    const attempt = pending.current ?? {
      operation: OPERATIONS[Math.floor(Math.random() * OPERATIONS.length)]!, requestId: submissionId(),
    };
    setError('');
    setBusy(true);
    try {
      const paper = await api<{ path: string }>('/papers/sealed-practice', {
        method: 'POST', body: { generate: true, operation: attempt.operation, requestId: attempt.requestId },
      });
      pending.current = undefined;
      location.assign(paper.path);
    } catch (caught) {
      pending.current = attempt;
      setError(formatLearnerError(caught, '无法打开整数练习，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Disclosure className="workbook-editor-block" summary="新建整数练习">
      <p className="field-help">随机生成一道整数运算题，交卷后立即判分。想练指定数字或指定运算，直接对同伴说一句即可。</p>
      <div><button type="button" className="tonal-button" disabled={busy} onClick={() => void open()}>{busy ? '正在打开…' : '来一道整数练习'}</button></div>
      {error && <p role="alert">{error}</p>}
    </Disclosure>
  );
}
