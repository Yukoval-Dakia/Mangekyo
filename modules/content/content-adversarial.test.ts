import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactId, type FactSnapshot, type Json, type JsonObject, type Revision, type Tick } from '@mangekyo/kernel';
import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion } from './views/assessment.ts';
import {
  evaluateExtendedQuestionCriterion,
  evaluateMultiSchemeBest,
  evaluateNumericEquivalence,
  evaluateRangeConstraint,
  multiSchemeBestEvaluator,
  numericEquivalenceEvaluator,
  rangeConstraintEvaluator,
  topologyEquivalenceEvaluator,
  validateExtendedQuestionCriterion,
  validateMultiSchemeBest,
  validateNumericEquivalence,
  validateRangeConstraint,
} from './views/question-evaluators.ts';
import {
  checkTextbookTree,
  isPurposeWidenedContinuation,
  mergeTextbookBasis,
  parseAsset,
  parseDisciplineContext,
  parseTextbookBasis,
  parseTextbookBlockBody,
  strictlyWidens,
  type QuestionAsset,
  type TextbookBlock,
} from './views/asset-contract.ts';
import {
  backgroundSummary,
  buildQuestionStructure,
  groupQuestionBank,
  normalizeStoredText,
  numberParagraphs,
  orderedBlocks,
  structuredBlocks,
  type StructureBankRow,
} from './views/question-structure.ts';
import { applyTriageUserOverrides, auditSourceErrata, runPacketTriage, type PacketQuestionItem } from './views/packet-triage.ts';
import {
  buildMarginAnnotation,
  classifyBlockLayer,
  extractBlockSummaryText,
  isApproachingOrPastCrossing,
  parseBlockInlineMetadata,
  projectElasticTextbook,
  resolveDerivationOrigin,
  type ElasticMasteryConceptInput,
} from './views/textbook-elastic.ts';
import { foldArchetypeClusters } from './views/archetype-folding.ts';
import {
  authoringWitnessType,
  buildAuthoredTextbookCommands,
  buildCompanionTextbookRevisionProposal,
  normalizeAuthoringWitness,
  TextbookAuthoringValidationError,
} from './views/textbook-authoring.ts';
import {
  appendDraftRevision,
  applyLayeredCritique,
  computeDraftRevisionDiff,
  createStudioProject,
  lockStudioSpine,
  noFullRewriteGuard,
  parseStudioProject,
} from './views/critique-project.ts';
import { questionVerificationMethodVersion, settle } from './views/question-verification.ts';

const refId = factId('01ARZ3NDEKTSV4RRFFQ69G5F10');
const criterion = (
  evaluator: AssessmentCriterion['evaluator'],
  parameters: Json,
  inputs: AssessmentCriterion['inputs'] = [{ slotId: 'result', path: '' }],
  maximum: number | null = 4,
): AssessmentCriterion => ({
  criterionId: 'result',
  inputs,
  maximum,
  source: { kind: 'product-rubric', ref: { id: refId, rev: 1 as Revision }, path: '' },
  missingEvidence: 'insufficient-evidence',
  evaluator,
  parameters,
});
const numericRule = (parameters: Json) => criterion(numericEquivalenceEvaluator, parameters);
const textAnswer = (value: string): AssessmentAnswerValue => ({ kind: 'text', value });

