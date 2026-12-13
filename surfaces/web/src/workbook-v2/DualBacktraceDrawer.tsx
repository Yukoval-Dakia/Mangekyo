import { useCallback, useEffect, useRef, useState } from 'react';
import { AdversarialPracticeCard } from '../adversarial-practice';
import { api, ApiError, formatLearnerError, requestId } from '../api.ts';
import { errorStageLabel } from '../learning-labels.ts';
import { Message } from '../message.tsx';
import { formatIsoDate } from '../shared/format-time.ts';
import { readTrimmed } from '../shared/safe-values.ts';
import { Button, Chip, EmptyState, SideSheet, useLiveResource, type LiveResourceState } from '../ui';
import { deletedSubmission, loadDualBacktrace, loadFaultPatterns, submissionId, triggerNearMissVerify, type FaultPatternWire } from './api.ts';
import { InhibitionAnchorCard } from './InhibitionAnchorCard.tsx';
import type {
  CompanionCitation, DualBacktraceEvidence, DualBacktraceHelpExposure, DualBacktraceResult, FaultMicrocardDrip, NearMissVerifyResult,
} from './types.ts';

export type DualBacktraceDrawerProps = {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly paperId: string;
  readonly questionId: string;
  readonly questionNumber?: number | undefined;
  readonly questionTitle?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly resource: LiveResourceState<DualBacktraceResult>;
  readonly onCite?: ((citation: CompanionCitation) => void) | undefined;
  readonly onNavigateQuestion?: ((href: string) => void) | undefined;
};

const HELP_EXPOSURE_LABELS: Readonly<Record<DualBacktraceHelpExposure, string>> = {
  none: '独立作答', unexposed: '独立作答', hint: '曾看提示', solution_seen: '曾看解析',
  worked_example: '曾照例题', assisted: '同伴协助', unknown: '协助情况未记',
};

const isSafeImageRef = (ref: string | undefined): ref is string => {
  const trimmed = readTrimmed(ref);
  return Boolean(trimmed && (trimmed.startsWith('/') || trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('blob:')));
};

function BacktraceCard({
  evidence, badge, badgeTone, crossChapter, note, noteTone, noteFirst, answerLabel, metaNote,
  originLabel, paperId, questionId, defaultTitle, focusLabel, excerptParts, onNavigateQuestion, onCite,
}: {
  evidence: DualBacktraceEvidence; badge?: string | undefined; badgeTone: 'amber' | 'sage'; crossChapter: boolean;
  note: string; noteTone: 'is-warn' | 'is-ok'; noteFirst?: boolean; answerLabel: string; metaNote: string;
  originLabel: string; paperId: string; questionId: string; defaultTitle: string; focusLabel: string;
  excerptParts: readonly string[]; onNavigateQuestion?: ((href: string) => void) | undefined; onCite?: DualBacktraceDrawerProps['onCite'];
}) {
  const citedPaperId = readTrimmed(evidence.paperId) ?? (evidence.questionId === questionId ? paperId : '');
  const citedItemId = evidence.itemId ?? evidence.questionId;
  const originHref = evidence.paperId && evidence.itemId
    ? `/papers/${encodeURIComponent(evidence.paperId)}?${new URLSearchParams({ attempt: evidence.attemptId, item: evidence.itemId })}`
    : `/materials/records/${encodeURIComponent(evidence.questionId)}`;
  const summaryNode = (
    <div className="wbv2-bt-evidence">
      {evidence.questionTitle && <p className="wbv2-bt-question-title">{evidence.questionTitle}</p>}
      {evidence.learnerAnswer && (
        <div className="wbv2-bt-answer-row">
          <span>{answerLabel}</span>
          <div className="wbv2-bt-answer-val"><Message text={evidence.learnerAnswer} /></div>
        </div>
      )}
      {evidence.learnerQuote && <blockquote className="wbv2-bt-quote">「{evidence.learnerQuote}」</blockquote>}
      {isSafeImageRef(evidence.sourceImageRef) && (
        <div className="wbv2-bt-image-wrap"><img src={evidence.sourceImageRef} alt={evidence.questionTitle ?? answerLabel} loading="lazy" /></div>
      )}
      <span className="wbv2-bt-meta-text">{metaNote}</span>
    </div>
  );
  const noteNode = <p className={`wbv2-bt-note ${noteTone}`}>{note}</p>;
  return (
    <li className="wbv2-bt-card">
      <div className="wbv2-bt-card-meta">
        {badge && <Chip tone={badgeTone}>{badge}</Chip>}
        {crossChapter && <Chip tone="neutral">跨章</Chip>}
      </div>
      {noteFirst ? <>{noteNode}{summaryNode}</> : <>{summaryNode}{noteNode}</>}
      <div className="wbv2-bt-card-actions">
        {evidence.questionId.trim() && (
          <Button variant="text" size="sm" href={originHref} onNavigate={onNavigateQuestion}>{originLabel}</Button>
        )}
        {onCite && (
          <Button variant="text" size="sm" onClick={() => onCite({
            kind: 'question', paperId: citedPaperId, itemId: citedItemId,
            title: evidence.questionTitle ?? defaultTitle,
            excerpt: excerptParts.filter(Boolean).join(' · ').slice(0, 240), focusLabel,
          })}>问同伴</Button>
        )}
      </div>
    </li>
  );
}

