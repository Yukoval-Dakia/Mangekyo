import {
  executionSlipTypes, neutralPaperChoices, paperStepId, type ExecutionSlipType, type PaperChoice, type PaperProcessPage, type PaperProcessStep,
} from '@mangekyo/module-capture/facts/intake-document';
import type { FactRef } from '@mangekyo/kernel';

export type ControlledPaperCompetence = {
  readonly itemId: string;
  readonly question: number;
  readonly eventRef: string;
  readonly submission: Pick<FactRef, 'id' | 'rev'>;
  readonly methodVersion: 'cognition@6.1';
};

const auditPatches = {
  domain: '在变形前写出变量取值范围',
  missing_step: '把这两行之间的关键等式写出来',
  theorem: '在使用处写出定理名和条件',
  anchor: '把采分等式单独写一行',
} as const;

export const executionChecks = {
  missed_negation: '圈出题干里的否定词',
  copied_symbol: '誊写后回对原式符号',
  scratch_mismatch: '誊写前对齐草稿行号',
  carryover: '发现前步笔误后回查后续各行',
} satisfies Record<ExecutionSlipType, string>;

export function classifyPaperStep(step: PaperProcessStep) {
  if (step.ink === 'red') return 'grader_annotation';
  if (step.ink !== 'student' || step.trace !== 'clear' || !step.text) return 'unverified_hypothesis';
  if (step.execution_slip_type) return 'execution';
  return 'student_work';
}

export function assessPaperProcess(page: PaperProcessPage, options: {
  readonly choices?: Readonly<Record<string, PaperChoice>>;
} = {}) {
  const grader_audit = page.questions.flatMap(question => question.audits.flatMap(entry => {
    const step = question.steps[entry.step];
    if (!step || step.ink !== 'student' || step.trace !== 'clear' || !step.text) return [];
    return [{ ...entry, index: question.index, evidenceCropRef: step.evidenceCropRef, patch: auditPatches[entry.kind] }];
  }));
  const steps = page.questions.flatMap(question => question.steps.map((step, index) => {
    const id = paperStepId(page, question.index, index);
    const track = classifyPaperStep(step);
    const { text, evidenceCropRef, conceptual_cause, execution_slip_type } = step;
    return { id, question: question.index, text, evidenceCropRef, track, ekfWeight: 0 as const,
      ...(track === 'student_work' || track === 'execution' ? {
        ...(conceptual_cause ? { conceptual_cause } : {}),
        ...(execution_slip_type ? { execution_slip_type } : {}),
      } : {}),
    };
  }));
  const clarification = neutralPaperChoices(page).map(choice => ({ ...choice, state: options.choices?.[choice.id] ?? 'optional' as const }));
  const competence_evidence: readonly ControlledPaperCompetence[] = [];
  return { independence: 'unknown' as const, competence_evidence, grader_audit, steps, clarification };
}

export type PaperProcessAssessment = ReturnType<typeof assessPaperProcess>;

export function executionFingerprint(runs: readonly {
  readonly id: string; readonly pages: readonly PaperProcessAssessment[];
}[], clock?: { readonly now: number; readonly examAt: number }) {
  const classified = new Map<ExecutionSlipType, Set<string>>();
  for (const run of runs) for (const page of run.pages) for (const step of page.steps) {
    const slip = step.execution_slip_type;
    if (!slip || step.track !== 'execution') continue;
    const papers = classified.get(slip) ?? new Set<string>();
    papers.add(run.id);
    classified.set(slip, papers);
  }
  const counts = executionSlipTypes.flatMap(type => {
    const papers = classified.get(type)?.size ?? 0;
    return papers ? [{ type, papers, check: executionChecks[type] }] : [];
  }).sort((a, b) => b.papers - a.papers);
  const beforeExam = clock && clock.examAt >= clock.now && clock.examAt - clock.now <= 48 * 60 * 60 * 1000;
  return { counts, preExamChecks: beforeExam ? counts.filter(count => count.papers >= 2).slice(0, 3) : [] };
}

export function wisePaperFeedback(assessment: PaperProcessAssessment): string | undefined {
  const slip = assessment.steps.find(step => step.execution_slip_type)?.execution_slip_type;
  if (slip) return `这一步的笔迹能定位到一次执行偏差。下次可以试试：${executionChecks[slip]}。`;
  const audit = assessment.grader_audit[0];
  if (audit) return `这一步可以让阅卷更容易定位采分点。${audit.patch}。`;
  if (assessment.steps.some(step => step.track === 'unverified_hypothesis'))
    return '这一处笔迹暂时读不准，可以先留着，之后再用清楚的作答核对。';
  return undefined;
}
