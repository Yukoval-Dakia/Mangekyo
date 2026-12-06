import { useState } from 'react';
import './paper-overlay.css';

type Crop = { readonly bbox: readonly [number, number, number, number] };
type Choice = 'first' | 'second' | 'insufficient-evidence';
export type PaperOverlayPage = {
  readonly sourceId: string;
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly state: 'ready' | 'blurred';
  readonly canDiagnosePdf?: boolean;
  readonly feedback: string | null;
  readonly assessment: {
    readonly steps: readonly {
      readonly id: string;
      readonly question: number;
      readonly text: string;
      readonly track: string;
      readonly evidenceCropRef: Crop;
      readonly conceptual_cause?: string;
    }[];
    readonly grader_audit: readonly { readonly index: number; readonly kind: string; readonly step: number;
      readonly patch: string; readonly evidenceCropRef: Crop }[];
    readonly clarification: readonly { readonly id: string; readonly alternatives: readonly [string, string];
      readonly state: 'optional' | Choice }[];
  };
};

function position({ bbox: [left, top, right, bottom] }: Crop, width: number, height: number) {
  return { left: `${left * 100 / width}%`, top: `${top * 100 / height}%`,
    width: `${(right - left) * 100 / width}%`, height: `${(bottom - top) * 100 / height}%` };
}

export function PaperOverlay({ page, image, selectReading, busy, diagnose }: {
  readonly page: PaperOverlayPage;
  readonly image: (stepId?: string) => string;
  readonly selectReading: (id: string, choice: Choice) => void;
  readonly busy: boolean;
  readonly diagnose?: (() => void) | undefined;
}) {
  const [audit, setAudit] = useState(false);
  const [shownStep, setShownStep] = useState<string>();
  const { steps, grader_audit, clarification } = page.assessment;
  if (page.state === 'blurred') return <p>第 {page.page} 页的笔迹暂时看不清。<a href={image()}>查看原图</a></p>;
  return <article className="paper-process-page">
    <h3>第 {page.page} 页</h3>
    {diagnose && <div>
      <p>确认后会将本页有笔迹的答题区域及独立红笔批注层发给已配置的视觉模型，用于复盘。</p>
      <button type="button" className="tonal-button" disabled={busy} onClick={diagnose}>发送并分析本页</button>
    </div>}
    <button type="button" className="tonal-button" aria-pressed={audit} onClick={() => setAudit(value => !value)}>
      {audit ? '切回作答步骤' : '切到 18 秒阅卷视角'}
    </button>
    <div className="paper-process-photo" data-grader-view={audit || undefined}
      style={{ aspectRatio: `${page.width} / ${page.height}` }}>
      <img src={image()} alt={`第 ${page.page} 页作答原图`} loading="lazy"/>
      {audit ? grader_audit.map(anchor => <span key={`${anchor.index}.${anchor.kind}.${anchor.step}`}
        className="paper-process-anchor" style={position(anchor.evidenceCropRef, page.width, page.height)}/>)
        : steps.filter(step => step.track === 'student_work' || step.track === 'execution').map(step =>
          <span key={step.id} className="paper-process-step" style={position(step.evidenceCropRef, page.width, page.height)}/>)}
    </div>
    {audit ? (grader_audit.length ? <ul>{grader_audit.map(anchor =>
      <li key={`${anchor.index}.${anchor.kind}.${anchor.step}`}>第 {anchor.index} 题 · {anchor.patch}</li>)}</ul>
      : <p>这页暂无可定位的采分提示。</p>)
      : <ol className="paper-process-transcript">{steps.filter(step => step.track !== 'grader_annotation').map(step =>
        <li key={step.id}>
          <button type="button" className="text-button" aria-expanded={shownStep === step.id}
            onClick={() => setShownStep(current => current === step.id ? undefined : step.id)}>
            第 {step.question} 题 · {step.track === 'unverified_hypothesis' ? '原图待核对' : step.text}
          </button>
          {shownStep === step.id && <img className="paper-process-crop" src={image(step.id)} alt={`第 ${step.question} 题步骤原图`}/>}
          {step.conceptual_cause && <p>{step.conceptual_cause}</p>}
        </li>)}</ol>}
    {!audit && page.feedback && <p>{page.feedback}</p>}
    {!audit && clarification.map(item => <div key={item.id} className="paper-process-choice">
      {item.state === 'optional' ? <>
        <p>这一处你写的是哪一种？</p>
        <img className="paper-process-crop" src={image(item.id)} alt="两种读法对应的原图区域" loading="lazy"/>
        <div className="study-actions">
          <button type="button" className="tonal-button" disabled={busy}
            onClick={() => selectReading(item.id, 'first')}>{item.alternatives[0]}</button>
          <button type="button" className="tonal-button" disabled={busy}
            onClick={() => selectReading(item.id, 'second')}>{item.alternatives[1]}</button>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => selectReading(item.id, 'insufficient-evidence')}>先跳过</button>
        </div>
      </> : <p>{item.state === 'insufficient-evidence' ? '已跳过，证据不足。'
        : `已记录读法「${item.alternatives[item.state === 'first' ? 0 : 1]}」。`}</p>}
    </div>)}
  </article>;
}
