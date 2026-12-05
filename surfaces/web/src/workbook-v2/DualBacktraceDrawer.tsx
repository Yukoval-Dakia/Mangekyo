import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DualBacktraceEntryWire } from '@mangekyo/kernel';
import { api, ApiError, requestId } from '../api.ts';
import { Message } from '../message.tsx';
import { formatIsoDate } from '../shared/format-time.ts';
import { fetchOptionalJson, isRecord, readSafeInt, readTrimmed } from '../shared/safe-values.ts';
import { Button, Chip, EmptyState, SideSheet } from '../ui';
import { deletedSubmission, loadFaultPatterns, submissionId, triggerNearMissVerify, type FaultPatternWire } from './api.ts';
import { InhibitionAnchorCard } from './InhibitionAnchorCard.tsx';
import type {
  DualBacktraceDrawerProps,
  DualBacktraceHelpExposure,
  DualBacktraceIndependentSuccess,
  DualBacktraceResult,
  DualBacktraceSimilarMistake,
  DualBacktraceTarget,
  FaultMicrocardDrip,
  NearMissVerifyResult,
} from './types.ts';

const ERROR_STAGE_LABELS: Readonly<Record<string, string>> = {
  reading: '审题漏条件',
  modeling: '概念建模偏差',
  strategy: '思路卡壳',
  execution: '计算或执行失误',
  expression: '表达规范丢分',
};

const HELP_EXPOSURE_LABELS: Readonly<Record<DualBacktraceHelpExposure, string>> = {
  none: '独立作答',
  unexposed: '独立作答',
  hint: '曾看提示',
  solution_seen: '曾看解析',
  worked_example: '曾照例题',
  assisted: '同伴协助',
  unknown: '协助情况未记',
};

function isSafeImageRef(ref: string | undefined): ref is string {
  const trimmed = readTrimmed(ref);
  return Boolean(
    trimmed &&
      (trimmed.startsWith('/') || trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('blob:')),
  );
}

type NormalizableEntry = DualBacktraceEntryWire & {
  readonly evidence: { readonly attemptId: string; readonly questionId: string; readonly helpExposure?: unknown };
};

function normalizeEntries<T extends NormalizableEntry>(rawList: unknown[] | null, requireUnassisted: boolean): T[] {
  const items: T[] = [];
  for (const item of rawList ?? []) {
    if (!isRecord(item) || !isRecord(item.evidence) || !isRecord(item.inference)) continue;
    const ev = item.evidence;
    if (typeof ev.attemptId !== 'string' || typeof ev.questionId !== 'string') continue;
    if (requireUnassisted && ev.helpExposure !== 'none' && ev.helpExposure !== 'unexposed') continue;
    items.push({
      ...(item as unknown as T),
      inference: {
        ...(item.inference as unknown as T['inference']),
        matchBasis: Array.isArray(item.inference.matchBasis)
          ? item.inference.matchBasis.filter((b): b is string => typeof b === 'string')
          : [],
      },
    });
  }
  return items;
}

function normalizeFaultDrips(rawList: unknown): readonly FaultMicrocardDrip[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.filter((item): item is FaultMicrocardDrip =>
    isRecord(item) &&
    typeof item.dripId === 'string' &&
    typeof item.attemptId === 'string' &&
    typeof item.questionId === 'string' &&
    typeof item.conceptId === 'string' &&
    typeof item.conceptTitle === 'string' &&
    typeof item.caption === 'string' &&
    (item.cardCount === 1 || item.cardCount === 2) &&
    item.revocable === true &&
    item.locksAdvancedTasks === false &&
    item.autoWritesMastery === false,
  );
}