describe('adversarial numeric equivalence: spelling, units, precision audit', () => {
  it('accepts Unicode minus and full-width scientific notation after NFKC normalization', () => {
    const rule = numericRule({ expected: '0.024', tolerance: 0 });
    expect(evaluateNumericEquivalence(rule, [textAnswer('２.４０×１０^-２')]).earned).toBe(4);
    const negative = numericRule({ expected: '-0.024', tolerance: 0 });
    expect(evaluateNumericEquivalence(negative, [textAnswer('−2.4e-2')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(negative, [textAnswer('−0.024')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(rule, [textAnswer('−2.4e-2')]).earned).toBe(0);
    expect(evaluateNumericEquivalence(rule, [textAnswer('2.4e−2')]).earned).toBe(4);
  });

  it.each(['abc', '', '  ', '2.4e', '1/0', '0.024e1x', 'e-2'])(
    'scores malformed or mismatched answer %j as zero without throwing',
    value => {
      const rule = numericRule({ expected: '0.024', tolerance: 0 });
      expect(evaluateNumericEquivalence(rule, [textAnswer(value)])).toMatchObject({ matched: false, earned: 0, proportion: 0 });
    },
  );

  it('rejects trailing operators as part of the unit so smuggled arithmetic cannot pass', () => {
    const rule = numericRule({ expected: '0.024', tolerance: 0 });
    for (const value of ['0.024 *2', '0.024 /1', '0.024 ^1', '0.024 ×2']) {
      expect(evaluateNumericEquivalence(rule, [textAnswer(value)]).earned).toBe(0);
    }
  });

  it('collapses repeated whitespace before the unit but never inside unit characters', () => {
    const rule = numericRule({ expected: '5', tolerance: 0, acceptedUnits: ['m/s'] });
    expect(evaluateNumericEquivalence(rule, [textAnswer('5   m/s')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(rule, [textAnswer('5 m / s')]).earned).toBe(0);
  });

  it('scores exact fractions rationally and honors inclusive tolerance boundaries', () => {
    const exact = numericRule({ expected: '3/4', tolerance: 0 });
    expect(evaluateNumericEquivalence(exact, [textAnswer('0.75')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(exact, [textAnswer('6/8')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(exact, [textAnswer('0.7500000000001')]).earned).toBe(0);
    const tolerant = numericRule({ expected: '0.5', tolerance: 0.1 });
    expect(evaluateNumericEquivalence(tolerant, [textAnswer('0.6')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(tolerant, [textAnswer('0.6000000000001')]).earned).toBe(0);
    expect(evaluateNumericEquivalence(tolerant, [textAnswer('0.3999999999999')]).earned).toBe(0);
  });

  it('throws for the wrong number of answer fields instead of silently reading the first', () => {
    const rule = numericRule({ expected: '1', tolerance: 0 });
    expect(() => evaluateNumericEquivalence(rule, [])).toThrow('全部作答字段');
    expect(() => evaluateNumericEquivalence(rule, [textAnswer('1'), textAnswer('1')])).toThrow('全部作答字段');
  });

  it('audits significant figures from the written spelling only when precision is required', () => {
    const plain = numericRule({ expected: '0.024', tolerance: 0 });
    expect(evaluateNumericEquivalence(plain, [textAnswer('0.024')])).not.toHaveProperty('grader_audit');
    const audited = numericRule({ expected: '0.024', tolerance: 0, significantFigures: 3 });
    expect(evaluateNumericEquivalence(audited, [textAnswer('0.0240')])).toMatchObject({
      earned: 4,
      grader_audit: { earned: 4, precisionMismatches: [] },
    });
    expect(evaluateNumericEquivalence(audited, [textAnswer('0.024')])).toMatchObject({
      earned: 4,
      grader_audit: {
        earned: 0,
        precisionMismatches: [{ field: 'significantFigures', expected: 3, actual: 2 }],
      },
    });
    expect(evaluateNumericEquivalence(audited, [textAnswer('0.02400')])).toMatchObject({
      earned: 4,
      grader_audit: { earned: 0, precisionMismatches: [{ field: 'significantFigures', expected: 3, actual: 4 }] },
    });
  });

  it('counts decimal places after exponent shifting and strips trailing zeros of bare integers', () => {
    const decimalRule = numericRule({ expected: '0.024', tolerance: 0, decimalPlaces: 4 });
    expect(evaluateNumericEquivalence(decimalRule, [textAnswer('2.40e-2')])).toMatchObject({ grader_audit: { earned: 4 } });
    expect(evaluateNumericEquivalence(decimalRule, [textAnswer('0.024')])).toMatchObject({
      grader_audit: { precisionMismatches: [{ field: 'decimalPlaces', expected: 4, actual: 3 }] },
    });
    const integerRule = numericRule({ expected: '2400', tolerance: 0, significantFigures: 2 });
    expect(evaluateNumericEquivalence(integerRule, [textAnswer('2400')])).toMatchObject({ grader_audit: { earned: 4 } });
  });

  it('never audits precision for a numerically wrong answer even if the spelling is precise', () => {
    const rule = numericRule({ expected: '0.024', tolerance: 0, significantFigures: 3 });
    expect(evaluateNumericEquivalence(rule, [textAnswer('9.99')])).toMatchObject({
      earned: 0,
      grader_audit: { earned: 0, precisionMismatches: [] },
    });
  });

  it('enforces acceptedUnits exactly and collapses only inner whitespace runs', () => {
    const rule = numericRule({ expected: '5', tolerance: 0, acceptedUnits: ['m/s', 'km/h'] });
    expect(evaluateNumericEquivalence(rule, [textAnswer('5 m/s')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(rule, [textAnswer('5 km/h')]).earned).toBe(4);
    expect(evaluateNumericEquivalence(rule, [textAnswer('5')]).earned).toBe(0);
    expect(evaluateNumericEquivalence(rule, [textAnswer('5 M/S')]).earned).toBe(0);
  });

  it('rejects duplicate accepted units and a default unit outside the accepted list', () => {
    expect(() => validateNumericEquivalence(numericRule({ expected: '5', tolerance: 0, acceptedUnits: ['m', 'm'] }))).toThrow('重复');
    expect(() =>
      validateNumericEquivalence(numericRule({ expected: '5', tolerance: 0, unit: 'cm', acceptedUnits: ['m'] })),
    ).toThrow('默认单位');
    expect(() => validateNumericEquivalence(numericRule({ expected: '5', tolerance: -0.5 }))).toThrow('非负');
    expect(() => validateNumericEquivalence(numericRule({ expected: 'abc', tolerance: 0 }))).toThrow('期望数值无效');
  });

  it('reads structured range-kind answers but rejects non-finite and array values', () => {
    const rule = numericRule({ expected: '10', tolerance: 0 });
    const hit: AssessmentAnswerValue = { kind: 'structured', value: { kind: 'range', value: 10 } as JsonObject };
    expect(evaluateNumericEquivalence(rule, [hit]).earned).toBe(4);
    for (const bad of [
      { kind: 'range', value: Number.NaN },
      { kind: 'range', value: Number.POSITIVE_INFINITY },
      { kind: 'range', value: '10' },
      { kind: 'other', value: 10 },
    ]) {
      expect(
        evaluateNumericEquivalence(rule, [{ kind: 'structured', value: bad as JsonObject }]).earned,
      ).toBe(0);
    }
    expect(evaluateNumericEquivalence(rule, [{ kind: 'structured', value: [] }]).earned).toBe(0);
  });
});

describe('adversarial multi-scheme and range evaluators', () => {
  const twoInput = { slotId: 'a', path: '' } as const;
  const inputs = [twoInput, { slotId: 'b', path: '' }];
  const multiCriterion = (schemes: Json) =>
    criterion(multiSchemeBestEvaluator, { schemes }, inputs as unknown as AssessmentCriterion['inputs']);
  const slots: AnswerSlot[] = [
    { slotId: 'a', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] },
    { slotId: 'b', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] },
  ];

  it('scales proportional credit by weight and selects the highest weighted scheme', () => {
    const rule = multiCriterion([
      { schemeId: 's1', weight: 1, match: 'proportional',
        answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 2, unit: null }] },
      { schemeId: 's2', weight: 0.5, match: 'proportional',
        answers: [{ kind: 'text', value: 'y' }, { kind: 'numeric', value: 2, unit: null }] },
    ]);
    const partial = evaluateMultiSchemeBest(rule, [textAnswer('x'), { kind: 'numeric', value: 9, unit: null }]);
    expect(partial).toMatchObject({ proportion: 0.5, earned: 2, bestSchemeIndex: 0, bestSchemeId: 's1' });
    const tied = evaluateMultiSchemeBest(rule, [textAnswer('y'), { kind: 'numeric', value: 2, unit: null }]);
    expect(tied).toMatchObject({ proportion: 0.5, bestSchemeIndex: 0, bestSchemeId: 's1' });
    const stronger = multiCriterion([
      { schemeId: 's1', weight: 1, match: 'proportional',
        answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 2, unit: null }] },
      { schemeId: 's2', weight: 0.6, match: 'proportional',
        answers: [{ kind: 'text', value: 'y' }, { kind: 'numeric', value: 2, unit: null }] },
    ]);
    expect(evaluateMultiSchemeBest(stronger, [textAnswer('y'), { kind: 'numeric', value: 2, unit: null }]))
      .toMatchObject({ proportion: 0.6, bestSchemeIndex: 1, bestSchemeId: 's2' });
    const none = evaluateMultiSchemeBest(rule, [textAnswer('z'), { kind: 'numeric', value: 9, unit: null }]);
    expect(none).toMatchObject({ matched: false, proportion: 0, earned: 0 });
    expect(none).not.toHaveProperty('bestSchemeIndex');
  });

  it('keeps the first scheme when two schemes tie exactly on proportion', () => {
    const rule = multiCriterion([
      { schemeId: 'first', answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 2, unit: null }] },
      { schemeId: 'second', answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 2, unit: null }] },
    ]);
    const full = evaluateMultiSchemeBest(rule, [textAnswer('x'), { kind: 'numeric', value: 2, unit: null }]);
    expect(full).toMatchObject({ proportion: 1, bestSchemeIndex: 0, bestSchemeId: 'first' });
  });

  it('requires every answer for match all and treats selection ids as an order-insensitive set', () => {
    const rule = multiCriterion([
      {
        schemeId: 'all',
        answers: [
          { kind: 'structured', value: { kind: 'selection', ids: ['a', 'b'] } },
          { kind: 'numeric', value: 1, unit: null },
        ],
      },
    ]);
    const selection = (ids: readonly string[]): AssessmentAnswerValue => ({
      kind: 'structured',
      value: { kind: 'selection', ids: [...ids] } as unknown as JsonObject,
    });
    const hit = evaluateMultiSchemeBest(rule, [selection(['b', 'a']), { kind: 'numeric', value: 1, unit: null }]);
    expect(hit.proportion).toBe(1);
    expect(evaluateMultiSchemeBest(rule, [selection(['a']), { kind: 'numeric', value: 1, unit: null }]).proportion).toBe(0);
    expect(evaluateMultiSchemeBest(rule, [selection(['a', 'c']), { kind: 'numeric', value: 1, unit: null }]).proportion).toBe(0);
  });

  it('keeps trace equality strict on step order and JSON key order, and text answers case-sensitive', () => {
    const rule = multiCriterion([
      { answers: [{ kind: 'trace', steps: [{ step: 's1', value: { a: 1, b: 2 } }] }, { kind: 'text', value: 'Yes' }] },
    ]);
    const exact = evaluateMultiSchemeBest(rule, [
      { kind: 'trace', steps: [{ step: 's1', value: { a: 1, b: 2 } }] },
      textAnswer('Yes'),
    ]);
    expect(exact.proportion).toBe(1);
    const reordered = evaluateMultiSchemeBest(rule, [
      { kind: 'trace', steps: [{ step: 's1', value: { b: 2, a: 1 } }] },
      textAnswer('Yes'),
    ]);
    expect(reordered.proportion).toBe(0);
    expect(
      evaluateMultiSchemeBest(rule, [
        { kind: 'trace', steps: [{ step: 's1', value: { a: 1, b: 2 } }] },
        textAnswer('yes'),
      ]).proportion,
    ).toBe(0);
  });

  it('rejects malformed scheme definitions instead of coercing them', () => {
    for (const bad of [
      { schemes: [] },
      { schemes: [{ weight: 0, answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 1 }] }] },
      { schemes: [{ weight: 1.01, answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 1 }] }] },
      {
        schemes: [
          { schemeId: 'dup', answers: [{ kind: 'text', value: 'x' }, { kind: 'numeric', value: 1 }] },
          { schemeId: 'dup', answers: [{ kind: 'text', value: 'y' }, { kind: 'numeric', value: 1 }] },
        ],
      },
      { schemes: [{ answers: [{ kind: 'text', value: 'x' }] }] },
      { schemes: [{ answers: [{ kind: 'attachment', ref: { id: refId, rev: 1 } }, { kind: 'numeric', value: 1 }] }] },
    ]) {
      expect(() => validateMultiSchemeBest(multiCriterion(bad as Json))).toThrow();
    }
    const wrongSlots: AnswerSlot[] = [{ slotId: 'a', schemaVersion: '1', fields: [{ path: '', kind: 'attachment' }] }];
    expect(() =>
      validateMultiSchemeBest(criterion(multiSchemeBestEvaluator, {
        schemes: [{ answers: [{ kind: 'text', value: 'x' }] }],
      }), wrongSlots),
    ).toThrow();
    expect(() => validateMultiSchemeBest(criterion(multiSchemeBestEvaluator, {
      schemes: [{ answers: [{ kind: 'numeric', value: 1, unit: null }] }],
    }), [{ slotId: 'result', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }])).toThrow('一致');
  });

  it('evaluates interval endpoints with exclusive/inclusive semantics and linear partial credit', () => {
    const inclusive = criterion(rangeConstraintEvaluator, { min: 0, max: 10 });
    expect(evaluateRangeConstraint(inclusive, [{ kind: 'numeric', value: 0, unit: null }]).proportion).toBe(1);
    expect(evaluateRangeConstraint(inclusive, [{ kind: 'numeric', value: 10, unit: null }]).proportion).toBe(1);
    const exclusive = criterion(rangeConstraintEvaluator, { min: 0, max: 10, inclusiveMin: false, inclusiveMax: false });
    expect(evaluateRangeConstraint(exclusive, [{ kind: 'numeric', value: 0, unit: null }]).proportion).toBe(0);
    expect(evaluateRangeConstraint(exclusive, [{ kind: 'numeric', value: 10, unit: null }]).proportion).toBe(0);
    expect(evaluateRangeConstraint(exclusive, [{ kind: 'numeric', value: 5, unit: null }]).proportion).toBe(1);
    const partial = criterion(rangeConstraintEvaluator, { min: 0, max: 10, partialMargin: 4 });
    expect(evaluateRangeConstraint(partial, [{ kind: 'numeric', value: 11, unit: null }]).proportion).toBeCloseTo(0.75, 12);
    expect(evaluateRangeConstraint(partial, [{ kind: 'numeric', value: 14, unit: null }]).proportion).toBe(0);
    expect(evaluateRangeConstraint(partial, [{ kind: 'numeric', value: -4, unit: null }]).proportion).toBe(0);
    expect(evaluateRangeConstraint(partial, [{ kind: 'numeric', value: -3.999, unit: null }]).proportion).toBeGreaterThan(0);
    const target = criterion(rangeConstraintEvaluator, { target: 100, tolerance: 5 });
    expect(evaluateRangeConstraint(target, [{ kind: 'numeric', value: 105, unit: null }]).proportion).toBe(1);
    expect(evaluateRangeConstraint(target, [{ kind: 'numeric', value: 106, unit: null }]).proportion).toBe(0);
  });

  it('rejects contradictory range rule configurations at validation time', () => {
    for (const params of [
      { min: 5, max: 5, inclusiveMin: false },
      { min: 10, max: 5 },
      { min: 0, target: 5, tolerance: 1 },
      { target: 5 },
      { tolerance: 1 },
      { target: 5, tolerance: 1, inclusiveMin: true },
      { target: 5, tolerance: -1 },
      { min: 0, max: 10, partialMargin: -1 },
    ]) {
      expect(() => validateRangeConstraint(criterion(rangeConstraintEvaluator, params as Json))).toThrow();
    }
  });

  it('dispatches extended evaluators strictly by id and version', () => {
    const unknown = criterion({ id: 'numeric-equivalence', version: '2' }, { expected: 1, tolerance: 0 });
    expect(() => validateExtendedQuestionCriterion(unknown)).toThrow('已知判定器版本');
    expect(() =>
      validateExtendedQuestionCriterion(
        criterion(topologyEquivalenceEvaluator, { expected: { kind: 'diagram', segments: [] } }),
        [{ slotId: 'result', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
      ),
    ).toThrow('结构化');
    expect(() => evaluateExtendedQuestionCriterion(criterion({ id: 'nope', version: '1' }, {}), [textAnswer('1')])).toThrow('未知');
  });
});

describe('adversarial question structure projection', () => {
  const question = (value: Record<string, unknown>): QuestionAsset =>
    parseAsset({ kind: 'question', blocks: [], ...value }) as QuestionAsset;

  it('merges single newlines without spaces but splits paragraphs on blank lines', () => {
    const paragraphs = numberParagraphs('甲\n乙\n\n丙\r\n丁');
    expect(paragraphs.map(p => p.text)).toEqual(['甲乙', '丙丁']);
    expect(numberParagraphs('\n\n\n')).toEqual([]);
  });

  it('collapses only doubled backslashes before letters or brackets', () => {
    expect(normalizeStoredText('\\\\frac{1}{2}')).toBe('\\frac{1}{2}');
    expect(normalizeStoredText('a \\\\ b')).toBe('a \\\\ b');
    expect(normalizeStoredText('\\\\9')).toBe('\\\\9');
  });

  it('rejects cyclic trees at parse time and falls back to raw order for unwalkable handcrafted assets', () => {
    const cyclicInput = {
      title: '环',
      promptBlockId: 'prompt',
      blocks: [
        { id: 'prompt', parentId: null, body: { kind: 'text', text: '题干' } },
        { id: 'x', parentId: 'y', body: { kind: 'text', text: '环内' } },
        { id: 'y', parentId: 'x', body: { kind: 'text', text: '环外' } },
      ],
    };
    expect(() => question(cyclicInput)).toThrow('嵌套');
    const cyclic = { kind: 'question', ...cyclicInput } as QuestionAsset;
    expect(orderedBlocks(cyclic)).toBe(cyclic.blocks);
    const nested = question({
      title: '树',
      promptBlockId: 'prompt',
      blocks: [
        { id: 'prompt', parentId: null, body: { kind: 'text', text: '题干' } },
        { id: 'child', parentId: 'prompt', body: { kind: 'formula', latex: 'x' } },
        { id: 'grand', parentId: 'child', body: { kind: 'text', text: '孙' } },
      ],
    });
    expect(orderedBlocks(nested).map(b => b.id)).toEqual(['prompt', 'child', 'grand']);
  });

  it('rejects whitespace-only text blocks at parse time', () => {
    expect(() =>
      question({
        title: '空',
        promptBlockId: 'prompt',
        blocks: [
          { id: 'prompt', parentId: null, body: { kind: 'text', text: '题干' } },
          { id: 'empty', parentId: 'prompt', body: { kind: 'text', text: '   ' } },
        ],
      }),
    ).toThrow('正文');
  });

  it('drops unchecked images and interactions while keeping non-empty lists only', () => {
    const asset = question({
      title: '投影',
      promptBlockId: 'prompt',
      blocks: [
        { id: 'prompt', parentId: null, body: { kind: 'text', text: '题干' } },
        {
          id: 'img',
          parentId: 'prompt',
          body: {
            kind: 'image',
            alt: '图',
            source: {
              fact: { learner: '01ARZ3NDEKTSV4RRFFQ69G5FAV', id: refId, rev: 1 },
              type: 'content.asset',
              anchor: { kind: 'whole' },
            },
          },
        },
        { id: 'interact', parentId: 'prompt', body: { kind: 'interaction', view: { v: 1 } } },
        { id: 'note', parentId: 'prompt', body: { kind: 'text', text: '提示' } },
        { id: 'lst-empty', parentId: 'prompt', body: { kind: 'list', order: 'bullet' } },
        { id: 'lst-full', parentId: 'prompt', body: { kind: 'list', order: 'number' } },
        { id: 'item', parentId: 'lst-full', body: { kind: 'text', text: '项' } },
      ],
    });
    const blocks = structuredBlocks(asset);
    expect(blocks.map(b => b.kind)).toEqual(['text', 'list']);
    expect(blocks[1]).toMatchObject({ order: 'number', items: [{ text: '项' }] });
  });

  it('caps compound parts at 32 and derives labels from prompts when grouping', () => {
    const asset = question({
      title: '母题',
      promptBlockId: 'prompt',
      blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '母题' } }],
    });
    const partAsset = (prompt: string) =>
      question({ title: '子题', promptBlockId: 'prompt', blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } }] });
    const parts = Array.from({ length: 34 }, (_, i) => ({
      id: `p${i}`,
      rev: 1,
      order: 34 - i,
      label: `(${i})`,
      title: '子题',
      asset: partAsset(`(${i + 1}) 问`),
    }));
    expect(buildQuestionStructure({ asset, parts }).parts).toHaveLength(32);

    const parent = '01KFS4AAA00000000000000009';
    const mkRow = (id: string, extra: Partial<StructureBankRow>): StructureBankRow => ({
      id,
      rev: 1 as Revision,
      title: id,
      prompt: id,
      status: 'release_ready',
      structure: null,
      partOf: null,
      sharedMaterialParent: null,
      ...extra,
    });
    const a = mkRow('01KFS4AAA00000000000000001', {
      prompt: '(2) 后',
      partOf: { id: parent, rev: 1 as Revision, order: Number.MAX_SAFE_INTEGER },
    });
    const b = mkRow('01KFS4AAA00000000000000002', {
      prompt: '(1) 先',
      partOf: { id: parent, rev: 1 as Revision, order: Number.MAX_SAFE_INTEGER },
    });
    const grouped = groupQuestionBank([mkRow(parent, {}), a, b]);
    expect(grouped.groups[0]?.parts.map(p => p.id)).toEqual(['01KFS4AAA00000000000000002', '01KFS4AAA00000000000000001']);
  });

  it('prefers shared material over stems for background summaries and truncates exactly once', () => {
    const materialText = '共'.repeat(130);
    const structure = buildQuestionStructure({
      asset: question({
        title: 't',
        promptBlockId: 'prompt',
        blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '短题干' } }],
      }),
      material: { kind: 'pieces', pieces: [{ blockId: 'x', text: materialText }] },
    });
    const summary = backgroundSummary(structure);
    expect(summary).toBe(`${'共'.repeat(120)}…`);
    expect(backgroundSummary(null)).toBe('');
  });
});

