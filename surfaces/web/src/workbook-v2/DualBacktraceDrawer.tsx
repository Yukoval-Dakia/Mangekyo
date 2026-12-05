import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, requestId } from '../api.ts';
import { Message } from '../message.tsx';
import { formatIsoDate } from '../shared/format-time.ts';
import { readTrimmed } from '../shared/safe-values.ts';
import { Button, Chip, EmptyState, SideSheet, useLiveResource } from '../ui';
import { deletedSubmission, loadDualBacktrace, loadFaultPatterns, submissionId, triggerNearMissVerify, type FaultPatternWire } from './api.ts';
import { AdversarialPracticeCard } from '../adversarial-practice';
import { InhibitionAnchorCard } from './InhibitionAnchorCard.tsx';
import type {
  DualBacktraceDrawerProps, DualBacktraceHelpExposure, DualBacktraceIndependentSuccess, DualBacktraceResult,
  FaultMicrocardDrip, NearMissVerifyResult,
} from './types.ts';

const ERROR_STAGE_LABELS: Readonly<Record<string, string>> = {
  reading: '审题漏条件', modeling: '概念建模偏差', strategy: '思路卡壳', execution: '计算或执行失误', expression: '表达规范丢分',
};
const HELP_EXPOSURE_LABELS: Readonly<Record<DualBacktraceHelpExposure, string>> = {
  none: '独立作答', unexposed: '独立作答', hint: '曾看提示', solution_seen: '曾看解析',
  worked_example: '曾照例题', assisted: '同伴协助', unknown: '协助情况未记',
};

function isSafeImageRef(ref: string | undefined): ref is string {
  const trimmed = readTrimmed(ref);
  return Boolean(
    trimmed &&
      (trimmed.startsWith('/') || trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('blob:')),
  );
}

type SharedEvidence = {
  readonly questionId: string; readonly paperId?: string | undefined; readonly chapterTitle?: string | undefined;
  readonly submittedAt?: string | undefined; readonly questionTitle?: string | undefined;
  readonly learnerAnswer?: string | undefined; readonly learnerQuote?: string | undefined;
  readonly sourceImageRef?: string | undefined;
};

function EvidenceSummary({ evidence, answerLabel, metaNote }: { evidence: SharedEvidence; answerLabel: string; metaNote: string }) {
  return (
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
        <div className="wbv2-bt-image-wrap">
          <img src={evidence.sourceImageRef} alt={evidence.questionTitle ?? answerLabel} loading="lazy" />
        </div>
      )}
      <span className="wbv2-bt-meta-text">{metaNote}</span>
    </div>
  );
}

function CardActions({ evidence, originLabel, paperId, questionId, defaultTitle, excerptParts, focusLabel, onNavigateQuestion, onCite }: {
  evidence: SharedEvidence; originLabel: string; paperId: string; questionId: string;
  defaultTitle: string; excerptParts: readonly string[]; focusLabel: string;
  onNavigateQuestion?: ((href: string) => void) | undefined;
  onCite?: DualBacktraceDrawerProps['onCite'];
}) {
  const citedPaperId = readTrimmed(evidence.paperId) ?? (evidence.questionId === questionId ? paperId : '');
  return (
    <div className="wbv2-bt-card-actions">
      {evidence.questionId.trim() && (
        <Button variant="text" size="sm" href={`/materials/records/${encodeURIComponent(evidence.questionId)}`} onNavigate={onNavigateQuestion}>
          {originLabel}
        </Button>
      )}
      {onCite && (
        <Button variant="text" size="sm" onClick={() => onCite({
          kind: 'question', paperId: citedPaperId, itemId: evidence.questionId,
          title: evidence.questionTitle ?? defaultTitle,
          excerpt: excerptParts.filter(Boolean).join(' · ').slice(0, 240), focusLabel,
        })}>
          问同伴
        </Button>
      )}
    </div>
  );
}

