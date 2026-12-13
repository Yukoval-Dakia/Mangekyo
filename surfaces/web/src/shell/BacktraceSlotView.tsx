import { Chip } from '../ui';
import type { BacktraceLensPayload } from './desk-lens-events';
import { EmptySlot, SmBtn } from './DeskLensParts';

export function BacktraceSlotView(p: {
  payload?: BacktraceLensPayload | undefined;
  onNavigate: (href: string) => void;
  onAskCompanion: (payload: BacktraceLensPayload) => void;
  onOpenReference?: ((payload: BacktraceLensPayload) => void) | undefined;
}) {
  const { payload } = p;
  if (!payload) return <EmptySlot title="双轨溯源槽" description="点击任意错题或概念溯源入口，这里会同步呈现作答错因与教材概念脉络，不打断当前书桌进度。" />;
  return (
    <div className="companion-sheet-scroll"><article className="desk-lens-backtrace">
      <header className="desk-lens-backtrace-head">
        <div className="desk-lens-backtrace-chips"><Chip tone="sage">双轨溯源</Chip>{payload.conceptTitle &&
          <Chip tone="neutral">{payload.conceptTitle}</Chip>}</div>
        <h3>{payload.title}</h3>
      </header>
      {(payload.mistakeSummary || payload.anchorText || payload.prompt) && (
        <section className="desk-lens-backtrace-track" aria-label="错题与作答轨"><strong>作答与错因轨</strong>
          {payload.prompt && <p className="desk-lens-backtrace-prompt">{payload.prompt}</p>}{payload.mistakeSummary &&
            <p>{payload.mistakeSummary}</p>}
          {payload.anchorText && <blockquote className="reference-passage">{payload.anchorText}</blockquote>}
        </section>
      )}
      {payload.summary && <section className="desk-lens-backtrace-track"
        aria-label="教材与概念轨"><strong>教材与概念轨</strong><p>{payload.summary}</p></section>}
      <div className="reference-actions">
        <SmBtn v="filled" onClick={() => p.onAskCompanion(payload)}>带着溯源问同伴</SmBtn>
        {payload.conceptId && <SmBtn v="tonal"
          onClick={() => p.onNavigate(`/materials?concept=${encodeURIComponent(payload.conceptId!)}`)}>跳至教材概念 ↗</SmBtn>}
        {payload.conceptId && p.onOpenReference && <SmBtn onClick={() => p.onOpenReference!(payload)}>在参考槽预览</SmBtn>}
        {payload.paperId && <SmBtn onClick={() => p.onNavigate(`/papers/${encodeURIComponent(payload.paperId!)}`)}>打开原卷</SmBtn>}
      </div>
    </article></div>
  );
}
