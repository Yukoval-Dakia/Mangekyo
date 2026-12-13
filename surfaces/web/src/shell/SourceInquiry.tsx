import { useEffect, useRef, useState } from 'react';
import { api, formatLearnerError, requestId, type StudyAttachment } from '../api';
import { Button } from '../ui';
import type { SourceAsk } from './desk-lens-events';

const prompts = {
  compare: '这段和我的活教材哪里不一样？',
  premise: '这里暗含了什么没明说的前提？',
  quote: '只把这句原话收进我的活教材',
};
type Action = keyof typeof prompts;
type Page = { id: string; rev: number; title: string };
type Result =
  | { kind: 'choose'; pages: Page[] }
  | { kind: 'compare'; title: string; passage: string | null; difference?: { kind: string; action: string } | null }
  | { kind: 'proposed'; title: string; pageId: string; proposalId: string }
  | { kind: 'premise'; attachment: StudyAttachment };

export function SourceInquiry({ source, busy, recipient, onAsk }: {
  source: SourceAsk; busy: boolean; recipient: string | null;
  onAsk: (prompt: string, attachment: StudyAttachment) => Promise<boolean>;
}) {
  const [action, setAction] = useState<Action>();
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [proposal, setProposal] = useState<Extract<Result, { kind: 'proposed' }>>();
  const controller = useRef<AbortController | null>(null);
  const [intent] = useState(requestId);
  useEffect(() => () => controller.current?.abort(), []);
  const sentence = source.quote.split(/(?<=[。！？!?])|(?<=\.)\s+|\r?\n/u)[0]!;
  async function run(next: Action, page?: Page) {
    if (busy || controller.current) return;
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
          ...(page && { pageId: page.id, pageRev: page.rev }),
        },
      });
      if (abort.signal.aborted) return;
      if (response.kind === 'proposed') setProposal(response);
      else if (response.kind === 'premise') {
        if (!await onAsk(prompts.premise, response.attachment)) setError('问题未能送达，请核对同伴设置后重试。');
      } else setResult(response);
    } catch (reason) {
      if (!abort.signal.aborted) setError(formatLearnerError(reason, '请重新打开原件并选取原话。'));
    } finally {
      controller.current = null;
      if (!abort.signal.aborted) setPending(false);
    }
  }

  return <section className="source-inquiry" aria-label="追问原文">
    <blockquote>{source.quote}</blockquote>
    {(['compare', 'premise', 'quote'] as const).map(key =>
      <Button key={key} variant="tonal" size="sm" onClick={() => void run(key)}
        disabled={busy || pending || (key === 'quote' && Boolean(proposal)) || (key === 'premise' && !recipient)}>
        {prompts[key]}
      </Button>)}
    {sentence !== source.quote && <small>摘入首句「{sentence}」。想换一句，可以在原文中选取。</small>}
    <small>{recipient ? `追问前提时，仅将这段原话随问题发送给${recipient}。` : '请先在设置中确认同伴模型，再追问隐含前提。'}</small>
    <div role="status">
      {pending && '正在核对选段…'}
      {error}
      {result?.kind === 'choose' && action && (result.pages.length
        ? <>要用哪一页？{result.pages.map(page =>
          <Button key={page.id} variant="text" size="sm" onClick={() => void run(action, page)}>{page.title}</Button>)}</>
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
        提交原话，确认前不会修改正文。</p>}
    </div>
  </section>;
}