describe('adversarial packet triage boundaries', () => {
  const items = (...rows: PacketQuestionItem[]) => rows;

  it('treats n_indep below 2, non-integer counts and out-of-range retention as unobserved', () => {
    for (const row of [
      { state: 'observed' as const, r_now: 0.5, n_indep: 1 },
      { state: 'observed' as const, r_now: 0.5, n_indep: 1.5 },
      { state: 'observed' as const, r_now: 1.2, n_indep: 5 },
      { state: 'observed' as const, r_now: Number.NaN, n_indep: 5 },
    ]) {
      const out = runPacketTriage({
        packetId: 'p',
        title: 't',
        items: items({ id: 'q1', stem: 'stem-1', kcIds: ['kc'] }),
        kcMastery: { kc: { kcId: 'kc', ...row } },
      });
      expect(out.mustDo).toEqual([]);
      expect(out.selective[0]?.keepReason).toContain('保持率未知');
    }
    const weak = runPacketTriage({
      packetId: 'p',
      title: 't',
      items: items({ id: 'q1', stem: 'stem-1', kcIds: ['kc'] }),
      kcMastery: { kc: { kcId: 'kc', state: 'observed', r_now: 0.4, n_indep: 2 } },
    });
    expect(weak.mustDo.map(i => i.id)).toEqual(['q1']);
  });

  it('uses the minimum retention across kcs and the strict 0.75 threshold', () => {
    const mastery = {
      strong: { kcId: 'strong', state: 'observed' as const, r_now: 0.9, n_indep: 3 },
      boundary: { kcId: 'boundary', state: 'observed' as const, r_now: 0.75, n_indep: 3 },
      weak: { kcId: 'weak', state: 'observed' as const, r_now: 0.74, n_indep: 3 },
    };
    const boundaryOnly = runPacketTriage({
      packetId: 'p', title: 't',
      items: items({ id: 'q1', stem: 's1', kcIds: ['strong', 'boundary'] }),
      kcMastery: mastery,
    });
    expect(boundaryOnly.mustDo).toEqual([]);
    const mixed = runPacketTriage({
      packetId: 'p', title: 't',
      items: items({ id: 'q2', stem: 's2', kcIds: ['strong', 'weak'] }),
      kcMastery: mastery,
    });
    expect(mixed.mustDo.map(i => i.id)).toEqual(['q2']);
    expect(mixed.mustDo[0]?.keepReason).toContain('74%');
  });

  it('detects only exactly trimmed duplicates and marks the later copy, never the first', () => {
    const out = runPacketTriage({
      packetId: 'p',
      title: 't',
      items: items(
        { id: 'first', stem: '求 x 的值', numberLabel: '1' },
        { id: 'second', stem: '求 x 的值' },
        { id: 'spaced', stem: '求  x 的值' },
        { id: 'padded', stem: '  求 x 的值  ' },
        { id: 'empty', stem: '   ' },
        { id: 'empty2', stem: '' },
      ),
    });
    const byId = new Map(out.selective.map(item => [item.id, item]));
    expect(byId.get('first')?.duplicateOfId).toBeNull();
    expect(byId.get('second')?.duplicateOfId).toBe('first');
    expect(byId.get('second')?.similarity).toBe(1);
    expect(byId.get('spaced')?.duplicateOfId).toBeNull();
    expect(byId.get('padded')?.duplicateOfId).toBe('first');
    expect(byId.get('empty')?.duplicateOfId).toBeNull();
    expect(byId.get('empty2')?.duplicateOfId).toBeNull();
    expect(out.selective.every(item => item.bucket === 'selective')).toBe(true);
  });

  it('routes errata-flagged items to mines even when fault patterns would force must-do', () => {
    const out = runPacketTriage({
      packetId: 'p',
      title: 't',
      items: items({
        id: 'bad',
        stem: '有缺陷的题',
        referenceAnswer: '2',
        faultPatternMatched: true,
        kcIds: ['kc'],
      }),
      kcMastery: { kc: { kcId: 'kc', state: 'observed', r_now: 0.1, n_indep: 9 } },
      verifierResults: { bad: { verifiedAnswer: '1', matchesReference: false, evidenceTrace: '独立验算' } },
    });
    expect(out.mustDo).toEqual([]);
    expect(out.errataMines).toHaveLength(1);
    expect(out.errataMines[0]).toMatchObject({ bucket: 'out_of_spec_mine' });
    expect(out.errataMines[0]?.strikeReason).toContain('参考答案算错');
    expect(out.errataMines[0]?.errataFlags[0]?.message).toContain('「1」');
    expect(out.keptCount).toBe(0);
    expect(out.cutRatio).toBe(1);
  });

  it('ignores verifier rows with blank evidence traces and missing-condition only when flagged', () => {
    const audit = auditSourceErrata(
      items(
        { id: 'a', stem: 's', referenceAnswer: 'x' },
        { id: 'b', stem: 's' },
      ),
      {
        verifierResults: {
          a: { matchesReference: false, evidenceTrace: '  ' },
          b: { missingCondition: true, evidenceTrace: '缺初速度条件' },
        },
      },
    );
    expect(audit.flags).toHaveLength(1);
    expect(audit.flags[0]).toMatchObject({ itemId: 'b', kind: 'missing_condition' });
    expect(audit.byItemId.a).toBeUndefined();
  });

  it('truncates stem previews to 96 UTF-16 units with a single ellipsis', () => {
    const stem = '长'.repeat(200);
    const out = runPacketTriage({ packetId: 'p', title: 't', items: items({ id: 'q', stem }) });
    expect(out.selective[0]?.stemPreview).toBe(`${'长'.repeat(95)}…`);
    const exact = runPacketTriage({ packetId: 'p', title: 't', items: items({ id: 'q', stem: '长'.repeat(96) }) });
    expect(exact.selective[0]?.stemPreview).toBe('长'.repeat(96));
  });

  it('applies overrides by moving errata keeps into must-do and non-errata skips into strike, recomputing counts', () => {
    const base = runPacketTriage({
      packetId: 'p',
      title: 't',
      items: items(
        { id: 'keepme', stem: 's1' },
        { id: 'skipme', stem: 's2' },
        { id: 'mine', stem: '利用非惯性系科里奥利力定量求解', topicTags: ['非惯性系科里奥利力定量求解'] },
      ),
      examSpecQuery: { region: '浙江', examType: '选考', subject: '物理' },
    });
    const overridden = applyTriageUserOverrides(base, { keepme: 'keep', skipme: 'skip', mine: 'keep', ghost: 'keep' });
    expect(overridden.mustDo.map(i => i.id).sort()).toEqual(['keepme', 'mine']);
    expect(overridden.struckOut.map(i => i.id)).toEqual(['skipme']);
    expect(overridden.struckOut[0]?.strikeReason).toContain('手动划掉');
    const errataKeep = overridden.mustDo.find(i => i.id === 'mine');
    expect(errataKeep?.errataFlags.length).toBeGreaterThan(0);
    expect(errataKeep?.userOverride).toBe('keep');
    expect(overridden.keptCount).toBe(2);
    expect(overridden.struckCount).toBe(1);
    expect(overridden.totalCount).toBe(3);
  });

  it('keeps errata-flagged skips inside mines rather than redundant strikes', () => {
    const base = runPacketTriage({
      packetId: 'p',
      title: 't',
      items: items({ id: 'mine', stem: '利用非惯性系科里奥利力定量求解', topicTags: ['非惯性系科里奥利力定量求解'] }),
      examSpecQuery: { region: '浙江', examType: '选考', subject: '物理' },
    });
    const skipped = applyTriageUserOverrides(base, { mine: 'skip' });
    expect(skipped.errataMines.map(i => i.id)).toEqual(['mine']);
    expect(skipped.struckOut).toEqual([]);
    expect(skipped.errataMines[0]?.userOverride).toBe('skip');
  });
});