function normalizeResult(raw: unknown): DualBacktraceResult | null {
  if (!isRecord(raw)) return null;
  const source = isRecord(raw.backtrace) ? raw.backtrace : isRecord(raw.dualBacktrace) ? raw.dualBacktrace : raw;
  const rawMistakes = Array.isArray(source.similarMistakes) ? source.similarMistakes : null;
  const rawSuccesses = Array.isArray(source.independentSuccesses) ? source.independentSuccesses : null;
  if (!rawMistakes && !rawSuccesses) return null;
  const drips = normalizeFaultDrips(source.faultMicrocardDrips);
  return {
    ...(isRecord(source.target) ? { target: source.target as DualBacktraceTarget } : {}),
    similarMistakes: normalizeEntries<DualBacktraceSimilarMistake>(rawMistakes, false),
    independentSuccesses: normalizeEntries<DualBacktraceIndependentSuccess>(rawSuccesses, true),
    excludedRevokedCount: readSafeInt(source.excludedRevokedCount, 1) ?? 0,
    ...(drips.length ? { faultMicrocardDrips: drips } : {}),
  };
}

type SharedEvidence = {
  readonly questionId: string;
  readonly paperId?: string | undefined;
  readonly chapterTitle?: string | undefined;
  readonly submittedAt?: string | undefined;
  readonly questionTitle?: string | undefined;
  readonly learnerAnswer?: string | undefined;
  readonly learnerQuote?: string | undefined;
  readonly sourceImageRef?: string | undefined;
};

