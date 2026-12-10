import { expect, it } from 'vitest';
import { summarizeStrokeHotspots, type StrokeTrace } from './views/anchored-pdf-strokes.ts';
import type { PaperProcessPage, PaperProcessStep } from './views/paper-process.ts';
import { assessPaperProcess, executionFingerprint, wisePaperFeedback } from './views/paper-process-assessment.ts';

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
