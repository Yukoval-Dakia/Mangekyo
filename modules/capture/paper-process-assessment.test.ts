import { expect, it } from 'vitest';
import { summarizeStrokeHotspots, type StrokeTrace } from './views/anchored-pdf-strokes.ts';
import { paperProcessQuestion, type PaperProcessPage, type PaperProcessStep } from './views/paper-process.ts';
import { assessPaperProcess, executionFingerprint, wisePaperFeedback } from './views/paper-process-assessment.ts';
import { projectPaperProcessReview } from './views/paper-process-assessment-view.ts';
import { paperProcessDecoders } from './views/paper-process-decode.ts';
import { refinePdfSteps } from './views/pdf-process-diagnostic.ts';

const sha256 = 'a'.repeat(64);
const rawStep:PaperProcessStep={ink:'student',trace:'clear',text:'x > 0',evidenceCropRef:{page:1,sha256,bbox:[20,30,110,70]},changesConclusion:false,downstreamResolves:true,};
const ambiguous:PaperProcessStep={...rawStep,trace:'ambiguous',changesConclusion:true,downstreamResolves:false,alternatives:['0','6'],};

function page(steps: readonly PaperProcessStep[]): PaperProcessPage {
  return { page: 1, sha256, width: 800, height: 1000, state: 'ready',
    questions: [{ index: 1, number: '1', steps, audits: [{ kind: 'domain', step: 0 }] }],
  };
}

it('keeps grading anchors and legible handwriting out of competence', () => {
  const input = page([rawStep]);
  const assessment = assessPaperProcess(input);
  expect(assessment).toMatchObject({ independence: 'unknown', competence_evidence: [], steps: [{ ekfWeight: 0, track: 'student_work' }] });
  expect(assessment.grader_audit).toMatchObject([{ kind: 'domain', evidenceCropRef: rawStep.evidenceCropRef }]);
  expect(Array.from(assessment.grader_audit[0]?.patch ?? '').length).toBeLessThanOrEqual(20);
});

it('assigns zero weight to red, altered, conflicting, and execution-only steps', () => {
  const result=assessPaperProcess(page([{...rawStep,ink:'red'},{...rawStep,trace:'altered'},{...rawStep,trace:'diagram_conflict'},{...rawStep,execution_slip_type:'copied_symbol'},]));
  expect(result.competence_evidence).toEqual([]);
  expect(result.grader_audit).toEqual([]);
  expect(result.steps.map(step=>[step.track,step.ekfWeight])).toEqual([['grader_annotation',0],['unverified_hypothesis',0],['unverified_hypothesis',0],['execution',0],]);
});

it('keeps a blank exam item at zero weight despite a transcribed stroke', () => {
  const result=assessPaperProcess({...page([rawStep]),items:[{index:1,number:'1',result:'blank',bbox:[20,30,110,70]}],});
  expect(result.competence_evidence).toEqual([]);
  expect(result.steps).toMatchObject([{ text: 'x > 0', ekfWeight: 0 }]);
});

it('offers two dismissible readings only when they flip the conclusion and algebra cannot resolve it', () => {
  const input=page([{...ambiguous,changesConclusion:false},{...ambiguous,downstreamResolves:true},{...ambiguous,trace:'altered'},ambiguous,ambiguous,ambiguous,]);
  const id = `${sha256}.1.3`;
  const result = assessPaperProcess(input, { choices: { [id]: 'insufficient-evidence' } });
  expect(result.clarification).toMatchObject([{id,state:'insufficient-evidence',alternatives:['0','6']},{id:`${sha256}.1.4`,state:'optional'},]);
  expect(result.competence_evidence).toEqual([]);
});

it('只重算已确认的读法，保持未知和原始证据都不变', () => {
  const input = page([ambiguous, ambiguous]);
  const id = `${sha256}.1.0`;
  const result = assessPaperProcess(input, { choices: { [id]: 'second', [`${sha256}.1.1`]: 'insufficient-evidence' } });
  expect(result.clarification[0]).toMatchObject({ state: 'second', changesConclusion: true, downstreamResolves: false });
  expect(result.steps).toMatchObject([
    { track: 'student_work', text: '6', ekfWeight: 0 },
    { track: 'unverified_hypothesis', ekfWeight: 0 },
  ]);
  expect(result.competence_evidence).toEqual([]);
  expect(input.questions[0]?.steps[0]).toEqual(ambiguous);
});

