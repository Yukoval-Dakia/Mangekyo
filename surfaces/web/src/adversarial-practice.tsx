import { useCallback, useRef, useState } from 'react';
import { formatLearnerError, requestId, runAdversarialActivity } from './api';
import { isUlid } from './shared/safe-values';

type SpotActivity = {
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

type BridgeAnalogy = {
  readonly kind: 'mastery_bridge';
  readonly targetConceptTitle: string;
  readonly anchorTitle: string;
  readonly headline: string;
  readonly bridgeExplanation: string;
  readonly structuralMappings: readonly { readonly anchorElement: string; readonly targetElement: string; readonly whyItMaps: string }[];
  readonly analogyLimits: readonly string[];
  readonly quickCheckPrompt: string;
};

const validUlid = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && isUlid(trimmed) ? trimmed : undefined;
};

export type AdversarialPracticeProps = {
  readonly itemId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly conceptId?: string | undefined;
};

/** Silent-first Spot-the-Flaw & Mastery-Bridge client wired to POST /api/activities/adversarial. */
export function AdversarialPracticeCard({ itemId, questionId, attemptId, conceptId }: AdversarialPracticeProps) {
  const validQuestionId = validUlid(questionId);
  const validAttemptId = validUlid(attemptId);
  const validConceptId = validUlid(conceptId);
  const canSpot = Boolean(validQuestionId || (!itemId && validAttemptId));
  const canBridge = Boolean(validConceptId);

  const reqSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spot, setSpot] = useState<SpotActivity | null>(null);
  const [bridge, setBridge] = useState<BridgeAnalogy | null>(null);
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [rationale, setRationale] = useState('');
  const [revealed, setRevealed] = useState(false);

  const loadActivity = useCallback(async (kind: 'spot' | 'bridge') => {
    if (busy || (kind === 'spot' ? !canSpot : !validConceptId)) return;
    const seq = ++reqSeqRef.current;
    setBusy(true);
    setError(null);
    setSpot(null);
    setBridge(null);
    setSelectedStep(null);
    setRationale('');
    setRevealed(false);
    try {
      if (kind === 'spot') {
        const res = await runAdversarialActivity<{ readonly activity: SpotActivity }>({
          requestId: requestId(),
          kind: 'spot_the_flaw',
          ...(validQuestionId ? { questionId: validQuestionId } : {}),
          ...(validAttemptId ? { attemptId: validAttemptId } : {}),
        });
        if (reqSeqRef.current === seq) setSpot(res.activity);
      } else {
        const res = await runAdversarialActivity<{ readonly analogy: BridgeAnalogy }>({
          requestId: requestId(),
          kind: 'mastery_bridge',
          targetConceptId: validConceptId!,
        });
        if (reqSeqRef.current === seq) setBridge(res.analogy);
      }
    } catch (err) {
      if (reqSeqRef.current === seq) {
        setError(formatLearnerError(err, kind === 'spot' ? '暂时无法生成伪解答挑错练习。' : '暂时无法生成旧稳概念桥接类比。'));
      }
    } finally {
      if (reqSeqRef.current === seq) setBusy(false);
    }
  }, [busy, canSpot, validAttemptId, validConceptId, validQuestionId]);

  if (!canSpot && !canBridge) return null;

  return (
    <section className="study-cards" aria-label="反向挑错与旧稳桥接练习">
      <div className="study-actions">
        {canSpot && (
          <button type="button" className="tonal-button" disabled={busy} onClick={() => void loadActivity('spot')}>
            {busy ? '准备中…' : '看一份错解来挑错'}
          </button>
        )}
        {canBridge && (
          <button type="button" className="tonal-button" disabled={busy} onClick={() => void loadActivity('bridge')}>
            {busy ? '准备中…' : '用学过的概念类比'}
          </button>
        )}
      </div>

      {error && <p role="alert">{error}</p>}

      {spot && (
        <div>
          <h4>{spot.title}</h4>
          <p>{spot.prompt}</p>
          <ol>
            {spot.flawedSteps.map(step => (
              <li key={step.stepNumber}>
                <label>
                  <input type="radio" name="spot-flaw-step" checked={selectedStep === step.stepNumber} disabled={revealed}
                    onChange={() => setSelectedStep(step.stepNumber)} />{' '}
                  第 {step.stepNumber} 步：{step.statement}
                </label>
              </li>
            ))}
          </ol>
          <p>伪解答结论：{spot.plausibleConclusion}</p>
          {!revealed ? (
            <div>
              <textarea rows={2} placeholder="先锁定可疑步骤并写下你的判断依据，再揭晓漏洞…" value={rationale} onChange={e => setRationale(e.target.value)} />
              <button type="button" className="primary-button" disabled={selectedStep === null} onClick={() => setRevealed(true)}>锁定判断并揭晓漏洞</button>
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
          <h4>{bridge.headline}（借助已稳固概念「{bridge.anchorTitle}」）</h4>
          <p>{bridge.bridgeExplanation}</p>
          <ul>
            {bridge.structuralMappings.map((item, idx) => (
              <li key={idx}>{item.anchorElement} → {item.targetElement}（{item.whyItMaps}）</li>
            ))}
          </ul>
          {bridge.analogyLimits.length > 0 && <p>类比边界：{bridge.analogyLimits.join('；')}</p>}
          <p>自检问题：{bridge.quickCheckPrompt}</p>
        </div>
      )}
    </section>
  );
}