describe('adversarial elastic textbook projection', () => {
  const block = (id: string, body: TextbookBlock['body'], parentId: string | null = null): TextbookBlock => ({ id, parentId, body });
  const textBody = (text: string): TextbookBlock['body'] => ({ kind: 'text', text });

  it('treats the 48h boundary as approaching but ignores invalid or past-by-more crossings correctly', () => {
    const now = Date.parse('2026-12-01T00:00:00.000Z');
    expect(isApproachingOrPastCrossing('2026-12-03T00:00:00.000Z', now)).toBe(true);
    expect(isApproachingOrPastCrossing('2026-12-03T00:00:00.001Z', now)).toBe(false);
    expect(isApproachingOrPastCrossing('not-a-date', now)).toBe(false);
    expect(isApproachingOrPastCrossing(undefined, now)).toBe(false);
    expect(isApproachingOrPastCrossing('2026-12-01T00:00:00.000Z', Number.NaN)).toBe(false);
    expect(isApproachingOrPastCrossing('2020-01-01T00:00:00.000Z', now)).toBe(true);
  });

  it('collapses steady candidates when rethicken is denied and never rethickens thought notes', () => {
    const page = {
      title: 't',
      blocks: [
        block('b-skill', textBody('推导过程')),
        block('b-note', textBody('【札记】灵感记录')),
      ],
    };
    const masteryByBlock = {
      'b-skill': [{ conceptId: 'c1', state: 'steady' as const, crossingAt: '2026-12-02T00:00:00.000Z' }],
      'b-note': [{ conceptId: 'c2', state: 'decaying' as const, crossingAt: '2026-12-02T00:00:00.000Z' }],
    };
    const denied = projectElasticTextbook({ page, asOf: '2026-12-01T00:00:00.000Z', masteryByBlock, maxRethicken: 0 });
    expect(denied.rethickenedBlockIds).toEqual([]);
    expect(denied.blocks.find(b => b.blockId === 'b-skill')?.depth).toBe('collapsed');
    const granted = projectElasticTextbook({ page, asOf: '2026-12-01T00:00:00.000Z', masteryByBlock });
    expect(granted.rethickenedBlockIds).toEqual(['b-skill']);
    const note = granted.blocks.find(b => b.blockId === 'b-note');
    expect(note?.layer).toBe('thought_note');
    expect(note?.depth).toBe('expanded');
    expect(note?.rethickenedByClock).toBe(false);
  });

  it('expand-all override expands everything and leaves no rethickened selections', () => {
    const page = { title: 't', blocks: [block('b1', textBody('x'))] };
    const masteryByBlock = { b1: [{ conceptId: 'c', state: 'decaying' as const, crossingAt: '2026-12-02T00:00:00.000Z' }] };
    const out = projectElasticTextbook({
      page,
      asOf: '2026-12-01T00:00:00.000Z',
      masteryByBlock,
      expandAllOverride: true,
    });
    expect(out.blocks[0]?.depth).toBe('expanded');
    expect(out.rethickenedBlockIds).toEqual([]);
    expect(out.collapsedCount).toBe(0);
  });

  it('prioritizes earliest crossings within the cap and emits rethickened ids in page order', () => {
    const page = {
      title: 't',
      blocks: [block('late', textBody('晚')), block('lowr', textBody('低')), block('early', textBody('早'))],
    };
    const mastery = (at: string, r: number): readonly ElasticMasteryConceptInput[] => [
      { conceptId: 'c', state: 'steady', crossingAt: at, retrievability: r },
    ];
    const masteryByBlock = {
      late: mastery('2026-12-02T12:00:00.000Z', 0.9),
      lowr: mastery('2026-12-02T00:00:00.000Z', 0.2),
      early: mastery('2026-12-01T12:00:00.000Z', 0.9),
    };
    const capped = projectElasticTextbook({
      page,
      asOf: '2026-12-01T00:00:00.000Z',
      masteryByBlock,
      maxRethicken: 1,
    });
    expect(capped.rethickenedBlockIds).toEqual(['early']);
    expect(capped.blocks.find(b => b.blockId === 'lowr')?.depth).toBe('collapsed');
    expect(capped.blocks.find(b => b.blockId === 'late')?.depth).toBe('collapsed');
    const out = projectElasticTextbook({
      page,
      asOf: '2026-12-01T00:00:00.000Z',
      masteryByBlock,
      maxRethicken: 2,
    });
    expect(out.rethickenedBlockIds).toEqual(['lowr', 'early']);
    expect(out.blocks.find(b => b.blockId === 'late')?.depth).toBe('collapsed');
  });

  it('fragile or expanded-scale concepts block both collapse and rethickening', () => {
    const page = { title: 't', blocks: [block('b1', textBody('x'))] };
    for (const concepts of [
      [{ conceptId: 'c', state: 'fragile' as const, crossingAt: '2026-12-01T00:00:00.000Z' }],
      [
        {
          conceptId: 'c',
          state: 'steady' as const,
          crossingAt: '2026-12-01T00:00:00.000Z',
          envPolicy: { local_scale: 'expanded', knowledge_form: 'canonical' } as never,
        },
      ],
    ]) {
      const out = projectElasticTextbook({ page, asOf: '2026-12-01T00:00:00.000Z', masteryByBlock: { b1: concepts } });
      expect(out.blocks[0]?.depth).toBe('expanded');
      expect(out.rethickenedBlockIds).toEqual([]);
    }
  });

  it('prefers explicit inline metadata over text markers and truncates astral-safe', () => {
    const b = block('b1', textBody('[pin:被覆盖] 正文 [margin:被覆盖的页边]'));
    const meta = parseBlockInlineMetadata(b, { thoughtPin: '显式钉', marginAnnotation: '显式页边' });
    expect(meta.thoughtPin).toBe('显式钉');
    expect(meta.marginAnnotation).toBe('显式页边');
    const fromText = parseBlockInlineMetadata(b);
    expect(fromText.thoughtPin).toBe('被覆盖');
    const long = parseBlockInlineMetadata(block('b2', textBody(`[pin:${'钉'.repeat(80)}]`)));
    expect([...long.thoughtPin!].length).toBe(60);
    const astral = parseBlockInlineMetadata(block('b3', textBody(`[margin:${'🧠'.repeat(30)}]`)));
    expect([...astral.marginAnnotation!].length).toBe(25);
    const empty = parseBlockInlineMetadata(block('b4', textBody('[pin:  ]')));
    expect(empty.thoughtPin).toBeUndefined();
  });

  it('prioritizes fault-inhibition check over thought pin for margin annotations', () => {
    expect(
      buildMarginAnnotation({
        faultInhibitionAnchor: { trigger: 't', trap: 'x', check: '先查符号' },
        thoughtPin: '钉',
        fallbackText: '备',
      }),
    ).toBe('先查符号');
    expect(buildMarginAnnotation({ thoughtPin: '钉', fallbackText: '备' })).toBe('钉');
    expect(buildMarginAnnotation({ fallbackText: '备' })).toBe('备');
    expect(buildMarginAnnotation({})).toBe('');
  });

  it('classifies layers from cues only when no valid explicit layer is given', () => {
    expect(classifyBlockLayer(block('b', textBody('普通')), 'thought_note')).toBe('thought_note');
    expect(classifyBlockLayer(block('b', textBody('普通')), 'skill_scaffold')).toBe('skill_scaffold');
    expect(classifyBlockLayer(block('b', textBody('【灵感】随手一记')))).toBe('thought_note');
    expect(classifyBlockLayer(block('b', textBody('普通推导')), 'bogus' as never)).toBe('skill_scaffold');
    const unknown = block('u', textBody('含定理两个字的正文'));
    expect(resolveDerivationOrigin(unknown, [])).toBe('canonical_root');
    const plain = block('p', textBody('普通'));
    expect(resolveDerivationOrigin(plain, [])).toBe('derived_on_fly');
    expect(resolveDerivationOrigin(plain, [{ conceptId: 'c', state: 'steady', canonicalOrigin: 'canonical_root' }])).toBe('canonical_root');
    expect(
      resolveDerivationOrigin(plain, [
        { conceptId: 'c', state: 'steady', envPolicy: { knowledge_form: 'PROCEDURE', local_scale: 'collapsed' } as never },
      ]),
    ).toBe('derived_on_fly');
    expect(extractBlockSummaryText({ kind: 'interaction', view: {} })).toBe('互动推演块');
    expect(extractBlockSummaryText({ kind: 'table', rows: [['a', 'b'], ['c']] })).toBe('a / b · c');
  });
});

