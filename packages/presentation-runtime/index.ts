import { artifactLimits, artifactSchema } from '@mangekyo/contracts/presentation';

export { isRecord } from '@mangekyo/contracts/presentation';
export type * from '@mangekyo/contracts/presentation';

export const presentationCatalog = {
  version: 1,
  schema: artifactSchema,
  limits: artifactLimits,
  hostInteraction:
    'Optional interaction v1 refers to immutable host logic by id and revision. Each input declares allowed state values. Each operation enables a range, action or compare node when its host input equals the declared value. Range, drawing hotspot and its labeled native button share the same permission. Every compare node must declare lockPrediction=true and be gated by a multi-state host input so verifiedCurve unlocks only after prediction. Missing or mismatched state disables guarded operations. Ship only phase-approved content.',
  composition:
    'Sections preserve reading order. Every section, node, drawing object and option has a unique stable ID within the revision. New definitions use a new revision.',
  bindings:
    'range.initial is an index. Range values strictly increase. source binds by range node ID. Sample arrays match its length. compare binds learnerCurve and verifiedCurve to the same range with at least one diverging sample. stepTarget advances one sample. listen.lanes names distinct equal-length beats selections; bpm denotes quarter notes, two cells per beat. To draw progressively, call mount_artifact once per stroke. Reuse view.drawingId, revision, title and canvas size within the turn. Each such view contains just one scene with one visible line. Describe this stroke in scene.description.',
  equivalents:
    'stepControl.target names a stepTarget drawing object. Its native button and the figure operate the same range and report the same object ID. A figure supplies its own equivalent when none is placed explicitly.',
  actions:
    'Edits are local. An action node emits only its inputs (range, selection or note IDs) and their edits. Trace keeps the most recent 128 settled edits in this revision; omitted counts all earlier edits across inputs. Release or blur settles a slider gesture. The host decides whether it can accept the request.',
  assets:
    'assetId names a host-resolved raster image or audio blob. Wire definitions cannot supply URLs or markup. A shadow node is a text-anchored read-aloud sentence: label is the sentence and optional lang is its BCP-47 language; it never carries assetId or audio bytes.',
} as const;

export * from './validator.ts';
export * from './normalize.ts';
export * from './reactive.ts';
export * from './streaming.ts';
export * from './interleave.ts';
export * from './inline-citations.ts';
export * from './micro-canvas-kit.ts';
export * from './math-expr.ts';
export * from './page-doc-state.ts';
export * from './plot-helpers.ts';
