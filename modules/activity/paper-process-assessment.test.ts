import { expect, it } from 'vitest';
import type { PaperProcessPage, PaperProcessStep } from '@mangekyo/module-capture/facts/intake-document';
import { assessPaperProcess, executionFingerprint } from './paper-process-assessment.ts';

const sha256 = 'a'.repeat(64);
const rawStep: PaperProcessStep = {
  ink: 'student', trace: 'clear', text: 'x > 0', evidenceCropRef: { page: 1, sha256, bbox: [20, 30, 110, 70] },
  changesConclusion: false, downstreamResolves: true,
};
const ambiguous: PaperProcessStep = {
  ...rawStep, trace: 'ambiguous', changesConclusion: true, downstreamResolves: false, alternatives: ['0', '6'],
};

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
  const result = assessPaperProcess(page([
    { ...rawStep, ink: 'red' },
    { ...rawStep, trace: 'altered' },
    { ...rawStep, trace: 'diagram_conflict' },
    { ...rawStep, execution_slip_type: 'copied_symbol' },
  ]));
  expect(result.competence_evidence).toEqual([]);
  expect(result.grader_audit).toEqual([]);
  expect(result.steps.map(step => [step.track, step.ekfWeight])).toEqual([
    ['grader_annotation', 0], ['unverified_hypothesis', 0], ['unverified_hypothesis', 0], ['execution', 0],
  ]);
});

it('keeps a blank exam item at zero weight despite a transcribed stroke', () => {
  const result = assessPaperProcess({
    ...page([rawStep]),
    items: [{ index: 1, number: '1', result: 'blank', bbox: [20, 30, 110, 70] }],
  });
  expect(result.competence_evidence).toEqual([]);
  expect(result.steps).toMatchObject([{ text: 'x > 0', ekfWeight: 0 }]);
});

it('offers two dismissible readings only when they flip the conclusion and algebra cannot resolve it', () => {
  const input = page([
    { ...ambiguous, changesConclusion: false }, { ...ambiguous, downstreamResolves: true },
    { ...ambiguous, trace: 'altered' }, ambiguous, ambiguous, ambiguous,
  ]);
  const id = `${sha256}.1.3`;
  const result = assessPaperProcess(input, { choices: { [id]: 'insufficient-evidence' } });
  expect(result.clarification).toMatchObject([
    { id, state: 'insufficient-evidence', alternatives: ['0', '6'] },
    { id: `${sha256}.1.4`, state: 'optional' },
  ]);
  expect(result.competence_evidence).toEqual([]);
});

it('counts confirmed slips across distinct runs and releases three repeated checks only within 48 hours', () => {
  const all = assessPaperProcess(page([
    { ...rawStep, execution_slip_type: 'missed_negation' }, { ...rawStep, execution_slip_type: 'copied_symbol' },
    { ...rawStep, execution_slip_type: 'scratch_mismatch' }, { ...rawStep, execution_slip_type: 'carryover' },
    { ...rawStep, ink: 'red', execution_slip_type: 'carryover' },
  ]));
  const runs = [{ id: 'first', pages: [all, all] }, { id: 'second', pages: [all] }];
  const examAt = Date.UTC(2026, 11, 10);
  const inside = executionFingerprint(runs, { examAt, now: examAt - 48 * 3600_000 });
  expect(inside.counts.map(group => group.papers)).toEqual([2, 2, 2, 2]);
  expect(inside.preExamChecks.map(group => group.type)).toEqual(['missed_negation', 'copied_symbol', 'scratch_mismatch']);
  expect(executionFingerprint(runs, { examAt, now: examAt - 49 * 3600_000 }).preExamChecks).toEqual([]);
});