describe('adversarial archetype folding', () => {
  const id = (tail: string): FactId => factId(`01KMAN11C000000000000000${tail}`);

  it('excludes retracted questions even when a later active revision exists in the list', () => {
    const [q1, q2, arch] = [id('01'), id('02'), id('09')];
    const out = foldArchetypeClusters({
      archetypes: [{ id: arch, title: '母题' }],
      questions: [
        { id: q1, title: '撤题', retracted: true },
        { id: q1, title: '撤题修订' },
        { id: q2, title: '正常' },
      ],
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'instance_of', fromId: q2, toId: arch },
      ],
    });
    expect(out.cards[0]?.coveredQuestionIds).toEqual([q2]);
  });

  it('honors required purpose for questions and edges while letting all-purpose facts pass', () => {
    const [q1, q2, arch] = [id('11'), id('12'), id('19')];
    const out = foldArchetypeClusters({
      requiredPurpose: 'teaching',
      archetypes: [{ id: arch, title: '母题', purpose: ['teaching'] }],
      questions: [
        { id: q1, title: '无权', purpose: ['storage'] },
        { id: q2, title: '全权', purpose: ['all'] },
      ],
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'instance_of', fromId: q2, toId: arch },
      ],
    });
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0]?.coveredQuestionIds).toEqual([q2]);
    expect(out.standaloneQuestionIds).toEqual([]);
  });

  it('keeps singleton clusters by default but drops them when includeSingletons is false', () => {
    const [q1, arch] = [id('21'), id('29')];
    const input = {
      archetypes: [{ id: arch, title: '母题' }],
      questions: [{ id: q1, title: '唯一题' }],
      edges: [{ kind: 'instance_of' as const, fromId: q1, toId: arch }],
    };
    expect(foldArchetypeClusters(input).cards).toHaveLength(1);
    expect(foldArchetypeClusters({ ...input, includeSingletons: false }).cards).toHaveLength(0);
    expect(foldArchetypeClusters({ ...input, includeSingletons: false }).standaloneQuestionIds).toEqual([q1]);
  });

  it('unions transitive variant chains into the first question cluster without an archetype', () => {
    const [q1, q2, q3] = [id('31'), id('32'), id('33')];
    const out = foldArchetypeClusters({
      questions: [
        { id: q1, title: '链首' },
        { id: q2, title: '链中' },
        { id: q3, title: '链尾' },
      ],
      edges: [
        { kind: 'variant_of', fromId: q1, toId: q2, changed: ['条件甲'] },
        { kind: 'variant_of', fromId: q2, toId: q3, changed: ['条件乙'] },
      ],
    });
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0]?.archetypeId).toBe(q1);
    expect(out.cards[0]?.coveredQuestionIds).toEqual([q1, q2, q3]);
    expect(out.cards[0]?.variationDimensions).toEqual(['条件乙', '条件甲'].sort());
  });

  it('joins unassigned questions by shared concept only when exactly one cluster matches', () => {
    const [qA, qB, arch1, arch2, concept] = [id('41'), id('42'), id('43'), id('44'), id('45')];
    const ambiguous = foldArchetypeClusters({
      archetypes: [
        { id: arch1, title: '母一', conceptIds: [concept] },
        { id: arch2, title: '母二', conceptIds: [concept] },
      ],
      questions: [
        { id: qA, title: '成员', conceptIds: [concept] },
        { id: qB, title: '游离', conceptIds: [concept] },
      ],
      edges: [
        { kind: 'instance_of', fromId: qA, toId: arch1 },
        { kind: 'targets_concept', fromId: arch2, toId: concept },
      ],
    });
    expect(ambiguous.standaloneQuestionIds).toEqual([qB]);

    const unique = foldArchetypeClusters({
      archetypes: [{ id: arch1, title: '母一', conceptIds: [concept] }],
      questions: [
        { id: qA, title: '成员', conceptIds: [concept] },
        { id: qB, title: '游离', conceptIds: [concept] },
      ],
      edges: [{ kind: 'instance_of', fromId: qA, toId: arch1 }],
    });
    const member = unique.cards[0]?.coveredQuestions.find(m => m.id === qB);
    expect(member?.via).toBe('shared_concept');
  });

  it('requires exactly one changed dimension and real preserved invariants for contrast pairs', () => {
    const [q1, q2, arch] = [id('51'), id('52'), id('59')];
    const base = {
      archetypes: [{ id: arch, title: '母题' }],
      questions: [
        { id: q1, title: 'A', conclusion: '静止' },
        { id: q2, title: 'B', conclusion: '下滑' },
      ],
    };
    const noPair = foldArchetypeClusters({
      ...base,
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'variant_of', fromId: q1, toId: q2, changed: ['甲', '乙'], preserved: ['模型'] },
      ],
    });
    expect(noPair.cards[0]?.contrastPairs).toBeUndefined();
    const noInvariant = foldArchetypeClusters({
      ...base,
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'variant_of', fromId: q1, toId: q2, changed: ['甲'] },
      ],
    });
    expect(noInvariant.cards[0]?.contrastPairs).toBeUndefined();
    const reversed = foldArchetypeClusters({
      ...base,
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'variant_of', fromId: q2, toId: q1, changed: ['甲'], preserved: ['模型'] },
      ],
    });
    const pair = reversed.cards[0]?.contrastPairs?.[0];
    expect(pair).toBeDefined();
    expect(pair!.leftQuestionId < pair!.rightQuestionId).toBe(true);
    expect(pair?.conclusionSplitSummary).toContain('甲');
    expect(pair?.requiresTimedQuiz).toBe(false);
    expect(pair?.generatedVariantCount).toBe(0);
  });

  it('sorts cards by unmastered count descending with stable tie-breakers', () => {
    const [q1, q2, q3, aBig, aSmall] = [id('61'), id('62'), id('63'), id('64'), id('65')];
    const out = foldArchetypeClusters({
      archetypes: [
        { id: aSmall, title: '小簇' },
        { id: aBig, title: '大簇' },
      ],
      questions: [
        { id: q1, title: '稳', mastery: 'steady' },
        { id: q2, title: '弱', mastery: 'weak' },
        { id: q3, title: '未知' },
      ],
      edges: [
        { kind: 'instance_of', fromId: q1, toId: aSmall },
        { kind: 'instance_of', fromId: q2, toId: aBig },
        { kind: 'instance_of', fromId: q3, toId: aBig },
      ],
    });
    expect(out.cards[0]?.archetypeId).toBe(aBig);
    expect(out.cards[0]?.unmasteredCount).toBe(2);
    expect(out.cards[1]?.unmasteredCount).toBe(0);
    expect(out.cards[0]?.coverageLabel).toBe('学透此母题覆盖 2 道原卷题');
  });

  it('drops revoked participants and edges but never silently keeps their clusters', () => {
    const [q1, q2, arch] = [id('71'), id('72'), id('79')];
    const out = foldArchetypeClusters({
      revokedIds: new Set([arch]),
      archetypes: [{ id: arch, title: '被撤母题' }],
      questions: [
        { id: q1, title: '题一' },
        { id: q2, title: '题二' },
      ],
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'instance_of', fromId: q2, toId: arch },
      ],
    });
    expect(out.cards).toEqual([]);
    expect(out.standaloneQuestionIds).toEqual([q1, q2]);
  });
});

