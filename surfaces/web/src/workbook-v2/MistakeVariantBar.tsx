import { useCallback, useState } from 'react';
import { requestId } from '../api.ts';
import { AuthoringFeedback } from '../AuthoringFeedback.tsx';
import { handleInternalLinkClick } from '../shared/safe-navigation.ts';
import { Button } from '../ui';
import { authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin } from './api.ts';
import type { CompanionCitation } from './types.ts';

type VariantState =
  | { phase: 'idle' }
  | { phase: 'loading'; mode: 'default' | 'force' }
  | { phase: 'ready'; origin: string | null; href: string; hasPaper: boolean; prompt?: string; interactive: boolean }
  | { phase: 'error'; error: ReturnType<typeof describeAuthoringError> };

export function MistakeVariantBar({
  paperId,
  attemptId,
  attemptRev,
  questionId,
  questionIndex,
  questionPrompt,
  onCite,
  onNavigate,
}: {
  paperId: string;
  attemptId: string;
  attemptRev?: number | undefined;
  questionId: string;
  questionIndex: number;
  questionPrompt: string;
  onCite?: ((citation: CompanionCitation) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [state, setState] = useState<VariantState>({ phase: 'idle' });
  const [armed, setArmed] = useState(false);
  const busy = state.phase === 'loading';

  const requestVariant = useCallback(async (forceGenerate: boolean) => {
    setState({ phase: 'loading', mode: forceGenerate ? 'force' : 'default' });
    try {
      const result = await authorIqdbQuestions({
        requestId: requestId(),
        mode: 'mistake_variant',
        sourceQuestionId: questionId,
        attemptId,
        count: 1,
        issuePaper: true,
        format: 'auto',
        ...(forceGenerate ? { forceGenerate: true } : {}),
      });
      const paperHref = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      const href = paperHref || result.questions[0]?.href;
      if (!href) throw new Error('变式回执未包含可打开的练习。');
      const prompt = result.questions[0]?.prompt?.trim();
      setState({
        phase: 'ready',
        origin: describeAuthoringOrigin(result),
        href,
        hasPaper: Boolean(paperHref),
        interactive: result.questions.some((q) => q.format === 'interactive'),
        ...(prompt ? { prompt } : {}),
      });
    } catch (failure) {
      setState({ phase: 'error', error: describeAuthoringError(failure) });
    }
  }, [attemptId, questionId]);

  return (
    <div className="wbv2-variant" data-quiet={state.phase === 'idle' || undefined}>
      {state.phase === 'idle' && !armed ? (
        <button type="button" className="text-button wbv2-variant-reveal" onClick={() => setArmed(true)}>
          需要时再练一道同类题
        </button>
      ) : (
        <div className="wbv2-variant-row">
          <Button variant="text" size="sm" loading={busy && state.mode === 'default'} disabled={busy} onClick={() => void requestVariant(false)}>
            {busy && state.mode === 'default' ? '正在准备同类题…' : '练一道同类题'}
          </Button>
          {onCite && (
            <Button
              variant="text"
              size="sm"
              onClick={() =>
                onCite({
                  kind: 'question',
                  paperId,
                  itemId: questionId,
                  title: `第 ${questionIndex + 1} 题`,
                  excerpt: questionPrompt.slice(0, 400),
                  ...(typeof attemptRev === 'number' && attemptRev > 0
                    ? { currentObject: { kind: 'attempt', id: attemptId, rev: attemptRev } }
                    : {}),
                })
              }
            >
              带这题问同伴
            </Button>
          )}
        </div>
      )}

      {busy && (
        <span className="wbv2-attach-note info" role="status">
          {state.mode === 'force' ? '正在换一道新题，请稍候。' : '正在依据这道错题准备同类练习，请稍候。'}
        </span>
      )}

      {state.phase === 'ready' && (
        <div className="wbv2-variant-status" role="status">
          <span>
            {state.origin ?? '已备好同类题'}
            {state.interactive ? ' · 含交互画板题' : ''}
            {state.prompt ? ` · ${state.prompt.replace(/\s+/g, ' ').slice(0, 80)}${state.prompt.length > 80 ? '…' : ''}` : ''}
          </span>
          <a className="wbv2-jump" href={state.href} onClick={(e) => handleInternalLinkClick(e, state.href, onNavigate)}>
            {state.hasPaper ? '打开练习' : '查看题目'}
          </a>
          <Button variant="text" size="sm" disabled={busy} onClick={() => void requestVariant(true)}>
            换一题
          </Button>
        </div>
      )}

      {state.phase === 'error' && (
        <AuthoringFeedback error={state.error} className="wbv2-variant-error" linkClassName="wbv2-jump" />
      )}
    </div>
  );
}