export function DualBacktraceDrawer(props: DualBacktraceDrawerProps) {
  return <DualBacktraceDrawerInner key={`${props.paperId}:${props.questionId}:${props.attemptId ?? ''}`} {...props} />;
}

function DualBacktraceDrawerInner({
  open, onClose, paperId, questionId, questionNumber, questionTitle, onCite, onNavigateQuestion, resource,
}: DualBacktraceDrawerProps) {
  const { data, loading, refreshing, error, reload } = resource;
  const [nearMissBusy, setNearMissBusy] = useState(false);
  const [nearMissResult, setNearMissResult] = useState<NearMissVerifyResult | null>(null);
  const [nearMissError, setNearMissError] = useState<string | null>(null);
  const [revokedDripRules, setRevokedDripRules] = useState<Readonly<Record<string, { readonly id: string; readonly rev: number }>>>({});
  const [busyDripId, setBusyDripId] = useState<string | null>(null);
  const [dripError, setDripError] = useState<string | null>(null);
  const [faultPatterns, setFaultPatterns] = useState<readonly FaultPatternWire[]>([]);
  const pendingDripReqIdRef = useRef<Record<string, string>>({});
  const nearMissPendingReqIdRef = useRef<string | null>(null);

  const handleToggleDripRevoke = useCallback(async (drip: FaultMicrocardDrip) => {
    if (busyDripId) return;
    setBusyDripId(drip.dripId);
    setDripError(null);
    const existing = revokedDripRules[drip.dripId];
    const opKey = `${drip.dripId}:${existing ? `restore:${existing.id}` : 'revoke'}`;
    const reqId = (pendingDripReqIdRef.current[opKey] ??= requestId());
    try {
      const saved = await api<{ id: string; rev: number }>('/today/rules', {
        method: 'POST',
        body: existing
          ? { id: existing.id, expectedRev: existing.rev, data: null, requestId: reqId }
          : { expectedRev: null, data: { kind: 'drip_revoke', dripId: drip.dripId, conceptId: drip.conceptId }, requestId: reqId },
      });
      delete pendingDripReqIdRef.current[opKey];
      setRevokedDripRules(prev => {
        if (!existing) return { ...prev, [drip.dripId]: { id: saved.id, rev: saved.rev } };
        const { [drip.dripId]: _removed, ...rest } = prev;
        return rest;
      });
    } catch (caught) {
      if (caught instanceof ApiError && caught.status >= 400 && caught.status < 500) delete pendingDripReqIdRef.current[opKey];
      setDripError(formatLearnerError(caught, '复习建议状态更新失败，请稍后重试。'));
    } finally {
      setBusyDripId(null);
    }
  }, [busyDripId, revokedDripRules]);

  const handleNearMissVerify = useCallback(async () => {
    if (!paperId || !questionId || nearMissBusy) return;
    setNearMissBusy(true);
    setNearMissError(null);
    const reqId = (nearMissPendingReqIdRef.current ??= submissionId());
    try {
      const outcome = await triggerNearMissVerify(paperId, questionId, { requestId: reqId });
      nearMissPendingReqIdRef.current = null;
      setNearMissResult(outcome);
    } catch (caught) {
      if (deletedSubmission(caught)) nearMissPendingReqIdRef.current = null;
      setNearMissError(formatLearnerError(caught, '暂时无法获取新变式题，请稍后再试。'));
    } finally {
      setNearMissBusy(false);
    }
  }, [nearMissBusy, paperId, questionId]);

  const authorized = data !== undefined && !error;
  const similarMistakes = authorized ? data.similarMistakes : [];
  const independentSuccesses = authorized
    ? data.independentSuccesses.filter(({ evidence }) => evidence.helpExposure === 'none' || evidence.helpExposure === 'unexposed')
    : [];
  const faultMicrocardDrips = authorized
    ? (data.faultMicrocardDrips ?? []).filter(d => d.revocable && !d.locksAdvancedTasks && !d.autoWritesMastery)
    : [];
  const firstConceptId = faultMicrocardDrips[0]?.conceptId;

  useEffect(() => {
    setFaultPatterns([]);
    if (!open || !authorized) return;
    const controller = new AbortController();
    loadFaultPatterns(firstConceptId, controller.signal)
      .then(res => { if (!controller.signal.aborted && Array.isArray(res?.patterns)) setFaultPatterns(res.patterns.slice(0, 2)); })
      .catch(() => {});
    return () => controller.abort();
  }, [open, authorized, firstConceptId]);

  const excludedRevokedCount = authorized ? data.excludedRevokedCount : 0;
  const bothEmpty = similarMistakes.length === 0 && independentSuccesses.length === 0;
  const headingLabel = questionNumber !== undefined ? `第 ${questionNumber} 题 · 历史练习对照`
    : questionTitle ? `${questionTitle} · 历史练习对照` : '历史练习对照';

  return (
    <SideSheet
      open={open} onClose={onClose} title={headingLabel} mobileMode="bottom-sheet"
      subtitle={authorized ? `同类错法 ${similarMistakes.length} · 独立做对 ${independentSuccesses.length}` : '对照过去同类错因与成功先例'}
      headerActions={<Button variant="text" size="sm" disabled={loading || refreshing} onClick={() => reload()}>{loading || refreshing ? '检索中…' : '刷新'}</Button>}
      footer={excludedRevokedCount > 0 ? <p className="wbv2-bt-meta-text" role="note">已按你的隐私设置跳过 {excludedRevokedCount} 条记录</p> : undefined}
    >
      {authorized && faultPatterns.length > 0 && (
        <section className="wbv2-bt-channel" aria-label="安静抑制锚">
          {faultPatterns.map(pattern => <InhibitionAnchorCard key={pattern.id} pattern={pattern} compact />)}
        </section>
      )}
      {loading ? (
        <EmptyState compact title="正在检索历史对照…" description="正在比对过往同类错法与你独立做对的题目。" />
      ) : error || (bothEmpty && data !== undefined) ? (
        <EmptyState compact title={error ? '暂时无法读取历史对照' : '还没有可对照的历史练习'}
          description={error ? '可以刷新重试，或先查看本题解析。' : '你在相同知识点下尚未积累可对照的练习记录。继续完成独立练习后，系统会自动汇聚对照。'} />
      ) : (
        <>
          <section className="wbv2-bt-channel" aria-label="历史上同类错法">
            <h3 className="wbv2-bt-channel-title">警惕复发 · 同类错法（{similarMistakes.length}）</h3>
            {similarMistakes.length === 0 ? <p className="wbv2-bt-meta-text">暂未发现历史同类错法，这是一次新的错因样本。</p> : (
              <ul className="wbv2-bt-list">
                {similarMistakes.map(({ evidence, inference }) => (
                  <BacktraceCard
                    key={`${evidence.attemptId}:${evidence.itemId ?? evidence.questionId}`} evidence={evidence}
                    badge={errorStageLabel(inference.errorStage) ?? undefined} badgeTone="amber" crossChapter={inference.crossChapter}
                    note={inference.mechanismSummary} noteTone="is-warn" answerLabel="当时作答"
                    metaNote={[HELP_EXPOSURE_LABELS[evidence.helpExposure], evidence.chapterTitle, formatIsoDate(evidence.submittedAt)].filter(Boolean).join(' · ')}
                    originLabel="查看原题" paperId={paperId} questionId={questionId} defaultTitle="历史同类错题" focusLabel="历史同类错法对照"
                    excerptParts={[evidence.chapterTitle ? `历史来源：${evidence.chapterTitle}` : '', evidence.learnerAnswer ? `原答：${evidence.learnerAnswer}` : '', `错因：${inference.mechanismSummary}`]}
                    onNavigateQuestion={onNavigateQuestion} onCite={onCite}
                  />
                ))}
              </ul>
            )}
          </section>

          {faultMicrocardDrips.length > 0 && (
            <section className="wbv2-bt-channel" aria-label="碎片复习卡">
              <h3 className="wbv2-bt-channel-title">碎片复习卡 · 轻复习建议</h3>
              {dripError && <p className="wbv2-error" role="alert">{dripError}</p>}
              <ul className="wbv2-bt-list">
                {faultMicrocardDrips.map(drip => {
                  const revoked = Boolean(revokedDripRules[drip.dripId]);
                  return (
                    <li key={drip.dripId} className="wbv2-bt-card">
                      <div className="wbv2-bt-card-meta">
                        <Chip tone="neutral">{drip.conceptTitle}</Chip>
                        <Chip tone="neutral">{drip.cardCount} 张微卡</Chip>
                      </div>
                      <p className="wbv2-bt-inference-text">{revoked ? `已关闭「${drip.conceptTitle}」的轻复习推送，之后不会再自动出现。` : drip.caption}</p>
                      <div className="wbv2-bt-card-actions">
                        <Button variant="text" size="sm" disabled={Boolean(busyDripId)} onClick={() => void handleToggleDripRevoke(drip)}>
                          {busyDripId === drip.dripId ? '保存中…' : revoked ? '恢复推送' : '关闭此建议'}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <section className="wbv2-bt-channel" aria-label="曾独立做对的成功原题">
            <h3 className="wbv2-bt-channel-title">借力迁移 · 独立做对先例（{independentSuccesses.length}）</h3>
            {independentSuccesses.length === 0 ? <p className="wbv2-bt-meta-text">暂未找到独立做对的相似原题；完成更多独立作答后会自动汇聚。</p> : (
              <ul className="wbv2-bt-list">
                {independentSuccesses.map(({ evidence, inference }) => (
                  <BacktraceCard
                    key={`${evidence.attemptId}:${evidence.itemId ?? evidence.questionId}`} evidence={evidence}
                    badge="独立做对" badgeTone="sage" crossChapter={inference.crossChapter}
                    note={inference.transferBridge} noteTone="is-ok" noteFirst answerLabel="独立作答"
                    metaNote={['无提示独立做对', evidence.chapterTitle, formatIsoDate(evidence.submittedAt)].filter(Boolean).join(' · ')}
                    originLabel="直达原题" paperId={paperId} questionId={questionId} defaultTitle="独立做对先例题" focusLabel="独立做对迁移先例"
                    excerptParts={[inference.transferBridge, evidence.learnerAnswer ? `当时作答：${evidence.learnerAnswer}` : '']}
                    onNavigateQuestion={onNavigateQuestion} onCite={onCite}
                  />
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      {paperId && questionId && (
        <section className="wbv2-bt-channel" aria-label="再做一道新变式">
          <h3 className="wbv2-bt-channel-title">巩固复验 · 再做一道新变式</h3>
          <div className="wbv2-bt-card-actions">
            <Button variant="tonal" size="sm" loading={nearMissBusy} disabled={nearMissBusy} onClick={() => void handleNearMissVerify()}>
              {nearMissBusy ? '正在挑选新变式…' : nearMissResult ? '重新检查' : '抽一道新变式题'}
            </Button>
            {nearMissResult?.source === 'variant_pool' && (
              <Button variant="filled" size="sm" href={nearMissResult.paperHref} onNavigate={onNavigateQuestion}>立即打开复验卷</Button>
            )}
          </div>
          {nearMissResult && (
            <p className="wbv2-bt-meta-text" role="status">
              {nearMissResult.source === 'variant_pool'
                ? '已为你备好未做过的同族新题，可直接独立检验。'
                : '暂时没有新的未做变式题，可稍后再试或点「练一道同类题」。'}
            </p>
          )}
          {nearMissError && <p className="wbv2-error" role="alert">{nearMissError}</p>}
        </section>
      )}
    </SideSheet>
  );
}

/** Both review actions consume the same current, authorized backtrace read. */
export function WorkbookBacktraceReview({ open, onClose, onOpen, ...props }: Omit<DualBacktraceDrawerProps, 'resource'> & { onOpen: () => void }) {
  const { paperId, questionId, attemptId } = props;
  const resource = useLiveResource<DualBacktraceResult>({
    fetcher: signal => loadDualBacktrace(paperId, questionId, signal, attemptId),
    watchDeletionWatermark: true, refreshOnFocus: true, keepStaleOnError: false,
  });
  const target = !resource.error ? resource.data?.target : undefined;
  return (
    <>
      <div className="wbv2-variant-row">
        <Button variant="tonal" size="sm" aria-haspopup="dialog" aria-expanded={open} onClick={onOpen}>历史练习对照</Button>
      </div>
      <AdversarialPracticeCard itemId={questionId} attemptId={attemptId} questionId={target?.questionId} conceptId={target?.conceptIds?.[0]} />
      <DualBacktraceDrawer {...props} open={open} onClose={onClose} resource={resource} />
    </>
  );
}