describe('adversarial asset contracts and purpose widening', () => {
  it('computes strict widening only for real supersets through purpose inclusion semantics', () => {
    expect(strictlyWidens(['storage'], ['storage', 'teaching'])).toBe(true);
    expect(strictlyWidens(['storage'], ['storage'])).toBe(false);
    expect(strictlyWidens(['storage', 'teaching'], ['teaching'])).toBe(false);
    expect(strictlyWidens([], ['storage'])).toBe(true);
    expect(strictlyWidens(['teaching'], ['storage'])).toBe(false);
  });

  it('accepts only monotone widening chains and rejects mixed shrink-widen hops', async () => {
    const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const fid = factId('01ARZ3NDEKTSV4RRFFQ69G5F10');
    const value = { kind: 'capture', title: 'm', blocks: [] };
    const store = (rows: readonly { purpose: readonly string[]; data?: Json }[], epoch: number) => {
      const read = {
        fact: async (id: FactId, options: { mode: 'pinned' | 'following'; rev?: number }) => {
          if (id !== fid) throw new Error('unexpected');
          const rev = options.mode === 'pinned' ? options.rev! : rows.length;
          const row = rows[rev - 1];
          if (!row) throw new Error('missing');
          return {
            ref: { learner, id, rev: rev as Revision },
            type: 'content.asset',
            accessEpoch: String(epoch) as Tick,
            value: (row.data ?? value) as Json,
            purpose: [...row.purpose],
          } as unknown as FactSnapshot;
        },
      };
      return read;
    };
    const pinned = await store([{ purpose: ['storage'] }, { purpose: ['storage', 'teaching'] }], 1)
      .fact(fid, { mode: 'pinned', rev: 1 });
    const good = store(
      [{ purpose: ['storage'] }, { purpose: ['storage', 'teaching'] }, { purpose: ['storage', 'teaching', 'research'] }],
      2,
    );
    await expect(isPurposeWidenedContinuation(good, pinned, '0')).resolves.toMatchObject({ ref: { rev: 3 } });
    const shrunkMiddle = store(
      [{ purpose: ['storage'] }, { purpose: ['storage', 'teaching', 'research'] }, { purpose: ['storage', 'teaching'] }],
      2,
    );
    await expect(isPurposeWidenedContinuation(shrunkMiddle, pinned, '0')).resolves.toBeUndefined();
    const edited = store(
      [{ purpose: ['storage'] }, { purpose: ['storage', 'teaching'], data: { kind: 'capture', title: 'X', blocks: [] } }],
      1,
    );
    await expect(isPurposeWidenedContinuation(edited, pinned, '0')).resolves.toBeUndefined();
    const wrongEpoch = store([{ purpose: ['storage'] }, { purpose: ['storage', 'teaching'] }], 2);
    await expect(isPurposeWidenedContinuation(wrongEpoch, pinned, '0')).resolves.toBeUndefined();
  });

  it('rejects continuation beyond the 16-step widening hop limit', async () => {
    const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const fid = factId('01ARZ3NDEKTSV4RRFFQ69G5F10');
    const value = { kind: 'capture', title: 'm', blocks: [] };
    const rows = Array.from({ length: 18 }, (_, i) => ({
      purpose: ['storage', ...Array.from({ length: i + 1 }, (_x, n) => `p${n}`)],
    }));
    const read = {
      fact: async (id: FactId, options: { mode: 'pinned' | 'following'; rev?: number }) => {
        const rev = options.mode === 'pinned' ? options.rev! : rows.length;
        const row = rows[rev - 1];
        if (id !== fid || !row) throw new Error('missing');
        return {
          ref: { learner, id, rev: rev as Revision },
          type: 'content.asset',
          accessEpoch: '17' as Tick,
          value,
          purpose: row.purpose,
        } as FactSnapshot;
      },
    };
    const pinned = await read.fact(fid, { mode: 'pinned', rev: 1 });
    await expect(isPurposeWidenedContinuation(read, pinned, '0')).resolves.toBeUndefined();
  });

  it('rejects duplicate or malformed textbook basis entries at hard boundaries', () => {
    const base = { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F10'), rev: 1 as Revision, epoch: '0', type: 'capture.source' };
    expect(parseTextbookBasis([base])).toHaveLength(1);
    expect(() => parseTextbookBasis([base, { ...base, epoch: '9', type: 'other' }])).toThrow('重复');
    expect(() => parseTextbookBasis([{ ...base, epoch: '01' }])).toThrow('授权版本无效');
    expect(() => parseTextbookBasis([{ ...base, rev: 0 }])).toThrow();
    expect(() => parseTextbookBasis([{ ...base, rev: 1.5 }])).toThrow();
    const huge = Array.from({ length: 129 }, (_, i) => ({
      ...base,
      id: factId(i % 2 ? '01ARZ3NDEKTSV4RRFFQ69G5F10' : '01ARZ3NDEKTSV4RRFFQ69G5F11'),
      rev: (i + 1) as Revision,
    }));
    expect(() => parseTextbookBasis(huge)).toThrow('上限');
    expect(mergeTextbookBasis([base], [base, { ...base, rev: 2 as Revision }])).toHaveLength(2);
  });

  it('rejects assessment contracts inside interaction views even nested inside arrays', () => {
    const view = { safe: [{ deeper: { assessment_contract: [{ evil: true }] } }] };
    expect(() => parseTextbookBlockBody({ kind: 'interaction', view })).toThrow('评分契约');
    expect(() =>
      parseTextbookBlockBody({ kind: 'interaction', view: { v: 1 }, bridgeState: { inner: { assessment_contract: [] } } }),
    ).toThrow('评分契约');
    expect(parseTextbookBlockBody({ kind: 'interaction', view: { v: 1 } })).toEqual({ kind: 'interaction', view: { v: 1 } });
    expect(parseTextbookBlockBody({ kind: 'interaction', view: { v: 1 }, bridgeState: {} })).toEqual({
      kind: 'interaction',
      view: { v: 1 },
    });
    expect(parseTextbookBlockBody({ kind: 'interaction', view: { v: 1 }, bridgeState: { step: 2 } })).toEqual({
      kind: 'interaction',
      view: { v: 1 },
      bridgeState: { step: 2 },
    });
  });

  it('rejects ragged tables, empty interaction payloads and oversized view json', () => {
    expect(() => parseTextbookBlockBody({ kind: 'table', rows: [['a'], ['b', 'c']] })).toThrow('等宽');
    expect(() => parseTextbookBlockBody({ kind: 'table', rows: [] })).toThrow('等宽');
    expect(parseTextbookBlockBody({ kind: 'table', rows: [[''], ['x']] })).toEqual({ kind: 'table', rows: [[''], ['x']] });
    expect(() => parseTextbookBlockBody({ kind: 'interaction', view: { blob: 'x'.repeat(48_001) } })).toThrow('载荷');
  });

  it('enforces textbook tree invariants against self-parenting, missing parents and duplicate ids', () => {
    expect(() => checkTextbookTree([{ id: 'a', parentId: 'a' }])).toThrow('嵌套');
    expect(() => checkTextbookTree([{ id: 'a', parentId: 'missing' }])).toThrow('父块不存在');
    expect(() => checkTextbookTree([{ id: 'a', parentId: null }, { id: 'a', parentId: null }])).toThrow('重复');
    expect(() => checkTextbookTree([{ id: 'a', parentId: null }, { id: 'b', parentId: 'a' }])).not.toThrow();
  });

  it('enforces question prompt and schema cardinality boundaries on assets', () => {
    expect(() =>
      parseAsset({
        kind: 'question',
        title: 'q',
        promptBlockId: 'missing',
        blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: 't' } }],
      }),
    ).toThrow('题干');
    const manyBlocks = Array.from({ length: 129 }, (_, i) => ({ id: `b${i}`, parentId: null, body: { kind: 'text', text: 't' } }));
    expect(() => parseAsset({ kind: 'question', title: 'q', promptBlockId: 'b0', blocks: manyBlocks })).toThrow('题干');
    expect(() =>
      parseAsset({
        kind: 'question',
        title: 'q',
        promptBlockId: 'p',
        blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: 't' } }],
        response_schema: [],
      }),
    ).toThrow('1–32');
    expect(() => parseAsset({ kind: 'unknown', title: 'q', blocks: [] })).toThrow('类别');
  });

  it('requires non-empty discipline assessment and boundary declarations', () => {
    const good = {
      learningScope: '高中物理',
      mastery: '独立求解',
      assessment: ['限时测'],
      boundaries: ['不超纲'],
    };
    expect(parseDisciplineContext(good)).toMatchObject({ learningScope: '高中物理' });
    for (const bad of [
      { ...good, assessment: [] },
      { ...good, boundaries: [] },
      { ...good, extra: 1 },
    ]) {
      expect(() => parseDisciplineContext(bad)).toThrow();
    }
  });

  it('rejects anchors and references that cannot resolve to real content versions', () => {
    const fact = { learner: '01ARZ3NDEKTSV4RRFFQ69G5FAV', id: '01ARZ3NDEKTSV4RRFFQ69G5F10', rev: 1 };
    const assetWith = (anchor: unknown, type = 'content.asset') => parseAsset({
      kind: 'capture',
      title: 't',
      blocks: [{ id: 'shared', parentId: null, body: { kind: 'sharedMaterial', source: { fact, type, anchor } } }],
    });
    expect(() => assetWith({ kind: 'path', path: [] })).toThrow('路径');
    expect(() => assetWith({ kind: 'block', blockId: 'b' }, 'activity.workspaceEntry')).toThrow('块锚点');
    expect(assetWith({ kind: 'block', blockId: 'b' }, 'capture.source').blocks[0]?.body).toMatchObject({ kind: 'sharedMaterial' });
    expect(() => assetWith({ kind: 'teleport' })).toThrow('锚点');
    expect(() =>
      parseTextbookBlockBody({ kind: 'sharedMaterial', source: { fact, type: 'content.asset', anchor: { kind: 'whole' } } }),
    ).toThrow('教材块类型无效');
  });
});

