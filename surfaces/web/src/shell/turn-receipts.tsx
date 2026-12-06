import { useState } from 'react';
import { api, ApiError, type Turn } from '../api';
import { Button, runOptimisticUndoAction } from '../ui';

export function CompanionWriteReceipt({ item }: { item: NonNullable<Turn['writes']>[number] }) {
  const [action, setAction] = useState<'idle' | 'pending' | 'withdrawn' | 'changed' | 'missing'>('idle');
  const [problem, setProblem] = useState('');
  const saved = item.memory ?? item.observation;
  const label = item.memory ? '记忆' : '观察';
  if (!saved) return <li><a href={'/materials/records/' + item.id}>{item.title}</a></li>;
  if (saved.status === 'withdrawn' || action === 'withdrawn') return <li role="status">{label}已撤回</li>;
  if (saved.status === 'changed' || action === 'changed' || action === 'missing') {
    return <li role="status">{action === 'missing' ? '撤回凭据已失效。' : `${label}已更新，无法撤回先前记录。`}</li>;
  }
  const token = saved.undo_token;
  async function withdraw() {
    setAction('pending');
    setProblem('');
    await runOptimisticUndoAction({
      pendingMessage: `正在撤回${label}…`,
      successMessage: `${label}已撤回。`,
      errorMessage: error => {
        if (error instanceof ApiError && error.status === 409) {
          setAction('changed');
          return `${label}已更新，无法撤回先前记录。`;
        }
        if (error instanceof ApiError && error.status === 404) {
          setAction('missing');
          return '撤回凭据已失效。';
        }
        setAction('idle');
        setProblem('暂时无法确认撤回结果，可以再试一次。');
        return '暂时无法确认撤回结果，可以再试一次。';
      },
      execute: async () => {
        const r = await api<{ status: string; ref: { id: string; rev: number } }>(
          (item.memory ? '/memory/claims/' : '/workspace/observations/') + item.id + '/undo',
          { method: 'POST', body: { undo_token: token } },
        );
        if (r.status !== 'withdrawn' || r.ref.id !== item.id || r.ref.rev !== item.rev + 1) throw new Error();
        setAction('withdrawn');
        return r;
      },
    });
  }
  return (
    <li className="saved-observation">
      {item.memory ? <strong>{item.title}</strong> : (
        <>
          <small>学情观察 · 同伴推断</small>
          <strong><a href={'/materials/records/' + item.id}>{item.title}</a></strong>
          {'text' in saved && <p>{saved.text}</p>}
        </>
      )}
      <Button variant="tonal" size="sm" disabled={action === 'pending'} onClick={withdraw}>
        {action === 'pending' ? '正在撤回…' : `撤回${label}`}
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
