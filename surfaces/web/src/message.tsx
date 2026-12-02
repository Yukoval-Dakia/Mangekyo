import { createContext, lazy, memo, Suspense, useContext, useMemo } from 'react';
import { SpeechReadAloudButton } from './shared/SpeechControls';
import { stabilizeStreamingText } from './stream-delta';
import { stripCitationsText, stripPendingCiteTail, type IndexedCitation } from './shell/inline-citations';

const MathText = lazy(() => import('./math-text'));

export const ReadReply = createContext(false);

function stabilizeMathDelimiters(text: string): string {
  const base = stabilizeStreamingText(text);
  if (((base.match(/```/g) ?? []).length) % 2 === 1) return base;
  const plain = base
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .filter((_, index) => index % 2 === 0)
    .join('');
  if (((plain.match(/\$\$/g) ?? []).length) % 2 === 1) return `${base}\n$$`;
  if ((plain.match(/\\\[/g) ?? []).length > (plain.match(/\\\]/g) ?? []).length) return `${base}\\]`;
  if ((plain.match(/\\\(/g) ?? []).length > (plain.match(/\\\)/g) ?? []).length) return `${base}\\)`;
  return base;
}

export const Message = memo(function Message({
  text,
  streaming = false,
  onNavigate,
}: {
  text: string;
  streaming?: boolean;
  citations?: ReadonlyMap<string, IndexedCitation> | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const readReply = useContext(ReadReply);
  const displayed = streaming ? stripPendingCiteTail(stabilizeMathDelimiters(text)) : text;
  const spokenText = useMemo(
    () => (!streaming && readReply ? stripCitationsText(text) : ''),
    [streaming, readReply, text],
  );
  return (
    <div className={`turn-message formatted-reply${streaming ? ' mk-streaming' : ''}`}>
      <Suspense fallback={<p>{stripCitationsText(displayed)}</p>}>
        {/* 不向正文透传 citations，确保正文零 [1][2] 学术角标；依据统一收敛至文末 1 行淡尾注 */}
        <MathText text={displayed} onNavigate={onNavigate} />
      </Suspense>
      {!streaming && readReply && spokenText && <SpeechReadAloudButton text={spokenText} />}
    </div>
  );
});