it.each(['fixed_step', 'answer_only', 'unverified'])('同题红笔对照 %s 经过解码、精读和重投影仍锚定黑笔原步', status => {
  const annotation = { status, note: '对照本步原迹', stepId: '模型不能指定目标' };
  const step = { ...rawStep, bbox: rawStep.evidenceCropRef.bbox, redCorrectionAlignment: annotation };
  const decode = (hasRedInk: boolean, redOnly = false) => paperProcessDecoders.question(
    { steps: [step], audits: [] }, page([]),
    { index: 1, number: '1', hasRedInk, redOnlyAt: () => redOnly, toPixels: box => box },
  );
  const coarse = decode(true);
  const fine = decode(false);
  expect(fine.steps[0]?.redCorrectionAlignment).toBeUndefined();
  expect(decode(true, true).steps[0]?.redCorrectionAlignment).toBeUndefined();
  const question = refinePdfSteps(coarse, fine);
  expect(assessPaperProcess({ ...page([]), questions: [question] }).redCorrectionAlignment)
    .toEqual([{ stepId: `${sha256}.1.0`, status, note: annotation.note }]);
  const split = { ...fine, steps: [rawStep, rawStep] };
  expect(refinePdfSteps(coarse, split)).toEqual(split);
});

it('忽略无效的红笔订正判定，兼容未提供对照的原卷', () => {
  const question = paperProcessQuestion({
    index: 1,
    number: '1',
    audits: [],
    steps: [
      { ...rawStep, redCorrectionAlignment: { status: 'answer_only', note: '红笔只补出最终结果，本步尚未改写' } },
      { ...rawStep, redCorrectionAlignment: { status: 'correct', note: '不接受自定义结论' } },
    ],
  }, { page: 1, sha256, width: 800, height: 1000, state: 'ready' });
  expect(question.steps[0]?.redCorrectionAlignment).toEqual({
    status: 'answer_only', note: '红笔只补出最终结果，本步尚未改写',
  });
  expect(question.steps[1]?.redCorrectionAlignment).toBeUndefined();
  const result = assessPaperProcess({ ...page([]), questions: [question] });
  expect(result.redCorrectionAlignment).toEqual([{
    stepId: `${sha256}.1.0`, status: 'answer_only', note: '红笔只补出最终结果，本步尚未改写',
  }]);
  expect(assessPaperProcess(page([])).redCorrectionAlignment).toBeUndefined();
});

it('counts confirmed slips across distinct runs and releases three repeated checks only within 48 hours', () => {
  const all=assessPaperProcess(page([{...rawStep,execution_slip_type:'missed_negation'},{...rawStep,execution_slip_type:'copied_symbol'},{...rawStep,execution_slip_type:'scratch_mismatch'},{...rawStep,execution_slip_type:'carryover'},{...rawStep,ink:'red',execution_slip_type:'carryover'},]));
  const runs = [{ id: 'first', pages: [all, all] }, { id: 'second', pages: [all] }];
  const examAt = Date.UTC(2026, 11, 10);
  const inside = executionFingerprint(runs, { examAt, now: examAt - 48 * 3600_000 });
  expect(inside.counts.map(group => group.papers)).toEqual([2, 2, 2, 2]);
  expect(inside.preExamChecks.map(group => group.type)).toEqual(['missed_negation', 'copied_symbol', 'scratch_mismatch']);
  expect(executionFingerprint(runs, { examAt, now: examAt - 49 * 3600_000 }).preExamChecks).toEqual([]);
});

