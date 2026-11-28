import { useCallback, useEffect, useRef, useState } from 'react';
import { api, requestId } from './api';

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const validUlid = (value: string | undefined): string | undefined =>
  value && ULID_RE.test(value.trim()) ? value.trim() : undefined;

export type SpotTheFlawResponse = {
  readonly activity: {
    readonly kind: 'spot_the_flaw';
    readonly title: string;
    readonly prompt: string;
    readonly flawedSteps: readonly { readonly stepNumber: number; readonly statement: string }[];
    readonly plausibleConclusion: string;
    readonly checkpoint: {
      readonly flawedStepNumber: number;
      readonly divergencePoint: string;
      readonly hiddenTrapReason: string;
      readonly correctionDirection: string;
    };
  };
};

export type MasteryBridgeResponse = {
  readonly analogy: {
    readonly kind: 'mastery_bridge';
    readonly targetConceptTitle: string;
    readonly anchorTitle: string;
    readonly headline: string;
    readonly bridgeExplanation: string;
    readonly structuralMappings: readonly {
      readonly anchorElement: string;
      readonly targetElement: string;
      readonly whyItMaps: string;
    }[];
    readonly analogyLimits: readonly string[];
    readonly quickCheckPrompt: string;
  };
};

export function requestSpotTheFlaw(input: {
  readonly questionId?: string;
  readonly attemptId?: string;
  readonly conceptId?: string;
  readonly requestId?: string;
}) {
  return api<SpotTheFlawResponse>('/activities/adversarial', {
    method: 'POST',
    body: {
      requestId: input.requestId ?? requestId(),
      kind: 'spot_the_flaw',
      ...(input.questionId ? { questionId: input.questionId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.conceptId ? { conceptId: input.conceptId } : {}),
    },
  });
}

export function requestMasteryBridge(input: {
  readonly targetConceptId: string;
  readonly learnerStickingPoint?: string;
  readonly requestId?: string;
}) {
  return api<MasteryBridgeResponse>('/activities/adversarial', {
    method: 'POST',
    body: {
      requestId: input.requestId ?? requestId(),
      kind: 'mastery_bridge',
      targetConceptId: input.targetConceptId,
      ...(input.learnerStickingPoint ? { learnerStickingPoint: input.learnerStickingPoint } : {}),
    },
  });
}

export type AdversarialPracticeProps = {
  readonly paperId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly conceptId?: string | undefined;
};

type BacktraceTargetResponse = {
  readonly target?: {
    readonly questionId?: string;
    readonly conceptIds?: readonly string[];
  };
};

/** Silent-first Spot-the-Flaw & Mastery-Bridge client wired to POST /api/activities/adversarial. */
export function AdversarialPracticeCard({ paperId, itemId, questionId, attemptId, conceptId }: AdversarialPracticeProps) {
  const propQuestionId = validUlid(questionId);
  const validAttemptId = validUlid(attemptId);
  const propConceptId = validUlid(conceptId);

  const [resolvedTarget, setResolvedTarget] = useState<{ questionId?: string; conceptId?: string }>({});

  useEffect(() => {
    setResolvedTarget({});
    if (!paperId || !itemId || (propQuestionId && propConceptId)) return;
    const controller = new AbortController();
    api<BacktraceTargetResponse>(
      `/papers/${encodeURIComponent(paperId)}/items/${encodeURIComponent(itemId)}/backtrace`,
      { signal: controller.signal, cache: 'no-store' },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        const resolvedQ = validUlid(res?.target?.questionId);
        const resolvedC = validUlid(res?.target?.conceptIds?.[0]);
        setResolvedTarget({
          ...(resolvedQ ? { questionId: resolvedQ } : {}),
          ...(resolvedC ? { conceptId: resolvedC } : {}),
        });
      })
      .catch(() => {
        // Optional enrichment: keep component fail-closed when backtrace target is unavailable.
      });
    return () => controller.abort();
  }, [itemId, paperId, propConceptId, propQuestionId]);

  const validQuestionId = propQuestionId ?? resolvedTarget.questionId;
  const validConceptId = propConceptId ?? resolvedTarget.conceptId;
  const canSpot = Boolean(validQuestionId || (!itemId && validAttemptId));
  const canBridge = Boolean(validConceptId);

  const reqSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spot, setSpot] = useState<SpotTheFlawResponse['activity'] | null>(null);
  const [bridge, setBridge] = useState<MasteryBridgeResponse['analogy'] | null>(null);
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [rationale, setRationale] = useState('');
  const [revealed, setRevealed] = useState(false);

  const loadSpot = useCallback(async () => {
    if (busy || !canSpot) return;
    const seq = ++reqSeqRef.current;
    setBusy(true);
    setError(null);
    setSpot(null);
    setBridge(null);
    setSelectedStep(null);
    setRationale('');
    setRevealed(false);
    try {
      const res = await requestSpotTheFlaw({
        ...(validQuestionId ? { questionId: validQuestionId } : {}),
        ...(validAttemptId ? { attemptId: validAttemptId } : {}),
        ...(validConceptId ? { conceptId: validConceptId } : {}),
      });
      if (reqSeqRef.current !== seq) return;
      setSelectedStep(null);
      setRationale('');
      setRevealed(false);
      setSpot(res.activity);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      setError(err instanceof Error && err.message ? err.message : '暂时无法生成伪解答挑错练习。');
    } finally {
      if (reqSeqRef.current === seq) setBusy(false);
    }
  }, [busy, canSpot, validAttemptId, validConceptId, validQuestionId]);

  const loadBridge = useCallback(async () => {
    if (busy || !validConceptId) return;
    const seq = ++reqSeqRef.current;
    setBusy(true);
    setError(null);
    setSpot(null);
    setBridge(null);
    setSelectedStep(null);
    setRationale('');
    setRevealed(false);
    try {
      const res = await requestMasteryBridge({ targetConceptId: validConceptId });
      if (reqSeqRef.current !== seq) return;
      setBridge(res.analogy);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      setError(err instanceof Error && err.message ? err.message : '暂时无法生成旧稳概念桥接类比。');
    } finally {
      if (reqSeqRef.current === seq) setBusy(false);
    }
  }, [busy, validConceptId]);

  if (!canSpot && !canBridge) return null;

  return (
    <section className="study-cards" aria-label="反向挑错与旧稳桥接练习">
      <div className="study-actions">
        {canSpot && (
          <button type="button" className="tonal-button" disabled={busy} onClick={() => void loadSpot()}>
            {busy ? '准备中…' : '伪解答挑隐藏漏洞'}
          </button>
        )}
        {canBridge && (
          <button type="button" className="tonal-button" disabled={busy} onClick={() => void loadBridge()}>
            {busy ? '准备中…' : '用已掌握概念桥接'}
          </button>
        )}
      </div>

      {error && <p role="alert">{error}</p>}

      {spot && (
        <div>
          <h4>{spot.title}</h4>
          <p>{spot.prompt}</p>
          <ol>
            {spot.flawedSteps.map((step) => (
              <li key={step.stepNumber}>
                <label>
                  <input
                    type="radio"
                    name="spot-flaw-step"
                    checked={selectedStep === step.stepNumber}
                    disabled={revealed}
                    onChange={() => setSelectedStep(step.stepNumber)}
                  />{' '}
                  第 {step.stepNumber} 步：{step.statement}
                </label>
              </li>
            ))}
          </ol>
          <p>伪解答结论：{spot.plausibleConclusion}</p>
          {!revealed ? (
            <div>
              <textarea
                rows={2}
                placeholder="先锁定可疑步骤并写下你的判断依据，再揭晓漏洞…"
                value={rationale}
                onChange={(event) => setRationale(event.target.value)}
              />
              <button
                type="button"
                className="primary-button"
                disabled={selectedStep === null}
                onClick={() => setRevealed(true)}
              >
                锁定判断并揭晓漏洞
              </button>
            </div>
          ) : (
            <div role="status">
              <p>
                <strong>
                  {selectedStep === spot.checkpoint.flawedStepNumber
                    ? `命中隐藏漏洞（第 ${spot.checkpoint.flawedStepNumber} 步）`
                    : `实际漏洞在第 ${spot.checkpoint.flawedStepNumber} 步（你选择了第 ${selectedStep} 步）`}
                </strong>
              </p>
              <p>分叉点：{spot.checkpoint.divergencePoint}</p>
              <p>陷阱成因：{spot.checkpoint.hiddenTrapReason}</p>
              <p>修正方向：{spot.checkpoint.correctionDirection}</p>
            </div>
          )}
        </div>
      )}

      {bridge && (
        <div>
          <h4>
            {bridge.headline}（借助已稳固概念「{bridge.anchorTitle}」）
          </h4>
          <p>{bridge.bridgeExplanation}</p>
          <ul>
            {bridge.structuralMappings.map((item, idx) => (
              <li key={idx}>
                {item.anchorElement} → {item.targetElement}（{item.whyItMaps}）
              </li>
            ))}
          </ul>
          {bridge.analogyLimits.length > 0 && (
            <p>类比边界：{bridge.analogyLimits.join('；')}</p>
          )}
          <p>自检问题：{bridge.quickCheckPrompt}</p>
        </div>
      )}
    </section>
  );
}
