import type { FactRef } from '@mangekyo/kernel';
import type { StrokeHotspot } from './anchored-pdf-strokes.ts';
import { executionSlipTypes, neutralPaperChoices, paperStepId,
  type ExecutionSlipType, type PaperChoice, type PaperProcessPage, type PaperProcessStep } from './paper-process.ts';
import { compact } from './parse.ts';

export type ControlledPaperCompetence = {
  readonly itemId: string; readonly question: number; readonly eventRef: string;
  readonly submission: Pick<FactRef, 'id' | 'rev'>; readonly methodVersion: 'cognition@6.1';
};
export type PaperProcessSignal = 'hesitation_hotspot' | 'erase_rework';
const auditPatches = {
  domain: '在变形前写出变量取值范围', missing_step: '把这两行之间的关键等式写出来',
  theorem: '在使用处写出定理名和条件', anchor: '把采分等式单独写一行',
} as const;
const signalHints: Record<PaperProcessSignal, string> = {
  hesitation_hotspot: '书写过程在局部有较长停顿，复盘时可留意卡顿处的思路衔接',
  erase_rework: '书写过程在局部有反复擦改，复盘时可对照草稿检查该步推导',
};
export const executionChecks = {
  missed_negation: '圈出题干里的否定词', copied_symbol: '誊写后回对原式符号',
  scratch_mismatch: '誊写前对齐草稿行号', carryover: '发现前步笔误后回查后续各行',
} satisfies Record<ExecutionSlipType, string>;
const classifyPaperStep = (s: PaperProcessStep) => s.ink === 'red' ? 'grader_annotation'
  : s.ink !== 'student' || s.trace !== 'clear' || !s.text ? 'unverified_hypothesis'
  : s.execution_slip_type ? 'execution' : 'student_work';
const hotspotSignals = (hs?: readonly StrokeHotspot[]): readonly PaperProcessSignal[] => !hs?.length ? [] : [
  ...(hs.some(h => h.kind === 'pause' && h.durationMs > 2500) ? ['hesitation_hotspot' as const] : []),
  ...(hs.filter(h => h.kind === 'erase').reduce((s, h) => s + h.count, 0) >= 2
    || hs.some(h => h.kind === 'erase' && h.durationMs >= 1000) ? ['erase_rework' as const] : []),
];
export function assessPaperProcess(
  page: PaperProcessPage,
  options: { readonly choices?: Readonly<Record<string, PaperChoice>>; readonly strokeHotspots?: readonly StrokeHotspot[] } = {},
) {
  const clarification = neutralPaperChoices(page).map(c => ({ ...c, state: options.choices?.[c.id] ?? 'optional' as const }));
  const readings = new Map(clarification.flatMap(c => c.state === 'first' || c.state === 'second'
    ? [[c.id, c.alternatives[c.state === 'first' ? 0 : 1]] as const] : []));
  const grader_audit = page.questions.flatMap(q => q.audits.flatMap(entry => {
    const step = q.steps[entry.step];
    return step && step.ink === 'student' && step.trace === 'clear' && step.text
      ? [{ ...entry, index: q.index, evidenceCropRef: step.evidenceCropRef, patch: auditPatches[entry.kind] }] : [];
  }));
  const steps = page.questions.flatMap(q => q.steps.map((step, index) => {
    const id = paperStepId(page, q.index, index);
    const reading = readings.get(id);
    const track = classifyPaperStep(step), keep = track === 'student_work' || track === 'execution';
    return compact({
      id, question: q.index, text: reading ?? step.text,
      evidenceCropRef: step.evidenceCropRef, track: reading ? 'student_work' as const : track, ekfWeight: 0 as const,
      conceptual_cause: keep ? step.conceptual_cause : undefined, execution_slip_type: keep ? step.execution_slip_type : undefined,
    });
  }));
  const redCorrectionAlignment = page.questions.flatMap(q => q.steps.flatMap((step, index) =>
    step.redCorrectionAlignment && step.ink === 'student' && step.trace === 'clear' && step.text
      ? [{ stepId: paperStepId(page, q.index, index), ...step.redCorrectionAlignment }] : []));
  const strokeHotspots = options.strokeHotspots?.length ? options.strokeHotspots : undefined;
  const processSignals = hotspotSignals(strokeHotspots);
  return compact({
    independence: 'unknown' as const, competence_evidence: [] as readonly ControlledPaperCompetence[],
    grader_audit, steps, clarification, redCorrectionAlignment: redCorrectionAlignment.length ? redCorrectionAlignment : undefined,
    strokeHotspots, processSignals: processSignals.length ? processSignals : undefined,
  });
}
export type PaperProcessAssessment = ReturnType<typeof assessPaperProcess>;
type FingerprintRun = {
  readonly id: string; readonly pages: readonly PaperProcessAssessment[]; readonly strokeHotspots?: readonly StrokeHotspot[];
};
export function executionFingerprint(runs: readonly FingerprintRun[], clock?: { readonly now: number; readonly examAt: number }) {
  const slips = new Map<ExecutionSlipType, Set<string>>(), sigs = new Map<PaperProcessSignal, Set<string>>();
  const add = <K>(m: Map<K, Set<string>>, k: K, id: string) => m.set(k, (m.get(k) ?? new Set<string>()).add(id));
  for (const run of runs) {
    for (const sig of hotspotSignals(run.strokeHotspots)) add(sigs, sig, run.id);
    for (const page of run.pages) {
      for (const sig of page.processSignals ?? hotspotSignals(page.strokeHotspots)) add(sigs, sig, run.id);
      for (const s of page.steps) if (s.execution_slip_type && s.track === 'execution') add(slips, s.execution_slip_type, run.id);
    }
  }
  const counts = executionSlipTypes
    .flatMap(t => (slips.get(t)?.size ? [{ type: t, papers: slips.get(t)!.size, check: executionChecks[t] }] : []))
    .sort((a, b) => b.papers - a.papers);
  const processSignals = (['hesitation_hotspot', 'erase_rework'] as const)
    .flatMap(s => (sigs.get(s)?.size ? [{ signal: s, papers: sigs.get(s)!.size, hint: signalHints[s] }] : []));
  const preExam = clock && clock.examAt >= clock.now && clock.examAt - clock.now <= 48 * 3600_000;
  return compact({ counts, preExamChecks: preExam ? counts.filter(c => c.papers >= 2).slice(0, 3) : [],
    processSignals: processSignals.length ? processSignals : undefined });
}
export function wisePaperFeedback(assessment: PaperProcessAssessment): string | undefined {
  const slip = assessment.steps.find(step => step.execution_slip_type)?.execution_slip_type, audit = assessment.grader_audit[0];
  const base = slip ? `这一步的笔迹能定位到一次执行偏差。下次可以试试：${executionChecks[slip]}。`
    : audit ? `这一步可以让阅卷更容易定位采分点。${audit.patch}。`
    : assessment.steps.some(step => step.track === 'unverified_hypothesis')
      ? '这一处笔迹暂时读不准，可以先留着，之后再用清楚的作答核对。' : undefined;
  const signals = assessment.processSignals ?? hotspotSignals(assessment.strokeHotspots);
  const note = signals.length === 2 ? '书写过程在局部有较长停顿和反复擦改，复盘时可优先回看这些热区的思路衔接。'
    : signals[0] ? `${signalHints[signals[0]]}。` : undefined;
  return base && note ? `${base}${note}` : base ?? note;
}
