export { MKX_MAX_BYTES, parseMkx, splitMkxSegments } from './parser.ts';
export type { MkxAttribute, MkxDocument, MkxElement, MkxExpression, MkxNode, MkxOptions, MkxSegment } from './parser.ts';
export { sanitizeStreamingSvgPath } from './svg-path.ts';
export * from './validator.ts';
export * from './inline.ts';
export { dollarMathPattern, mapDollarMath } from './dollar-math.ts';
export {
  MKX_MAX_BLOCKS, limitCompanionDiagrams, MKX_SYM, MKX_SYM_VALUE, mkxSummary, stripMkxToFallback, stripPendingSymTail,
} from './fallback.ts';
export { SIM_CHANNEL, simBindings, simPatch, type SimState } from './sim.ts';
export { SIM_SHELL } from './sim-shell.ts';
export { forbiddenMkxAssessmentText, validateMkxAssessmentBindings, type MkxSlot } from './assessment.ts';

/** Only the public capture contract crosses SSE. Grading criteria stay on the server. */
export type InteractionPrompt = {
  visualMode?: 'simple';
  checkId: string;
  promptMkx: string;
  fallback: string;
  slots: readonly import('./assessment.ts').MkxSlot[];
  skippable: boolean;
};