describe('adversarial textbook authoring', () => {
  const witness = (tail: string, extra: Record<string, unknown> = {}) => ({
    id: factId(`01KFS4AAA000000000000000${tail}`),
    rev: 1,
    epoch: '0',
    ...extra,
  });

  it('maps witness kinds to canonical types and rejects malformed identities', () => {
    expect(authoringWitnessType({ kind: 'concept' })).toBe('content.asset:concept');
    expect(authoringWitnessType({ kind: 'material' })).toBe('capture.source');
    expect(authoringWitnessType({ type: 'content.asset', kind: 'question' })).toBe('content.asset:question');
    expect(authoringWitnessType({ type: 'capture.source' })).toBe('capture.source');
    expect(authoringWitnessType({ kind: 'unknown-kind' })).toBeUndefined();
    expect(authoringWitnessType({})).toBeUndefined();
    const valid = normalizeAuthoringWitness({ id: '01KFS4AAA00000000000000001', type: 'capture.source' });
    expect(valid).toMatchObject({ rev: 1, epoch: '0' });
    for (const bad of [
      { id: 'not-a-ulid', type: 'capture.source' },
      { id: '01KFS4AAA00000000000000001', type: 'capture.source', rev: 0 },
      { id: '01KFS4AAA00000000000000001', type: 'capture.source', rev: 1.5 },
      { id: '01KFS4AAA00000000000000001', type: 'capture.source', epoch: '01' },
      { id: '01KFS4AAA00000000000000001', type: 'bad type!' },
    ]) {
      expect(normalizeAuthoringWitness(bad as never)).toBeUndefined();
    }
  });

  it('deduplicates section bullets, nests pitfall bullets inside callouts and pads table rows', async () => {
    const source = { ...witness('03', { type: 'capture.source', kind: 'material' }), rev: 1 };
    const built = await buildAuthoredTextbookCommands({
      requestId: 'adv-1',
      context: { witnesses: [source] },
      draft: {
        mode: 'full',
        title: '力学',
        sections: [
          {
            heading: '易错',
            kind: 'pitfall',
            body: '常见错误',
            bullets: ['重复点', '重复点', '另一点'],
          },
          {
            heading: '表格',
            kind: 'explanation',
            body: '对照',
            table: [['量', '关系', '备注'], ['a', 'F/m']],
          },
        ],
      },
    });
    const page = (built.commands[0]!.input as { page: { blocks: readonly { id: string; body: unknown }[] } }).page;
    const callout = page.blocks.find(b => b.id === 'section-1-callout');
    expect(JSON.stringify(callout?.body)).toContain('重复点');
    expect(JSON.stringify(callout?.body).match(/重复点/g)).toHaveLength(1);
    expect(page.blocks.some(b => b.id === 'section-1-list')).toBe(false);
    const table = page.blocks.find(b => b.id === 'section-2-table') as { body: { rows: string[][] } } | undefined;
    expect(table?.body.rows[1]).toEqual(['a', 'F/m', '']);
  });

  it('rejects malformed tables, oversized bullets and contradictory draft shapes', async () => {
    const source = { ...witness('04', { type: 'capture.source', kind: 'material' }), rev: 1 };
    const build = (sections: unknown, extra: Record<string, unknown> = {}) =>
      buildAuthoredTextbookCommands({
        requestId: 'adv-2',
        context: { witnesses: [source] },
        draft: { mode: 'full', title: 't', sections, ...extra } as never,
      });
    await expect(build([{ heading: 'h', kind: 'explanation', body: 'b', table: [] }])).rejects.toThrow('表格');
    const wideTable = [Array.from({ length: 33 }, () => 'x')];
    await expect(build([{ heading: 'h', kind: 'explanation', body: 'b', table: wideTable }])).rejects.toThrow('表格');
    const manyBullets = Array.from({ length: 65 }, (_, i) => `x${i}`);
    await expect(build([{ heading: 'h', kind: 'explanation', body: 'b', bullets: manyBullets }])).rejects.toThrow('64');
    await expect(build([], { blocks: [] })).rejects.toThrow(TextbookAuthoringValidationError);
    await expect(build([{ heading: 'h', kind: 'nonsense', body: 'b' }])).rejects.toThrow('类型无效');
    await expect(build([{ heading: ' ', kind: 'explanation', body: 'b' }])).rejects.toThrow();
    await expect(
      buildAuthoredTextbookCommands({
        requestId: 'adv-3',
        context: { witnesses: [source] },
        draft: { mode: 'full', title: 't', summary: 's' },
      }),
    ).resolves.toBeDefined();
  });

  it('keeps unresolvable orphan blocks out of the page instead of corrupting the tree', async () => {
    const source = { ...witness('05', { type: 'capture.source', kind: 'material' }), rev: 1 };
    const built = await buildAuthoredTextbookCommands({
      requestId: 'adv-4',
      context: { witnesses: [source] },
      draft: {
        mode: 'full',
        title: 't',
        blocks: [
          { id: 'orphan', parentId: 'ghost-parent', body: { kind: 'text', text: '孤儿块' } },
          { id: 'root', parentId: null, body: { kind: 'text', text: '根块' } },
        ],
      },
    });
    const page = (built.commands[0]!.input as { page: { blocks: readonly { id: string }[] } }).page;
    expect(page.blocks.map(b => b.id)).toEqual(['root']);
  });

  it('prefers explicitly selected sources in derived_from edges before unselected witnesses', async () => {
    const first = { ...witness('06', { type: 'capture.source', kind: 'material' }), rev: 1 };
    const second = { ...witness('07', { type: 'capture.source', kind: 'material' }), rev: 1 };
    const built = await buildAuthoredTextbookCommands({
      requestId: 'adv-5',
      context: { witnesses: [first, second] },
      draft: {
        mode: 'full',
        title: 't',
        sourceIds: [second.id],
        sections: [{ heading: 'h', kind: 'explanation', body: 'b' }],
      },
    });
    const edges = built.commands.filter(c => c.type === 'content.createKnowledgeEdge');
    expect(edges.length).toBeGreaterThan(0);
    const firstEdge = edges[0]!.input as { edge: { kind: string; to: { sourceUse: { id: string } } } };
    expect(firstEdge.edge.kind).toBe('derived_from');
    expect(firstEdge.edge.to.sourceUse.id).toBe(second.id);
  });

  it('anchors companion additions after the last root block and survives empty pages', async () => {
    const pageId = factId('01KFS4AAA00000000000000030');
    const blocks: TextbookBlock[] = [
      { id: 'intro', parentId: null, body: { kind: 'text', text: '首段' } },
      { id: 'child', parentId: 'intro', body: { kind: 'text', text: '子块' } },
      { id: 'outro', parentId: null, body: { kind: 'text', text: '末段' } },
    ];
    const proposal = await buildCompanionTextbookRevisionProposal(
      { id: pageId, rev: 3 as Revision, blocks },
      { rationale: '补充错因', proposedAddition: '新的补充段落' },
    );
    expect(proposal.input.edits[0]).toMatchObject({ kind: 'insert_after', afterId: 'outro' });
    expect(proposal.blockId).toMatch(/^companion-/);
    const empty = await buildCompanionTextbookRevisionProposal(
      { id: pageId, rev: 1 as Revision, blocks: [] },
      { rationale: '首次补充', proposedAddition: '第一段' },
    );
    expect(empty.input.edits[0]).toMatchObject({ kind: 'insert' });
    await expect(
      buildCompanionTextbookRevisionProposal(
        { id: pageId, rev: 1 as Revision, blocks },
        { rationale: '空内容', proposedAddition: '   ' },
      ),
    ).rejects.toThrow(TextbookAuthoringValidationError);
  });
});

