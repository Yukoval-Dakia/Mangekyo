import { useState } from 'react';
import {
  authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin, requestId,
  type AuthoringUiError, type QuestionSelectionPlan, type SelectionPlanGapItem,
} from './api.ts';
import { AuthoringFeedback } from './AuthoringFeedback.tsx';
import { QuestionFormatPicker, useQuestionFormat } from './QuestionFormatPicker.tsx';
import { navigateHref } from './shared/safe-navigation.ts';
import { Button, Chip, Disclosure } from './ui';
import './selection-plan.css';

function gapActionKind(gap: SelectionPlanGapItem): 'concept' | 'variant' | null {
  if (gap.kind === 'zero_question_concept' || gap.suggestedAction === 'author_concept_gap') return 'concept';
  if (gap.kind === 'all_exposed_need_variant' || gap.suggestedAction === 'author_mistake_variant') return 'variant';
  return null;
}

const coverageTone = (status: string) =>
  status === 'covered_high_gain' ? 'sage' : status.startsWith('uncovered_') ? 'danger' : 'neutral';

export function SelectionPlanPanel({
  source: plan,
  onNavigate,
}: {
  source: QuestionSelectionPlan;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [format, setFormat] = useQuestionFormat();
  const [busyGap, setBusyGap] = useState<number | null>(null);
  const [gapError, setGapError] = useState<{ index: number; error: AuthoringUiError } | null>(null);
  const [gapResult, setGapResult] = useState<{ index: number; text: string } | null>(null);

  async function fillGap(gap: SelectionPlanGapItem, index: number) {
    if (busyGap !== null || !gapActionKind(gap)) return;
    setBusyGap(index);
    setGapError(null);
    setGapResult(null);
    try {
      // 缺口面板无原题上下文，统一走 concept_gap 出题补出未曝光新题。
      const result = await authorIqdbQuestions({
        requestId: requestId(),
        mode: 'concept_gap',
        ...(gap.conceptId ? { conceptId: gap.conceptId } : {}),
        format,
        count: 2,
        issuePaper: true,
      });
      const href = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '') || result.questions[0]?.href || '';
      if (href) {
        navigateHref(href, onNavigate);
        return;
      }
      if (!result.questions.length) throw new Error('出题回执没有返回新题，请稍后重试。');
      const origin = describeAuthoringOrigin(result);
      setGapResult({ index, text: `${origin ? `${origin} · ` : ''}已生成 ${result.questions.length} 道补缺题，可在题库中查看。` });
    } catch (failure) {
      setGapError({ index, error: describeAuthoringError(failure) });
    } finally {
      setBusyGap(null);
    }
  }

  return (
    <div className="spp">
      {(Number.isFinite(plan.estimatedMinutes) || plan.exposureLockCount > 0 || plan.deriverStatus?.kind === 'unavailable') && (
        <div className="spp-overview">
          {Number.isFinite(plan.estimatedMinutes) && <span className="spp-meta">预计 {plan.estimatedMinutes} 分钟</span>}
          {plan.exposureLockCount > 0 && <span className="spp-meta">已避开 {plan.exposureLockCount} 道已曝光/剧透题</span>}
          {plan.deriverStatus?.kind === 'unavailable' && (
            <span className="spp-meta-honest">当前未连接信息增益计算引擎，已按语义与概念覆盖排序</span>
          )}
        </div>
      )}

      {plan.selected.length > 0 && (
        <section aria-label="为什么选这些题">
          <h4 className="spp-heading">为什么选这些题</h4>
          <ul className="spp-list">
            {plan.selected.map(item => (
              <li key={`${item.id}:${item.rev}`} className="spp-card">
                <div className="spp-item-head">
                  <span className="spp-item-title">{item.title}</span>
                  <span className="spp-item-meta">{item.estMin} 分钟</span>
                  {item.infoGain !== null && <Chip tone="sage">信息增益 {item.infoGain.toFixed(2)}</Chip>}
                  <Chip>{item.reasonLabel}</Chip>
                </div>
                {(item.coveredConcepts.length > 0 || item.matchReasons.length > 0) && (
                  <div className="spp-tags">
                    {item.coveredConcepts.map(concept => <Chip key={`c:${concept}`}>{concept}</Chip>)}
                    {item.matchReasons.map(reason => <Chip key={`m:${reason}`} tone="info">{reason}</Chip>)}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {plan.eliminated.length > 0 && (
        <Disclosure className="spp-card spp-eliminated" summary={`淘汰了哪几道（${plan.eliminated.length}）`}>
          <ul className="spp-list">
            {plan.eliminated.map(item => (
              <li key={`${item.id}:${item.rev}`} className="spp-eliminated-item">
                <div className="spp-item-head">
                  <span className="spp-item-title">{item.title}</span>
                  <Chip tone="danger">{item.reasonLabel}</Chip>
                </div>
                <p className="spp-eliminated-detail">{item.detail}</p>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}

      {plan.coverageReport.length > 0 && (
        <section aria-label="覆盖目标">
          <h4 className="spp-heading">覆盖目标</h4>
          <ul className="spp-list">
            {plan.coverageReport.map(item => (
              <li key={item.conceptId ?? item.target} className="spp-coverage-item">
                <span className="spp-coverage-target">{item.target}</span>
                <Chip tone={coverageTone(item.status)}>{item.statusLabel}</Chip>
              </li>
            ))}
          </ul>
        </section>
      )}

      {plan.gaps.length > 0 && (
        <section aria-label="缺口与一键补缺">
          <h4 className="spp-heading">缺口</h4>
          <ul className="spp-list">
            {plan.gaps.map((gap, index) => {
              const action = gapActionKind(gap);
              return (
                <li key={`${gap.kind}:${gap.target ?? gap.conceptId ?? index}`} className="spp-card">
                  <p className="spp-gap-detail">{gap.detail}</p>
                  {action && (
                    <div className="spp-gap-actions">
                      <Button variant="filled" size="sm" loading={busyGap === index} disabled={busyGap !== null} onClick={() => void fillGap(gap, index)}>
                        {busyGap === index ? '正在生成…' : action === 'concept' ? 'AI 补缺口题' : 'AI 生成未曝光同族变式'}
                      </Button>
                    </div>
                  )}
                  {gapError?.index === index && <AuthoringFeedback error={gapError.error} className="spp-gap-error" linkClassName="spp-gap-link" onNavigate={onNavigate} />}
                  {gapResult?.index === index && <p className="spp-gap-result" role="status">{gapResult.text}</p>}
                </li>
              );
            })}
          </ul>
          {plan.gaps.some(g => gapActionKind(g) !== null) && (
            <div className="spp-gap-format">
              <span className="spp-gap-format-label">补缺题题型</span>
              <QuestionFormatPicker value={format} onChange={setFormat} disabled={busyGap !== null} compact />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
