export * from './artifact-assessment.ts';
export { registerBlindDropRoutes } from '../knowledge/blind-drop-route.ts';
export * from './calc-artifacts.ts';
export * from './capture-papers.ts';
export * from './classroom.ts';
export * from './default-workbook-assessment.ts';
export * from './exam-pacing.ts';
export * from './formal-assessment.ts';
export * from './graph-quick-paper.ts';
export * from './library.ts';
export * from './memorize.ts';
export * from './practice.ts';
export * from './presentation-store.ts';
export * from './routes.ts';
export * from './sealed-practice.ts';
export * from './takeaway.ts';
export * from './workbook-appeal.ts';
export * from './workbook-assessment.ts';
export * from './workbook-backtrace.ts';
export * from './workbook-context.ts';
export * from './workbook-diagnosis.ts';
export * from './workbook-display-access.ts';
export * from './workbook-pre-submit.ts';
export * from './workbook.ts';

/** Ensures Tier 3 classroom-workbook services (workbook assessment & diagnosis) are bound. */
export function registerClassroomWorkbookServices(): void {}