function EvidenceSummary({
  evidence,
  answerLabel,
  metaNote,
}: {
  evidence: SharedEvidence;
  answerLabel: string;
  metaNote: string;
}) {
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

function OriginButton({
  questionId,
  label,
  onNavigateQuestion,
}: {
  questionId: string;
  label: string;
  onNavigateQuestion?: ((href: string) => void) | undefined;
}) {
  if (!questionId.trim()) return null;
  const href = `/materials/records/${encodeURIComponent(questionId)}`;
  return (
    <Button variant="text" size="sm" href={href} onNavigate={onNavigateQuestion}>
      {label}
    </Button>
  );
}

function resolveCitedPaperId(evidence: SharedEvidence, currentQuestionId: string, currentPaperId: string): string {
  return readTrimmed(evidence.paperId) ?? (evidence.questionId === currentQuestionId ? currentPaperId : '');
}

export function DualBacktraceDrawer({
  open,
  onClose,
  paperId,
  questionId,
  questionNumber,
  questionTitle,
  initialData,
  endpoint,
  onCite,
  onNavigateQuestion,
}: DualBacktraceDrawerProps) {
  const abortRef = useRef<AbortController | null>(null);
  const hasInitialData = initialData !== undefined && initialData !== null;
  const resolvedEndpoint =
    endpoint ?? `/api/papers/${encodeURIComponent(paperId)}/items/${encodeURIComponent(questionId)}/backtrace`;

  const [fetched, setFetched] = useState<DualBacktraceResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [nearMissBusy, setNearMissBusy] = useState(false);
  const [nearMissResult, setNearMissResult] = useState<NearMissVerifyResult | null>(null);
  const [nearMissError, setNearMissError] = useState<string | null>(null);
  const [revokedDripRules, setRevokedDripRules] = useState<Readonly<Record<string, { readonly id: string; readonly rev: number }>>>({});
  const [busyDripId, setBusyDripId] = useState<string | null>(null);
  const [dripError, setDripError] = useState<string | null>(null);
  const [faultPatterns, setFaultPatterns] = useState<readonly FaultPatternWire[]>([]);

  const targetKey = `${paperId}:${questionId}:${endpoint ?? ''}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const pendingDripReqIdRef = useRef<Record<string, string>>({});
  const nearMissPendingReqIdRef = useRef<string | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    setFetched(null);
    setUnavailable(false);
    setLoading(false);
    setNearMissBusy(false);
    setNearMissResult(null);
    setNearMissError(null);
    setRevokedDripRules({});
    setBusyDripId(null);
    setDripError(null);
    setFaultPatterns([]);
    pendingDripReqIdRef.current = {};
    nearMissPendingReqIdRef.current = null;
  }, [paperId, questionId, endpoint]);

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

  const loadBacktrace = useCallback(async () => {
    if (hasInitialData) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setUnavailable(false);
    try {
      const body = await fetchOptionalJson(resolvedEndpoint, controller.signal);
      if (controller.signal.aborted) return;
      const normalized = normalizeResult(body);
      setFetched(normalized);
      setUnavailable(normalized === null);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [hasInitialData, resolvedEndpoint]);

  useEffect(() => {
    if (!open || hasInitialData) return;
    void loadBacktrace();
    return () => abortRef.current?.abort();
  }, [open, hasInitialData, loadBacktrace]);

  const data = useMemo(
    () => (hasInitialData ? normalizeResult(initialData) : fetched),
    [fetched, hasInitialData, initialData],
  );

  const similarMistakes = data?.similarMistakes ?? [];
  const independentSuccesses = data?.independentSuccesses ?? [];
  const faultMicrocardDrips = data?.faultMicrocardDrips ?? [];
  const firstConceptId = faultMicrocardDrips[0]?.conceptId;

  useEffect(() => {
    if (!open) return;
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
  }, [open, firstConceptId]);
  const excludedRevokedCount = data?.excludedRevokedCount ?? 0;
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
      subtitle={data ? `同类错法 ${similarMistakes.length} · 独立做对 ${independentSuccesses.length}` : '对照过去同类错因与成功先例'}
      mobileMode="bottom-sheet"
      headerActions={
        !hasInitialData ? (
          <Button variant="text" size="sm" disabled={loading} onClick={() => void loadBacktrace()}>
            {loading ? '检索中…' : '刷新'}
          </Button>
        ) : undefined
      }
      footer={
        excludedRevokedCount > 0 ? (
          <p className="wbv2-bt-meta-text" role="note">
            已按你的隐私设置跳过 {excludedRevokedCount} 条记录
          </p>
        ) : undefined
      }
    >
      {faultPatterns.length > 0 && (
        <section className="wbv2-bt-channel" aria-label="安静抑制锚" style={{ display: 'grid', gap: '8px' }}>
          {faultPatterns.map(pattern => (
            <InhibitionAnchorCard key={pattern.id} pattern={pattern} compact />
          ))}
        </section>
      )}

      {loading ? (
        <EmptyState compact title="正在检索历史对照…" description="正在比对过往同类错法与你独立做对的题目。" />
      ) : unavailable || (bothEmpty && data !== null) ? (
        <EmptyState
          compact
          title={unavailable ? '暂未找到历史对照记录' : '还没有可对照的历史练习'}
          description={
            unavailable
              ? '这道题暂时没有历史对照记录；可以先看本题解析，或带题问同伴定位错因。'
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
                      <div className="wbv2-bt-card-actions">
                        <OriginButton questionId={evidence.questionId} label="查看原题" onNavigateQuestion={onNavigateQuestion} />
                        {onCite && (
                          <Button
                            variant="text"
                            size="sm"
                            onClick={() =>
                              onCite({
                                kind: 'question',
                                paperId: resolveCitedPaperId(evidence, questionId, paperId),
                                itemId: evidence.questionId,
                                title: evidence.questionTitle ?? '历史同类错题',
                                excerpt: [
                                  evidence.chapterTitle ? `历史来源：${evidence.chapterTitle}` : '',
                                  evidence.learnerAnswer ? `原答：${evidence.learnerAnswer}` : '',
                                  `错因：${inference.mechanismSummary}`,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')
                                  .slice(0, 240),
                                focusLabel: '历史同类错法对照',
                              })
                            }
                          >
                            问同伴
                          </Button>
                        )}
                      </div>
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
                      <div className="wbv2-bt-card-actions">
                        <OriginButton questionId={evidence.questionId} label="直达原题" onNavigateQuestion={onNavigateQuestion} />
                        {onCite && (
                          <Button
                            variant="text"
                            size="sm"
                            onClick={() =>
                              onCite({
                                kind: 'question',
                                paperId: resolveCitedPaperId(evidence, questionId, paperId),
                                itemId: evidence.questionId,
                                title: evidence.questionTitle ?? '独立做对先例题',
                                excerpt: [inference.transferBridge, evidence.learnerAnswer ? `当时作答：${evidence.learnerAnswer}` : '']
                                  .filter(Boolean)
                                  .join(' · ')
                                  .slice(0, 240),
                                focusLabel: '独立做对迁移先例',
                              })
                            }
                          >
                            问同伴
                          </Button>
                        )}
                      </div>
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