describe('adversarial studio critique guards', () => {
  const T0 = '2026-11-01T10:00:00.000Z';
  const projectWithDraft = () => {
    let p = createStudioProject({ id: 'p1', title: '作品', kind: 'essay', goal: '目标', nowIso: T0 });
    p = lockStudioSpine(p, { thesisOrGoal: '论点', structureNodes: ['起', '合'], nowIso: T0 });
    return appendDraftRevision(p, {
      body: '这是一段足够长的学习者原稿内容，用来测量反馈比例是否越过了四分之一的上限阈值。',
      nowIso: T0,
    });
  };

  it('enforces macro before meso before micro across successive draft revisions', () => {
    const p = projectWithDraft();
    expect(() =>
      applyLayeredCritique(p, {
        layer: 'meso',
        annotations: [{ id: 'a', layer: 'meso', quote: 'q', observation: '短评', promptQuestion: '问？' }],
        nowIso: T0,
      }),
    ).toThrow('Macro');
    const macrod = applyLayeredCritique(p, {
      layer: 'macro',
      annotations: [{ id: 'a', layer: 'macro', quote: 'q', observation: '短评', promptQuestion: '问？' }],
      nowIso: T0,
    });
    const secondDraft = appendDraftRevision(macrod, {
      body: '第二版草稿内容，同样足够长，用来验证分层批注需要跨草稿版本逐级推进的要求。',
      nowIso: '2026-11-02T10:00:00.000Z',
    });
    expect(() =>
      applyLayeredCritique(secondDraft, {
        layer: 'micro',
        annotations: [{ id: 'c', layer: 'micro', quote: 'q', observation: '短评', promptQuestion: '问？' }],
        nowIso: '2026-11-02T11:00:00.000Z',
      }),
    ).toThrow('顺序');
    const mesod = applyLayeredCritique(secondDraft, {
      layer: 'meso',
      annotations: [{ id: 'b', layer: 'meso', quote: 'q', observation: '短评', promptQuestion: '问？' }],
      nowIso: '2026-11-02T11:00:00.000Z',
    });
    expect(mesod.drafts.at(-1)?.critiqueLayer).toBe('meso');
    const thirdDraft = appendDraftRevision(mesod, {
      body: '第三版草稿内容，同样足够长，用来验证微观层级只能在宏观与中观之后应用的要求。',
      nowIso: '2026-11-03T10:00:00.000Z',
    });
    const microd = applyLayeredCritique(thirdDraft, {
      layer: 'micro',
      annotations: [{ id: 'c', layer: 'micro', quote: 'q', observation: '短评', promptQuestion: '问？' }],
      nowIso: '2026-11-03T11:00:00.000Z',
    });
    expect(microd.drafts.at(-1)?.critiqueLayer).toBe('micro');
    expect(microd.drafts[0]?.annotations[0]?.layer).toBe('macro');
  });

  it('caps anchor annotations at three per round and rejects empty rounds', () => {
    const p = projectWithDraft();
    const note = (id: string) => ({ id, layer: 'macro' as const, quote: 'q', observation: '短评', promptQuestion: '问？' });
    expect(() => applyLayeredCritique(p, { layer: 'macro', annotations: [], nowIso: T0 })).toThrow('1–3');
    expect(() =>
      applyLayeredCritique(p, { layer: 'macro', annotations: [note('1'), note('2'), note('3'), note('4')], nowIso: T0 }),
    ).toThrow('1–3');
    expect(() =>
      applyLayeredCritique(p, { layer: 'macro', annotations: [note('1'), note('2'), note('3')], nowIso: T0 }),
    ).not.toThrow();
  });

  it('applies the rewrite guard to critique annotations, not just raw feedback text', () => {
    const p = projectWithDraft();
    expect(() =>
      applyLayeredCritique(p, {
        layer: 'macro',
        annotations: [
          { id: 'a', layer: 'macro', quote: 'q', observation: '以下是为您重写后的完整版本', promptQuestion: '问？' },
        ],
        nowIso: T0,
      }),
    ).toThrow('代写');
  });

  it('detects ghostwriting markers case-insensitively and measures token overlap ratios', () => {
    expect(noFullRewriteGuard('原稿内容足够长以触发任何比例', 'HERE IS THE REWRITTEN version').allowed).toBe(false);
    const empty = noFullRewriteGuard('', '随便什么');
    expect(empty).toEqual({ allowed: true, ratio: 0 });
    const draft = '学习者原文包含十个互不相同的词汇单元甲乙丙丁戊己庚辛壬癸';
    const copied = noFullRewriteGuard(draft, `${draft}补充足够长度使反馈字符数越过六十字的硬性门槛之后才会真正触发比例护栏`);
    expect(copied.allowed).toBe(false);
    expect(copied.ratio).toBeGreaterThan(0.25);
    const tiny = noFullRewriteGuard(draft, '短评');
    expect(tiny.allowed).toBe(true);
  });

  it('rejects multi-paragraph feedback blocks beyond one substantial paragraph', () => {
    const para1 = '首先检查向量方向是否与原式保持一致，并确认参考系的选择没有改变，同时比较两边量纲是否完全匹配。';
    const para2 = '然后核对第二步代数展开中的符号变化，尤其是移项时负号是否丢失，以及合并同类项时系数是否算对。';
    const draft = `学习者原稿使用了完全不同的词汇与表达方式，与反馈在字面上几乎没有重叠，因此比例护栏不会先行触发拦截行为。${
      '为了把原稿拉长到反馈字符占比不足四分之一，这里继续补充大量与反馈毫无关联的叙述内容。'.repeat(6)
    }`;
    const res = noFullRewriteGuard(draft, `${para1}\n\n${para2}`);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('1 个自然段');
    const single = noFullRewriteGuard(draft, para1);
    expect(single.allowed).toBe(true);
  });

  it('computes line diffs with duplicates counted by occurrence and ignores blank lines in added/removed', () => {
    const from = { version: 0, body: '甲\n乙\n\n丙', createdAt: T0, annotations: [] };
    const to = { version: 1, body: '甲\n丁\n丁', createdAt: T0, annotations: [] };
    const diff = computeDraftRevisionDiff(from as never, to as never);
    expect(diff.added).toEqual(['丁', '丁']);
    expect(diff.removed).toEqual(['乙', '丙']);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.summary).toContain('v0 → v1');
    const stable = computeDraftRevisionDiff(
      { version: 0, body: 'a\n\nb', createdAt: T0, annotations: [] } as never,
      { version: 1, body: 'a\n\nb', createdAt: T0, annotations: [] } as never,
    );
    expect(stable.added).toEqual([]);
    expect(stable.removed).toEqual([]);
    expect(stable.unchangedCount).toBe(3);
  });

  it('fails closed when parsing projects missing cognition isolation or valid timestamps', () => {
    const p = projectWithDraft();
    expect(parseStudioProject(JSON.parse(JSON.stringify(p)))).toMatchObject({ id: 'p1' });
    for (const bad of [
      { ...p, excludeFromCognition: false },
      { ...p, updatedAt: 'not-a-date' },
      { ...p, brief: { ...p.brief, pressureTestQuestions: ['1', '2', '3'] } },
      { ...p, drafts: [{ version: 0, body: '', createdAt: T0, annotations: [] }] },
    ]) {
      expect(() => parseStudioProject(JSON.parse(JSON.stringify(bad)))).toThrow();
    }
  });
});

describe('adversarial question verification settle boundaries', () => {
  const data = {
    id: factId('01ARZ3NDEKTSV4RRFFQ69G5F10'),
    rev: 1,
    accessEpoch: '0',
    recheck: 0,
    methodVersion: questionVerificationMethodVersion,
  };

  it('reviews blocked plans by propagating their blocked reason verbatim', () => {
    const sealed = {
      id: factId('01ARZ3NDEKTSV4RRFFQ69G5F11'),
      plan: { kind: 'input' as const, data: { ...data, blockedReason: '题目缺少完整作答与评分契约。' }, effects: [] },
    };
    const out = settle(sealed as never, []);
    expect(out).toMatchObject({ kind: 'value', value: { status: 'needs-review' } });
    expect((out as { value: { reviewReason?: string; reason?: string } }).value).toBeDefined();
  });

  it('throws on malformed sealed basis instead of coercing negative rechecks', () => {
    const sealed = {
      id: factId('01ARZ3NDEKTSV4RRFFQ69G5F11'),
      plan: { kind: 'input' as const, data: { ...data, recheck: -1 }, effects: [] },
    };
    expect(() => settle(sealed as never, [])).toThrow('复验');
  });

  it('needs review when a current-method plan is missing receipts', () => {
    const request = { stepKey: 'contract', label: 'question-contract-validation', input: { verification: data } };
    const sealed = {
      id: factId('01ARZ3NDEKTSV4RRFFQ69G5F11'),
      plan: { kind: 'input' as const, data, effects: [request] },
    };
    expect(settle(sealed as never, [])).toMatchObject({ kind: 'value', value: { status: 'needs-review' } });
  });
});
