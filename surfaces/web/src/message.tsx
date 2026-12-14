import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { createContext, lazy, memo, Suspense, useContext, useMemo } from 'react';
import { SpeechReadAloudButton } from './shared/SpeechControls';
import { stripCitationsText, stripPendingCiteTail, type IndexedCitation } from './shell/inline-citations';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { interruptedMathTail, remendStreamingMarkdown } from './math-blocks';

const MathText = lazy(() => import('./math-text'));

export const ReadReply = createContext(false);

export const Message = memo(function Message({
  text,
  streaming = false,
  interrupted = false,
  hideReadAloud = false,
  onNavigate,
}: {
  text: string;
  streaming?: boolean;
  interrupted?: boolean;
  hideReadAloud?: boolean;
  citations?: ReadonlyMap<string, IndexedCitation> | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const readReply = useContext(ReadReply) && !hideReadAloud;
  const literal = interrupted ? interruptedMathTail(text) : '';
  const displayed = streaming ? stripPendingCiteTail(remendStreamingMarkdown(text)) : text.slice(0, text.length - literal.length);
  const spokenText = useMemo(
    () => (!streaming && readReply ? stripCitationsText(stripMkxToFallback(text)) : ''),
    [streaming, readReply, text],
  );
  return (
    <div className={`turn-message formatted-reply${streaming ? ' mk-streaming' : ''}`}>
      <ErrorBoundary scope="card" resetKey={displayed.slice(0, 64)} title="这段内容暂时无法格式化显示">
        <Suspense fallback={<p>{stripCitationsText(stripMkxToFallback(displayed))}</p>}>
          {/* 不向正文透传 citations，确保正文零 [1][2] 学术角标；依据统一收敛至文末 1 行淡尾注 */}
          <MathText text={displayed} streaming={streaming} onNavigate={onNavigate} />
        </Suspense>
      </ErrorBoundary>
      {literal && <span style={{ whiteSpace: 'pre-wrap' }}>{literal}</span>}
      {!streaming && readReply && spokenText && <SpeechReadAloudButton text={spokenText} />}
    </div>
  );
});
