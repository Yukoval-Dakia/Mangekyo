import { parseAsset, publicQuestionBlocks } from '@mangekyo/module-content/views/asset-contract';
import { optionalRecord, tryOr } from './validation.ts';

const SPOILER_KEYS = new Set([
  'expected', 'gradingkey', 'rubric', 'solution', 'solutions', 'assessmentcontract', 'masterfirst30s', 'answer', 'answers',
  'referenceanswer', 'explanation', 'hints', 'hint', 'hintladder', 'workedexample', 'verification', 'tolerance', 'criteria',
  'keypoints', 'correct', 'iscorrect', 'canonicalanswer', 'modelanswer', 'gradingnotes',
  'answerkey', 'correctanswer', 'correctsolution', 'equivalentanswers',
]);
const SPOILER_BLOCK_IDS = new Set([
  'answer', 'answers', 'solution', 'solutions', 'hints', 'hint', 'rubric', 'explanation', 'grading', 'workedexample',
]);
const normalized = (key: string) => key.toLowerCase().replace(/[_-]/g, '');
export const isSpoilerBlockId = (id: unknown) => typeof id === 'string' && SPOILER_BLOCK_IDS.has(normalized(id));
const visible = (value: unknown) => !isSpoilerBlockId(optionalRecord(value)?.id);

export function stripSpoilerFields<T>(value: T): T {
  if (Array.isArray(value)) return value.filter(visible).map(stripSpoilerFields) as T;
  if (!value || typeof value !== 'object') return value;
  if (!visible(value)) return {} as T;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => !SPOILER_KEYS.has(normalized(key)) && visible(child))
      .map(([key, child]) => [key, stripSpoilerFields(child)]),
  ) as T;
}

export function publicBusQuestionBlocks(value: unknown) {
  const asset = tryOr(() => parseAsset(value));
  if (asset?.kind !== 'question') return [];
  return publicQuestionBlocks({ ...asset, blocks: asset.blocks.filter(visible) });
}
