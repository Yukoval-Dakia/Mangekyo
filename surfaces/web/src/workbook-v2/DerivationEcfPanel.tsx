import { useState, type FormEvent } from 'react';
import { Button } from '../ui';
import type { StepVerdictWire } from './types.ts';

export type { StepVerdictWire } from './types.ts';

const carriedNote = (k: number) => `此步推演手法正确，仅受第 ${k + 1} 步牵连（顺错续推，不重复扣过程分）`;

/**
 * 多步推导 ECF 复盘面板：首断点钉死 × 顺错续推免冤 × 原位单步修补重验。
 * 只钉一个分歧步；不顺带整面判错；不输出整段标准解答（零剧透）。
 */
export function DerivationEcfPanel({ stepVerdicts, busy = false, onRepairStep }: {
  readonly stepVerdicts: readonly StepVerdictWire[]; readonly busy?: boolean | undefined;
  readonly onRepairStep?: ((repairedStepIndex: number, revisedStepText: string) => void) | undefined;
}) {
  const divergence = stepVerdicts.find(v => v.status === 'first_divergence');
  const [draft, setDraft] = useState('');
  const [editingStep, setEditingStep] = useState<number | null>(null);
  if (stepVerdicts.length < 2) return null;
  if (!divergence) return <p role="status">这一步已修补，原作答保留，不计作独立答对。</p>;
  const k = divergence.stepIndex;
  const canRepair = Boolean(onRepairStep) && !busy;
  const editable = (v: StepVerdictWire) =>
    v.status === 'first_divergence' || (Boolean(divergence.tentative) && v.status === 'unknown');
  function submitRepair(event: FormEvent) {
    event.preventDefault();
    const target = editingStep !== null && stepVerdicts.some(v => v.stepIndex === editingStep && editable(v))
      ? editingStep : k;
    if (!draft.trim() || !onRepairStep || busy) return;
    onRepairStep(target, draft.trim());
  }
  return (
    <section className="wbv2-ecf" aria-label="分步推导复盘">
      <span className="wbv2-ecf-title">
        分步推导复盘 · {divergence.tentative ? '首个分岔点待确认，先核对' : '首个分岔点在'}第 {k + 1} 步
      </span>
      <p className="wbv2-attach-note">只修补这一步，保留原作答，不计作独立答对。</p>
      <ol className="wbv2-ecf-steps">
        {stepVerdicts.map(v => {
          const tone = v.status === 'valid'
            ? 'is-valid'
            : v.status === 'carried_forward_valid'
              ? 'is-carried'
              : v.status === 'unknown' ? 'is-unknown' : 'is-divergence';
          const mark = v.status === 'valid' || v.status === 'carried_forward_valid'
            ? '✓' : v.status === 'unknown' ? '·' : '!';
          const canEditStep = editable(v);
          if (!canEditStep && v.status !== 'carried_forward_valid') {
            return (
              <li key={v.stepIndex} className={`wbv2-ecf-step ${tone}`}>
                <span className="wbv2-ecf-mark" aria-hidden="true">{mark}</span>
                <span className="wbv2-ecf-text">{v.stepText}</span>
              </li>
            );
          }
          const isEditing = editingStep === v.stepIndex;
          return (
            <li key={v.stepIndex} className={`wbv2-ecf-step ${tone}`}>
              <span className="wbv2-ecf-mark" aria-hidden="true">{mark}</span>
              <div className="wbv2-ecf-divergence-body">
                <span className="wbv2-ecf-text">{v.stepText}</span>
                {v.status === 'carried_forward_valid' && (
                  <p className="wbv2-ecf-footnote">{carriedNote(v.affectedByStep ?? k)}</p>
                )}
                {canEditStep && (
                  <>
                    {v.status === 'first_divergence' && v.minimalQuestion && (
                      <p className="wbv2-ecf-question">{v.minimalQuestion}</p>
                    )}
                    {isEditing ? (
                      <form className="wbv2-ecf-repair" onSubmit={submitRepair}>
                        <input
                          type="text" value={draft} disabled={busy} maxLength={2000}
                          aria-label={`修补第 ${v.stepIndex + 1} 步`}
                          onChange={e => setDraft(e.currentTarget.value)}
                        />
                        <Button variant="tonal" size="sm" type="submit" disabled={!draft.trim() || busy}>
                          只重验这一步
                        </Button>
                      </form>
                    ) : (
                      <Button
                        variant={v.status === 'first_divergence' ? 'tonal' : 'text'}
                        size="sm" disabled={!canRepair}
                        aria-label={v.status === 'first_divergence' ? undefined : `修补第 ${v.stepIndex + 1} 步`}
                        onClick={() => { setDraft(v.stepText); setEditingStep(v.stepIndex); }}
                      >
                        {v.status === 'first_divergence' ? '只重验这一步' : '改修这一步'}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