export function DualBacktraceDrawer({
  open, onClose, paperId, questionId, questionNumber, questionTitle,
  attemptId, onCite, onNavigateQuestion, resource,
}: DualBacktraceDrawerProps) {
  const { data, loading, refreshing, error, reload } = resource;
  const unavailable = Boolean(error);
  const [nearMissBusy, setNearMissBusy] = useState(false);
  const [nearMissResult, setNearMissResult] = useState<NearMissVerifyResult | null>(null);
  const [nearMissError, setNearMissError] = useState<string | null>(null);
  const [revokedDripRules, setRevokedDripRules] = useState<Readonly<Record<string, { readonly id: string; readonly rev: number }>>>({});
  const [busyDripId, setBusyDripId] = useState<string | null>(null);
  const [dripError, setDripError] = useState<string | null>(null);
  const [faultPatterns, setFaultPatterns] = useState<readonly FaultPatternWire[]>([]);

  const targetKey = `${paperId}:${questionId}:${attemptId ?? ''}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const pendingDripReqIdRef = useRef<Record<string, string>>({});
  const nearMissPendingReqIdRef = useRef<string | null>(null);

  useEffect(() => {
    setNearMissBusy(false);
    setNearMissResult(null);
    setNearMissError(null);
    setRevokedDripRules({});
    setBusyDripId(null);
    setDripError(null);
    setFaultPatterns([]);
    pendingDripReqIdRef.current = {};
    nearMissPendingReqIdRef.current = null;
  }, [paperId, questionId, attemptId]);

  const handleToggleDripRevoke = useCallback(async (drip: FaultMicrocardDrip) => {
    if (busyDripId) return;
    const startedTarget = targetKeyRef.current;
    setBusyDripId(drip.dripId);
    setDripError(null);
    const existing = revokedDripRules[drip.dripId];
    const opKey = `${drip.dripId}:${existing ? `restore:${existing.id}` : 'revoke'}`;
    const reqId = pendingDripReqIdRef.current[opKey] ?? requestId();
    pendingDripReqIdRef.current[opKey] = reqId;
    try {
      if (existing) {
        await api<{ id: string; rev: number }>('/today/rules', {
          method: 'POST',
          body: { id: existing.id, expectedRev: existing.rev, data: null, requestId: reqId },
        });
        delete pendingDripReqIdRef.current[opKey];
        if (targetKeyRef.current !== startedTarget) return;
        setRevokedDripRules((prev) => {
          const next = { ...prev };
          delete next[drip.dripId];
          return next;
        });
      } else {
        const saved = await api<{ id: string; rev: number }>('/today/rules', {
          method: 'POST',
          body: {
            expectedRev: null,
            data: { kind: 'drip_revoke', dripId: drip.dripId, conceptId: drip.conceptId },
            requestId: reqId,
          },
        });
        delete pendingDripReqIdRef.current[opKey];
        if (targetKeyRef.current !== startedTarget) return;
        setRevokedDripRules((prev) => ({ ...prev, [drip.dripId]: { id: saved.id, rev: saved.rev } }));
      }
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        delete pendingDripReqIdRef.current[opKey];
      }
      if (targetKeyRef.current !== startedTarget) return;
      setDripError(error instanceof Error && error.message ? error.message : '复习建议状态更新失败，请稍后重试。');
    } finally {
      if (targetKeyRef.current === startedTarget) setBusyDripId(null);
    }
  }, [busyDripId, revokedDripRules]);

  const handleNearMissVerify = useCallback(async () => {
    if (!paperId || !questionId || nearMissBusy) return;
    setNearMissBusy(true);
    setNearMissError(null);
    const reqId = nearMissPendingReqIdRef.current ?? submissionId();
    nearMissPendingReqIdRef.current = reqId;
    try {
      const outcome = await triggerNearMissVerify(paperId, questionId, { requestId: reqId });
      nearMissPendingReqIdRef.current = null;
      setNearMissResult(outcome);
    } catch (error) {
      if (deletedSubmission(error)) nearMissPendingReqIdRef.current = null;
      setNearMissError(error instanceof Error && error.message ? error.message : '暂时无法获取新变式题，请稍后再试。');
    } finally {
      setNearMissBusy(false);
    }
  }, [nearMissBusy, paperId, questionId]);

  const similarMistakes = (!error ? data?.similarMistakes : undefined) ?? [];
  const independentSuccesses = (!error ? data?.independentSuccesses : undefined)?.filter(({ evidence }) =>
    evidence.helpExposure === 'none' || evidence.helpExposure === 'unexposed') ?? [];
  const faultMicrocardDrips = (!error ? data?.faultMicrocardDrips : undefined)?.filter(drip =>
    drip.revocable === true && drip.locksAdvancedTasks === false && drip.autoWritesMastery === false) ?? [];
  const firstConceptId = faultMicrocardDrips[0]?.conceptId;
  const authorized = data !== undefined && !error;

  useEffect(() => {
    setFaultPatterns([]);
    if (!open || !authorized) return;
    const controller = new AbortController();
    loadFaultPatterns(firstConceptId, controller.signal)
      .then(res => {
        if (!controller.signal.aborted && Array.isArray(res?.patterns)) {
          setFaultPatterns(res.patterns.slice(0, 2));
        }
      })
      .catch(() => {
        // Quietly ignore when fault-pattern route is absent or offline.
      });
    return () => controller.abort();
  }, [open, authorized, firstConceptId]);
  const excludedRevokedCount = !error ? (data?.excludedRevokedCount ?? 0) : 0;
  const bothEmpty = similarMistakes.length === 0 && independentSuccesses.length === 0;
  const headingLabel =
    questionNumber !== undefined
      ? `第 ${questionNumber} 题 · 历史练习对照`
      : questionTitle
        ? `${questionTitle} · 历史练习对照`
        : '历史练习对照';

  return (
    <SideSheet
      open={open}
      onClose={onClose}
      title={headingLabel}
      subtitle={data && !error ? `同类错法 ${similarMistakes.length} · 独立做对 ${independentSuccesses.length}` : '对照过去同类错因与成功先例'}
      mobileMode="bottom-sheet"
      headerActions={
        <Button variant="text" size="sm" disabled={loading || refreshing} onClick={() => reload()}>
          {loading || refreshing ? '检索中…' : '刷新'}
        </Button>
      }
      footer={
        excludedRevokedCount > 0 ? (
          <p className="wbv2-bt-meta-text" role="note">
            已按你的隐私设置跳过 {excludedRevokedCount} 条记录
          </p>
        ) : undefined
      }
    >
      {authorized && faultPatterns.length > 0 && (
        <section className="wbv2-bt-channel" aria-label="安静抑制锚" style={{ display: 'grid', gap: '8px' }}>
          {faultPatterns.map(pattern => (
            <InhibitionAnchorCard key={pattern.id} pattern={pattern} compact />
          ))}
        </section>
      )}

      {loading ? (
        <EmptyState compact title="正在检索历史对照…" description="正在比对过往同类错法与你独立做对的题目。" />
      ) : unavailable || (bothEmpty && data !== undefined) ? (
        <EmptyState
          compact
          title={unavailable ? '暂时无法读取历史对照' : '还没有可对照的历史练习'}
          description={
            unavailable
              ? '可以刷新重试，或先查看本题解析。'
              : '你在相同知识点下尚未积累可对照的练习记录。继续完成独立练习后，系统会自动汇聚对照。'
          }
        />
      ) : (
        <>
          <section className="wbv2-bt-channel" aria-label="历史上同类错法">
            <h3 className="wbv2-bt-channel-title">警惕复发 · 同类错法（{similarMistakes.length}）</h3>
            {similarMistakes.length === 0 ? (
              <p className="wbv2-bt-meta-text">暂未发现历史同类错法，这是一次新的错因样本。</p>
            ) : (
              <ul className="wbv2-bt-list">
                {similarMistakes.map(({ evidence, inference }) => {
                  const stageLabel = inference.errorStage ? ERROR_STAGE_LABELS[inference.errorStage] ?? inference.errorStage : null;
                  const dateLabel = formatIsoDate(evidence.submittedAt);
                  const metaNote = [HELP_EXPOSURE_LABELS[evidence.helpExposure] ?? '', evidence.chapterTitle, dateLabel]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <li key={`${evidence.attemptId}:${evidence.questionId}`} className="wbv2-bt-card is-mistake">
                      <div className="wbv2-bt-card-meta">
                        {stageLabel && <Chip tone="amber">{stageLabel}</Chip>}
                        {inference.crossChapter && <Chip tone="neutral">跨章</Chip>}
                      </div>
                      <EvidenceSummary evidence={evidence} answerLabel="当时作答" metaNote={metaNote} />
                      <p className="wbv2-bt-note is-warn">{inference.mechanismSummary}</p>
                      <CardActions
                        evidence={evidence} originLabel="查看原题" paperId={paperId} questionId={questionId}
                        defaultTitle="历史同类错题" focusLabel="历史同类错法对照"
                        excerptParts={[
                          evidence.chapterTitle ? `历史来源：${evidence.chapterTitle}` : '',
                          evidence.learnerAnswer ? `原答：${evidence.learnerAnswer}` : '',
                          `错因：${inference.mechanismSummary}`,
                        ]}
                        onNavigateQuestion={onNavigateQuestion} onCite={onCite}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {faultMicrocardDrips.length > 0 && (
            <section className="wbv2-bt-channel" aria-label="碎片复习卡">
              <h3 className="wbv2-bt-channel-title">碎片复习卡 · 轻复习建议</h3>
              {dripError && <p className="wbv2-error" role="alert">{dripError}</p>}
              <ul className="wbv2-bt-list">
                {faultMicrocardDrips.map((drip) => {
                  const revoked = Boolean(revokedDripRules[drip.dripId]);
                  const busy = busyDripId === drip.dripId;
                  return (
                    <li key={drip.dripId} className="wbv2-bt-card">
                      <div className="wbv2-bt-card-meta">
                        <Chip tone="neutral">{drip.conceptTitle}</Chip>
                        <Chip tone="neutral">{drip.cardCount} 张微卡</Chip>
                      </div>
                      <p className="wbv2-bt-inference-text">
                        {revoked
                          ? `已关闭「${drip.conceptTitle}」的轻复习推送，之后不会再自动出现。`
                          : drip.caption}
                      </p>
                      <div className="wbv2-bt-card-actions">
                        <Button variant="text" size="sm" disabled={Boolean(busyDripId)} onClick={() => void handleToggleDripRevoke(drip)}>
                          {busy ? '保存中…' : revoked ? '恢复推送' : '关闭此建议'}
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
            {independentSuccesses.length === 0 ? (
              <p className="wbv2-bt-meta-text">暂未找到独立做对的相似原题；完成更多独立作答后会自动汇聚。</p>
            ) : (
              <ul className="wbv2-bt-list">
                {independentSuccesses.map(({ evidence, inference }) => {
                  const metaNote = ['无提示独立做对', evidence.chapterTitle, formatIsoDate(evidence.submittedAt)]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <li key={`${evidence.attemptId}:${evidence.questionId}`} className="wbv2-bt-card is-success">
                      <div className="wbv2-bt-card-meta">
                        <Chip tone="sage">独立做对</Chip>
                        {inference.crossChapter && <Chip tone="neutral">跨章</Chip>}
                      </div>
                      <p className="wbv2-bt-note is-ok">{inference.transferBridge}</p>
                      <EvidenceSummary evidence={evidence} answerLabel="独立作答" metaNote={metaNote} />
                      <CardActions
                        evidence={evidence} originLabel="直达原题" paperId={paperId} questionId={questionId}
                        defaultTitle="独立做对先例题" focusLabel="独立做对迁移先例"
                        excerptParts={[inference.transferBridge, evidence.learnerAnswer ? `当时作答：${evidence.learnerAnswer}` : '']}
                        onNavigateQuestion={onNavigateQuestion} onCite={onCite}
                      />
                    </li>
                  );
                })}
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
              <Button variant="filled" size="sm" href={nearMissResult.paperHref} onNavigate={onNavigateQuestion}>
                立即打开复验卷
              </Button>
            )}
          </div>
          {nearMissResult?.source === 'variant_pool' && (
            <p className="wbv2-bt-meta-text" role="status">已为你备好未做过的同族新题，可直接独立检验。</p>
          )}
          {nearMissResult?.source === 'pool_empty' && (
            <p className="wbv2-bt-meta-text" role="status">暂时没有新的未做变式题，可稍后再试或点「练一道同类题」。</p>
          )}
          {nearMissError && <p className="wbv2-error" role="alert">{nearMissError}</p>}
        </section>
      )}
    </SideSheet>
  );
}

/** Both review actions consume the same current, authorized backtrace read. */
export function WorkbookBacktraceReview({ open, onClose, onOpen, ...props }: Omit<DualBacktraceDrawerProps, 'resource'> & {
  onOpen: () => void;
}) {
  const { paperId, questionId, attemptId } = props;
  const resource = useLiveResource<DualBacktraceResult>({
    fetcher: signal => loadDualBacktrace(paperId, questionId, signal, attemptId),
    watchDeletionWatermark: true, refreshOnFocus: true, keepStaleOnError: false,
  });
  const target = !resource.error ? resource.data?.target : undefined;
  return (
    <>
      <div className="wbv2-variant-row">
        <Button variant="tonal" size="sm" aria-haspopup="dialog" aria-expanded={open} onClick={onOpen}>
          历史练习对照
        </Button>
      </div>
      <AdversarialPracticeCard itemId={questionId} attemptId={attemptId}
        questionId={target?.questionId} conceptId={target?.conceptIds?.[0]} />
      <DualBacktraceDrawer {...props} open={open} onClose={onClose} resource={resource} />
    </>
  );
}
