import { useState } from 'react';
import { api, ApiError, submissionId, type Turn } from '../api';
import { Button, runOptimisticUndoAction } from '../ui';

export function CompanionWriteReceipt({ item }: { item: NonNullable<Turn['writes']>[number] }) {
  const [action, setAction] = useState<'idle' | 'confirm' | 'pending' | 'withdrawn' | 'reverted' | 'changed' | 'missing'>('idle');
  const [problem, setProblem] = useState('');
  const question = item.question?.status === 'proposed' ? undefined : item.question;
  const saved = item.memory ?? item.observation ?? question;
  const label = item.memory ? '记忆' : question ? '题目' : '观察';
  const restoring = question && item.rev > 1;
  const restored = '题目修改已撤回，已恢复先前内容。';
  if (!saved) return <li><a href={'/materials/records/' + item.id}>{item.title}</a></li>;
  if (saved.status === 'reverted' || action === 'reverted') return <li role="status">{restored}</li>;
  if (saved.status === 'withdrawn' || action === 'withdrawn') return <li role="status">{label}已撤回</li>;
  const changed = question ? '题目或依据已变更，无法撤回。' : `${label}已更新，无法撤回先前记录。`;
  if (saved.status === 'changed' || action === 'changed') return <li role="status">{changed}</li>;
  if (saved.status !== 'saved' || !saved.undo_token || action === 'missing') return <li role="status">这条改动已超过可撤回时间。</li>;
  const token = saved.undo_token;
  async function withdraw() {
    if (action === 'pending') return;
    if (question && action !== 'confirm') return setAction('confirm');
    setAction('pending');
    setProblem('');
    await runOptimisticUndoAction({
      pendingMessage: `正在撤回${label}…`,
      successMessage: restoring ? restored : `${label}已撤回。`,
      errorMessage: error => {
        if (error instanceof ApiError && error.status === 409) {
          setAction('changed');
          return changed;
        }
        if (error instanceof ApiError && error.status === 404) {
          setAction('missing');
          return '这条改动已超过可撤回时间。';
        }
        setAction('idle');
        setProblem('暂时无法确认撤回结果，可以再试一次。');
        return '暂时无法确认撤回结果，可以再试一次。';
      },
      execute: async () => {
        const path = item.memory ? '/memory/claims/' : question ? '/workspace/questions/' : '/workspace/observations/';
        const body = question
          ? { undo_token: token, expectedRev: item.rev, confirmed: true, requestId: submissionId() }
          : { undo_token: token };
        const r = await api<{ status: string; ref: { id: string; rev: number } }>(
          path + encodeURIComponent(item.id) + '/undo', { method: 'POST', body },
        );
        const outcome = restoring ? 'reverted' : 'withdrawn';
        const rev = question && item.rev === 1 ? 1 : item.rev + 1;
        if (r.status !== outcome || r.ref.id !== item.id || r.ref.rev !== rev) throw new Error();
        setAction(outcome);
        return r;
      },
    });
  }
  return (
    <li className="saved-observation">
      {item.memory ? <strong>{item.title}</strong> : (
        <>
          <small>{question ? '题目草稿' : '学情观察 · 同伴推断'}</small>
          <strong><a href={'/materials/records/' + item.id}>{item.title}</a></strong>
          {item.observation?.status === 'saved' && <p>{item.observation.text}</p>}
        </>
      )}
      {action === 'confirm' && (
        <>
          <p>{restoring ? '撤回这次修改并恢复上一版题目？' : '撤回这道新题并停止所有发放？'}</p>
          <Button variant="tonal" size="sm" onClick={() => setAction('idle')}>取消</Button>
        </>
      )}
      <Button variant="tonal" size="sm" disabled={action === 'pending'} onClick={withdraw}>
        {action === 'pending' ? '正在撤回…' : action === 'confirm' ? '确认撤回' : `撤回${label}`}
      </Button>
      {problem && <span role="alert">{problem}</span>}
    </li>
  );
}

export function TurnConsentControl({
  turnId,
  grant,
  reload,
}: {
  turnId: string;
  grant: NonNullable<Turn['backgroundUnderstanding']>;
  reload: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [withdrawnRev, setWithdrawnRev] = useState<number>();
  async function revoke() {
    if (pending) return;
    setPending(true);
    setNotice('');
    try {
      await api('/memory/claims/sources/' + encodeURIComponent(turnId) + '/revoke', {
        method: 'POST',
        body: { expectedRev: grant.rev, purpose: 'background-research' },
      });
      setWithdrawnRev(grant.rev);
    } catch (error) {
      setNotice(error instanceof ApiError && error.status === 409 ? '这条消息的授权已更新，正在刷新。' : '暂时无法确认撤回结果，请重试。');
    } finally {
      reload();
      setPending(false);
    }
  }
  return (
    <span>
      {grant.allowed && withdrawnRev !== grant.rev
        ? <Button variant="text" size="sm" disabled={pending} onClick={revoke}>{pending ? '正在撤回…' : '停止本条后台整理'}</Button>
        : '本条不参与后台整理'}
      {notice && grant.allowed && <span role="status"> {notice}</span>}
    </span>
  );
}
