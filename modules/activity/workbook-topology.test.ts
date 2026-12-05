import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { freezeQuestionAssessment, questionAsset } from '@mangekyo/module-content/facts/asset-contract';
import { projectQuestionPrompt } from '@mangekyo/module-content/facts/question-release';
import { evaluateBankCriterion, frozenWorkbookSubmission } from './question-assessment.ts';
import { gradeWorkbook, workbookAttemptRequest, workbookQuestionView, type WorkbookBankQuestion } from './workbook-values.ts';

const ref = { id: factId('01KFS4AAA00000000000000020'), rev: 1 as Revision };
const diagram = { kind: 'diagram', segments: [{ from: [0.2, 0.3], to: [0.8, 0.3], style: 'dashed' }] };
const circuit = { kind: 'circuit', components: [{ id: 'GOLD-U1', type: '555', pins: ['1', '2'] }],
  wires: [{ from: ['GOLD-U1', '1'], to: ['GOLD-U1', '2'] }] };
const learnerCircuit = { kind: 'circuit', components: [{ id: 'U1', type: '555', pins: ['2', '1'] }],
  wires: [{ from: ['U1', '2'], to: ['U1', '1'] }] };
const template = { kind: 'diagram_overlay', slotId: 'drawing', lines: [[0.1, 0.2, 0.9, 0.2]],
  labels: [{ x: 0.1, y: 0.2, text: 'A' }] };
const read = { async fact(): Promise<never> { throw new Error('The authored template is self-contained.'); } };

it.each([
  { expected: diagram, overlay: true, given: { ...diagram, segments: [{ from: [0.8, 0.3], to: [0.2, 0.3], style: 'dashed' }] } },
  { expected: diagram, overlay: false, given: diagram },
  { expected: circuit, overlay: false, given: learnerCircuit },
  { expected: circuit, overlay: true, given: learnerCircuit },
])('publishes and grades a $expected.kind workbook answer (authored overlay: $overlay)', async ({ expected, overlay, given }) => {
  const address = { slotId: 'drawing', path: '/work' };
  const asset = questionAsset({
    kind: 'question', title: '补全拓扑', basis: [], promptBlockId: 'stem',
    blocks: [{ id: 'stem', parentId: null, body: { kind: 'text', text: '补全拓扑。' } },
      ...(overlay ? [{ id: 'canvas', parentId: 'stem', body: { kind: 'interaction', view: { ...template, expected,
        labels: [{ ...template.labels[0], answer: 'GOLD-label' }] } } }] : [])],
    response_schema: [{ slotId: address.slotId, schemaVersion: '1', fields: [{ path: address.path, kind: 'structured' }] }],
    assessment_contract: [{ criterionId: 'topology', evaluator: { id: 'topology-equivalence', version: '1' },
      maximum: 4, inputs: [address], missingEvidence: 'insufficient-evidence', parameters: { expected } }],
  });
  const frozen = freezeQuestionAssessment(asset, ref);
  const [sourceItem] = frozen.items;
  if (!sourceItem) throw new Error('Missing frozen item');
  const projected = await projectQuestionPrompt(read, asset, sourceItem.slots, ref);
  expect(projected.kind).toBe('ready');
  if (projected.kind !== 'ready') throw new Error(projected.reason);
  const [interaction] = projected.content.controls;
  expect(interaction).toEqual(overlay ? { ...template, path: address.path } : undefined);
  const question: WorkbookBankQuestion = {
    id: 'q1', kind: 'bank', prompt: projected.content.prompt, sourceQuestionRef: ref,
    sourceAccessEpoch: '0', sourceBasis: [], verification: {}, sharedMaterials: [], explanation: null,
    ...(interaction ? { interaction } : {}),
  };
  const item = { ...sourceItem, itemId: question.id };
  const release = { ...frozen, items: [item] };
  const view = workbookQuestionView(question, release);
  expect(view).toMatchObject({ topologyInputs: [{ ...address, kind: expected.kind }] });
  expect(JSON.stringify(view)).not.toMatch(/"expected"|GOLD|tolerance|segments/);
  const rows = [{ ...address, value: { kind: 'structured', value: given } }];
  const paper = { title: '拓扑卷', materialId: null, savedAt: '2026-12-05T00:00:00.000Z', questions: [question], assessmentRelease: release };
  const score = (answer: typeof rows) => {
    const request = workbookAttemptRequest({ requestId: 'topology-answer', answers: { q1: JSON.stringify(answer) } },
      { paperId: ref.id, submittedAt: '2026-12-05T00:01:00.000Z' });
    const graded = gradeWorkbook(paper, request.answers);
    return frozenWorkbookSubmission(release, ref, graded.answers);
  };
  const [criterion] = item.criteria;
  if (!criterion) throw new Error('Missing frozen topology criterion');
  expect(evaluateBankCriterion(item, criterion, score(rows))).toMatchObject({ state: 'scored', earned: 4 });
  const wrong = 'segments' in given
    ? { ...given, segments: given.segments.map(line => ({ ...line, style: 'solid' })) }
    : { ...given, wires: [] };
  expect(evaluateBankCriterion(item, criterion, score([{ ...address, value: { kind: 'structured', value: wrong } }])))
    .toMatchObject({ state: 'scored', earned: 0 });
});
