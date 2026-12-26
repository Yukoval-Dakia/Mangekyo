import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { invalidateOriginal, verifiedOriginal, watchOriginal } from '../materials-v2/source-revision';
import { api, ApiError, formatLearnerError, requestId, type StudyAttachment } from '../api';
import { Button } from '../ui';
import type { SourceAsk } from './desk-lens-events';

const prompts = {
  compare: '这段和我的活教材哪里不一样？',
  premise: '这里暗含了什么没明说的前提？',
  quote: '只把这句原话收进我的活教材',
};
type Action = keyof typeof prompts;
type Page = { id: string; rev: number; title: string; position: string };
type Result =
  | { kind: 'choose'; pages: Page[] }
  | { kind: 'compare'; title: string; pageId: string; pageRev: number; passage: string | null; difference?: { kind: string; action: string } | null }
  | { kind: 'proposed'; title: string; position: string; pageId: string; proposalId: string }
  | { kind: 'premise'; attachment: StudyAttachment };

export function SourceInquiry({ source, busy, recipient, onAsk, ask }: {
  source: SourceAsk; busy: boolean; recipient: string | null;
  ask: Ref<(question: string) => Promise<void>>;
  onAsk: (prompt: string, attachment: StudyAttachment) => Promise<boolean>;
}) {
  const [action, setAction] = useState<Action>();
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [scope, setScope] = useState<'selection-only' | 'authorized'>('selection-only');
  const [proposal, setProposal] = useState<Extract<Result, { kind: 'proposed' }>>();
  const controller = useRef<AbortController | null>(null);
  const [intent] = useState(requestId);
  const [stale, setStale] = useState<'checking' | 'ready' | 'blocked'>();
  useLayoutEffect(() => {
    const stop = watchOriginal(source.id, () => {
      controller.current?.abort();
      setStale('checking');
    });
    const checked = (event: Event) => {
      const { id, enabled } = (event as CustomEvent<{ id: string; enabled: boolean }>).detail;
      if (id === source.id) setStale(prev => prev && (enabled ? 'ready' : 'blocked'));
    };
    window.addEventListener(verifiedOriginal.name, checked);
    return () => {
      stop();
      controller.current?.abort();
      window.removeEventListener(verifiedOriginal.name, checked);
    };
  }, [source.id]);
  useImperativeHandle(ask, () => question => run('premise', undefined, question));
  const sentence = source.quote.split(/(?<=[。！？!?])|(?<=\.)\s+|\r?\n/u)[0]!;
  async function run(next: Action, page?: Page, question = prompts.premise) {
    if (stale || busy || controller.current || (next === 'premise' && !recipient)) return;
    const abort = new AbortController();
    controller.current = abort;
    setAction(next);
    setPending(true);
    setError('');
    setResult(undefined);
    try {
      const response = await api<Result>(`/materials/${encodeURIComponent(source.id)}/interrogate`, {
        method: 'POST', signal: abort.signal, body: {
          ...source, action: next, requestId: intent, quote: next === 'quote' ? sentence : source.quote,
          ...(next === 'premise' && { scope }),
          ...(page && { pageId: page.id, pageRev: page.rev }),
          ...(!page && next === 'quote' && result?.kind === 'compare' &&
            { pageId: result.pageId, pageRev: result.pageRev }),
        },
      });
      if (abort.signal.aborted) return;
      if (response.kind === 'proposed') setProposal(response);
      else if (response.kind === 'premise') {
        const { id, text, title, mode, inquiry } = response.attachment;
        if (next !== 'premise' || id !== source.id || text !== source.quote || mode !== 'ask' ||
            inquiry?.scope !== scope || inquiry.start !== source.start ||
            inquiry.materialRev !== source.materialRev || inquiry.intakeRev !== source.intakeRev) {
          throw new Error('追问范围已变化，请重新选择原话。');
        }
        const { start, materialRev, intakeRev } = inquiry;
        const selected = {
          id, text, mode, title: scope === 'selection-only' ? '原文选段' : title,
          inquiry: { scope, start, materialRev, ...(intakeRev !== undefined && { intakeRev }) },
        };
        if (!await onAsk(question, selected)) setError('问题未能送达，请核对同伴设置后重试。');
      } else setResult(response);
    } catch (reason) {
      if (abort.signal.aborted) return;
      if (reason instanceof ApiError && (reason.code === 'source_revision_changed' || [403, 404].includes(reason.status)))
        invalidateOriginal(source.id);
      else setError(formatLearnerError(reason, '请重新打开原件并选取原话。'));
    } finally {
      controller.current = null;
      if (!abort.signal.aborted) setPending(false);
    }
  }

  if (stale) return <section className="source-inquiry" role="status">
    {stale === 'ready' ? '已更新原件，请在正文重新选段。'
      : stale === 'blocked' ? '原件暂时不可用，请核对用途。' : '正在核实原件，旧选段已停用。'}
    {stale !== 'ready' && <Button variant="text" onClick={() => invalidateOriginal(source.id)}>重新核实</Button>}
  </section>;
  return <section className="source-inquiry" aria-label="追问原文">
    <blockquote>{source.quote}</blockquote>
    <small>{recipient ? `提问时将问题和以上选段发送给${recipient}。` : '请先在设置中确认同伴模型。'}</small>
    <label>提问范围
      <select value={scope} disabled={busy || pending}
        onChange={e => setScope(e.target.value === 'authorized' ? 'authorized' : 'selection-only')}>
        <option value="selection-only">仅发选句</option>
        <option value="authorized">结合已授权背景</option>
      </select>
    </label>
    <small>{scope === 'selection-only'
      ? '不含原件题名，不读取个人背景或历史对话。'
      : '包含原件题名，允许同伴参考已授权的学习资料和过往记录。'}</small>
    {(['compare', 'premise', 'quote'] as const).map(key =>
      <Button key={key} variant="tonal" size="sm" onClick={() => void run(key)}
        disabled={busy || pending || (key === 'quote' && Boolean(proposal)) || (key === 'premise' && !recipient)}>
        {prompts[key]}
      </Button>)}
    {sentence !== source.quote && <small>摘入首句「{sentence}」。想换一句，可以在原文中选取。</small>}
    <small>对照教材和摘入原话均不发送给模型。</small>
    <div role="status">
      {pending && '正在核对选段…'}
      {error}
      {result?.kind === 'choose' && action && (result.pages.length
        ? <>要用哪一页？{result.pages.map((page, i) =>
          <div key={page.id}>
            <Button variant="text" size="sm" onClick={() => void run(action, page)}>
              {i + 1}. {page.title}{action === 'quote' && ` · ${page.position}`}
            </Button>
            <a href={'/textbooks/page#textbook=' + encodeURIComponent(page.id)} target="_blank" rel="noopener noreferrer"
              aria-label={`核对第 ${i + 1} 本《${page.title}》`}>核对教材</a>
          </div>)}<Button variant="text" size="sm" onClick={() => setResult(undefined)}>取消选择</Button></>
        : '还没有可用于教学的活教材页，请先在教材架创建或授权一页。')}
      {result?.kind === 'compare' && <>
        <strong>对照《{result.title}》</strong>
        {result.passage ? <>
          <blockquote>{result.passage}</blockquote>
          {result.difference
            ? <p>{result.difference.kind === 'scope_difference' ? '适用范围不同。' : '同一条件下的结论冲突。'}{result.difference.action}</p>
            : source.quote === result.passage ? '两处原话相同。' : '两处表述不同。先核对适用条件，再判断结论是否冲突。'}
        </> : <p>没有定位到能与这段原话直接对照的教材段落。</p>}
      </>}
      {proposal && <p>黄灯待审 · 已向<a href={`/textbooks/page#textbook=${proposal.pageId}`}>《{proposal.title}》</a>
        提交原话，拟放在{proposal.position}。确认前不会修改正文。</p>}
    </div>
  </section>;
}