it('summarizes pause (>2500ms) and erase hotspots per slot without double-counting overlapping eraser strokes', () => {
  const slots = [
    { itemId: 'q1', slotId: 'answer', page: 1, bbox: [100, 100, 300, 200] as const },
    { itemId: 'q2', slotId: 'answer', page: 1, bbox: [100, 260, 300, 360] as const },
  ];
  const trace: StrokeTrace = {
    version: 1,
    pages: [{
      page: 1,
      strokes: [
        { ink: 'black', points: [{ x: 150, y: 150, t: 100 }, { x: 200, y: 150, t: 500 }] },
        { ink: 'eraser', points: [{ x: 200, y: 150, t: 4200 }, { x: 220, y: 150, t: 4900 }] },
        { ink: 'black', points: [{ x: 150, y: 310, t: 6000 }, { x: 250, y: 310, t: 6400 }] },
        { ink: 'eraser', points: [{ x: 200, y: 310, t: 7000 }, { x: 200, y: 310, t: 7400 }] },
      ],
      intervals: [
        { kind: 'pause', start: 500, end: 2500 }, // exactly 2000ms -> ignored
        { kind: 'pause', start: 500, end: 4000 }, // 3500ms -> pause hotspot in q1
        { kind: 'erase', start: 4100, end: 5100 }, // overlaps first eraser stroke -> counted once
      ],
    }],
  };
  const hotspots = summarizeStrokeHotspots(trace, slots, { width: 500, height: 500 });
  expect(hotspots).toEqual([
    { itemId: 'q1', slotId: 'answer', kind: 'pause', durationMs: 3500, x: 0.5, y: 0.5, count: 1, bbox: [0.2, 0.2, 0.6, 0.4] },
    { itemId: 'q1', slotId: 'answer', kind: 'erase', durationMs: 1000, x: 0.55, y: 0.5, count: 1, bbox: [0.2, 0.2, 0.6, 0.4] },
    { itemId: 'q2', slotId: 'answer', kind: 'erase', durationMs: 400, x: 0.5, y: 0.5, count: 1, bbox: [0.2, 0.52, 0.6, 0.72] },
  ]);
});

it('enriches process signals and neutral feedback from stroke hotspots without fabricating errors', () => {
  const hotspots = [
    { itemId: 'q1', slotId: 'answer', kind: 'pause' as const, durationMs: 4200, x: 0.4, y: 0.5, count: 1 },
    { itemId: 'q1', slotId: 'answer', kind: 'erase' as const, durationMs: 1400, x: 0.6, y: 0.5, count: 2 },
  ];
  const cleanPage: PaperProcessPage = { ...page([rawStep]), questions: [{ index: 1, number: '1', steps: [rawStep], audits: [] }] };
  const assessed = assessPaperProcess(cleanPage, { strokeHotspots: hotspots });
  expect(assessed.competence_evidence).toEqual([]);
  expect(assessed.grader_audit).toEqual([]);
  expect(assessed.steps).toMatchObject([{ track: 'student_work', ekfWeight: 0 }]);
  expect(assessed.processSignals).toEqual(['hesitation_hotspot', 'erase_rework']);
  expect(wisePaperFeedback(assessed)).toContain('较长停顿');
  expect(wisePaperFeedback(assessed)).toContain('反复擦改');

  const fp = executionFingerprint([{ id: 'r1', pages: [assessed] }, { id: 'r2', pages: [assessed] }]);
  expect(fp.counts).toEqual([]);
  expect(fp.processSignals).toMatchObject([
    { signal: 'hesitation_hotspot', papers: 2 },
    { signal: 'erase_rework', papers: 2 },
  ]);
});

it('falls back to upcoming study-goal exam clock when review.examAt is unset or expired', () => {
  const slipPage = page([{ ...rawStep, execution_slip_type: 'carryover' }]);
  const now = Date.UTC(2026, 11, 10, 0, 0, 0);
  const upcoming = now + 24 * 3600_000;
  const expired = now - 2 * 3600_000;
  const prior = { runId: 'r0', revision: 1, complete: true, expected: [1], pages: [{ sourceId: 's0', process: slipPage }] };
  const unset = projectPaperProcessReview(
    { runId: 'r1', revision: 1, complete: true, expected: [1], pages: [{ sourceId: 's1', process: slipPage }] },
    [prior], now, undefined, upcoming,
  );
  expect(unset.execution_fingerprint.preExamChecks.map(item => item.type)).toEqual(['carryover']);
  const expiredView = projectPaperProcessReview(
    {
      runId: 'r2', revision: 1, complete: true, expected: [1],
      review: { realExam: false, choices: {}, examAt: expired },
      pages: [{ sourceId: 's2', process: slipPage }],
    },
    [prior], now, undefined, upcoming,
  );
  expect(expiredView.execution_fingerprint.preExamChecks.map(item => item.type)).toEqual(['carryover']);
  const explicitFar = projectPaperProcessReview(
    {
      runId: 'r3', revision: 1, complete: true, expected: [1],
      review: { realExam: false, choices: {}, examAt: now + 72 * 3600_000 },
      pages: [{ sourceId: 's3', process: slipPage }],
    },
    [prior], now, undefined, upcoming,
  );
  expect(explicitFar.execution_fingerprint.preExamChecks).toEqual([]);
});
