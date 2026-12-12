import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  assessmentRelease, assessmentResult, assessmentSubmission,
  readAssessmentScore,
} from './views/assessment-values.ts';
import { evaluateBankCriterion, validateBankItem } from './views/question-assessment.ts';
import { evaluateCodeSandboxCriterion } from './views/code-sandbox-assessment.ts';
import { evaluateSentenceBreaks, sentenceBreakRelease } from '../companion/views/sentence-break-assessment.ts';
import { runCodeSandbox } from '../../executors/code-sandbox/index.ts';
import type { CodeSandboxProjection } from '../content/views/code-sandbox-contract.ts';
import { numericEquivalenceEvaluator, rangeConstraintEvaluator } from '../content/views/question-evaluators.ts';
import { boundedWorkbookReply, workbookAssessmentValue, workbookAttemptView, workbookEvaluation } from './views/workbook-assessment-values.ts';
import { workbookAssessmentResult } from './views/workbook-values.ts';

const ref = (suffix: number, rev = 1) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: rev as Revision });
const releaseRef = ref(10);
const submissionRef = ref(11);
const source = { kind: 'product-rubric' as const, ref: ref(12), path: '/rubric' };
const quantity = { slotId: 'reading', path: '/endpoint/volume' };
const selection = { slotId: 'reading', path: '/endpoint/selected' };
const trace = { slotId: 'process', path: '' };
const explanation = { slotId: 'essay', path: '/paragraph' };
const attachment = { slotId: 'essay', path: '/chart' };
const numeric={criterionId:'criterion-1',inputs:[quantity,selection,trace],maximum:2,evaluator:{id:'simulation-check',version:'v2'},source,missingEvidence:'allow-qualitative',parameters:{equivalentAnswers:[{value:0.25,unit:'L'},{value:250,unit:'mL'}],requiredEvents:['open','close']},};
const open={criterionId:'criterion-1',inputs:[explanation,attachment],maximum:null,evaluator:{id:'evidence-review',version:'v1'},source,missingEvidence:'insufficient-evidence',parameters:{rubric:'从图中引用支持终点的证据'},};
const calculation={itemId:'titration',promptRef:ref(13,2),workRef:ref(14,3),slots:[{slotId:'reading',schemaVersion:'reading-v2',fields:[{path:quantity.path,kind:'numeric'},{path:selection.path,kind:'structured'}]},{slotId:'process',schemaVersion:'v1',fields:[{path:trace.path,kind:'trace'}]},],criteria:[numeric],};
const draft={releaseRef,items:[calculation,{itemId:'explain',slots:[{slotId:'essay',schemaVersion:'v1',fields:[{path:explanation.path,kind:'text'},{path:attachment.path,kind:'attachment'}]}],criteria:[open],}]};
const numericAnswer = (value: number, unit: string) => ({
  itemId: 'titration', ...quantity, schemaVersion: 'reading-v2', value: { kind: 'numeric', value, unit },
});
const traceAnswer = { itemId: 'titration', ...trace, schemaVersion: 'v1', value: { kind: 'trace', ref: ref(15, 4) } };
const answers=[numericAnswer(250,'mL'),traceAnswer,{itemId:'titration',...selection,schemaVersion:'reading-v2',value:{kind:'structured',value:{objects:['valve-1','reading-2']}}},{itemId:'explain',...explanation,schemaVersion:'v1',value:{kind:'text',value:' pH 在终点附近突变。\n'}},{itemId:'explain',...attachment,schemaVersion:'v1',value:{kind:'attachment',ref:ref(16)}},];
const scored = { itemId: 'titration', criterionId: numeric.criterionId, state: 'scored', earned: 2, evidence: [quantity, selection, trace] };
const qualitative = { itemId: 'explain', criterionId: open.criterionId, state: 'qualitative', feedback: '解释引用了图表。', evidence: [explanation, attachment] };
const result = { releaseRef, submissionRef, outcomes: [scored, qualitative] };

function submitOne(release: ReturnType<typeof assessmentRelease>, value: unknown) {
  const [item] = release.items;
  const slot = item?.slots[0];
  return assessmentSubmission({ releaseRef: release.releaseRef, submissionRef, answers: [{
    itemId: item?.itemId, slotId: slot?.slotId, schemaVersion: slot?.schemaVersion, path: '', value,
  }] }, release);
}

describe('frozen assessment values', () => {
  it('applies the same JSON grammar to publication and submission without rejecting shared subtrees', () => {
    const publish = (parameters: unknown) =>
      assessmentRelease({ releaseRef, items: [{ ...calculation, criteria: [{ ...numeric, parameters }] }] });
    const submit = (value: unknown) => assessmentSubmission({
      releaseRef, submissionRef,
      answers: [{ itemId: 'titration', ...selection, schemaVersion: 'reading-v2', value: { kind: 'structured', value } }],
    }, assessmentRelease(draft));
    const repeated = { value: ' 保留空格 ' };
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const parse of [publish, submit]) {
      expect(() => parse([repeated, repeated])).not.toThrow();
      expect(() => parse(cycle)).toThrow('JSON 值不能循环引用。');
      expect(() => parse({ ['bad\0key']: 1 })).toThrow('JSON 字段名无效。');
      for (const invalid of [Infinity, undefined, new Date(), '\uD800']) {
        expect(() => parse({ invalid })).toThrow('须提供可保存的 JSON 值。');
      }
    }
  });

  it('keeps equivalent input forms, open work and stable refs across serialization', () => {
    const release = assessmentRelease(JSON.parse(JSON.stringify(draft)));
    for (const [index, { value, unit }] of numeric.parameters.equivalentAnswers.entries()) {
      const input = { releaseRef, submissionRef: ref(20 + index), answers: [numericAnswer(value, unit), ...answers.slice(1)] };
      const submission = assessmentSubmission(JSON.parse(JSON.stringify(input)), release);
      expect(submission).toEqual(input);
      // The same proposed score for either form is representable. No evaluator runs here.
      expect(readAssessmentScore({ ...result, submissionRef: input.submissionRef }, release, submission)).toEqual({ earned: 2, maximum: 2 });
    }
  });

  it('preserves partial, qualitative and unresolved states without inventing points', () => {
    const release = assessmentRelease(draft);
    const subset = assessmentSubmission({ releaseRef, submissionRef, answers: answers.filter(answer => answer.slotId !== trace.slotId) }, release);
    const key = { itemId: scored.itemId, criterionId: scored.criterionId };
    const withOutcome = (outcome: object) => ({ ...result, outcomes: [{ ...key, ...outcome }, qualitative] });
    const reason = '等待可核对的轨迹';
    expect(() => readAssessmentScore(withOutcome({ state: 'scored', earned: 0, evidence: [quantity] }), release, subset)).toThrow('完整标准输入');
    for (const state of ['pending', 'insufficient-evidence', 'blocked', 'failed', 'partial', 'qualitative']) {
      const fields=state==='partial'?{reason,evidence:[quantity]}:state==='qualitative'?{feedback:'单位正确',evidence:[quantity]}:{reason};
      const candidate = withOutcome({ state, ...fields });
      expect(assessmentResult(candidate, release, subset)).toEqual(candidate);
      expect(readAssessmentScore(candidate, release, subset)).toBeNull();
      expect(() => assessmentResult(withOutcome({ state, ...fields, earned: 0 }), release, subset)).toThrow('字段无效');
      if (state === 'partial' || state === 'qualitative') {
        expect(() => assessmentResult(withOutcome({ state, ...fields, evidence: [] }), release, subset)).toThrow('作答证据');
        expect(() => assessmentResult(withOutcome({ state, ...fields, evidence: [explanation] }), release, subset)).toThrow('已提交的输入');
      }
    }
    const absent = assessmentSubmission({ releaseRef, submissionRef, answers: answers.filter(answer => answer.itemId === 'explain') }, release);
    expect(readAssessmentScore(withOutcome({ state: 'unsubmitted', reason: '该题未交' }), release, absent)).toBeNull();
  });

  it('enforces witnessed 5-value errorStage across formal and rubric assessment contracts', () => {
    const release = assessmentRelease(draft);
    const submission = assessmentSubmission({ releaseRef, submissionRef, answers }, release);
    const withStage = (extra: object) => ({ ...result, outcomes: [{ ...scored, earned: 1, ...extra }, qualitative] });
    expect(assessmentResult(withStage({ errorStage: 'execution' }), release, submission).outcomes[0]).toMatchObject({ errorStage: 'execution' });
    expect(assessmentResult({ ...result, outcomes: [{ ...scored, earned: 1 }, qualitative] }, release, submission).outcomes[0]).not.toHaveProperty('errorStage');
    for (const bad of [{ errorStage: 'guessing' }, { earned: 2, errorStage: 'execution' }]) expect(() => assessmentResult(withStage(bad), release, submission)).toThrow('错步分类');
    expect(() => assessmentResult({ ...result, outcomes: [{ itemId: 'titration', criterionId: numeric.criterionId, state: 'pending', reason: '待判', errorStage: 'reading' }, qualitative] }, release, submission)).toThrow();
    expect(workbookAssessmentResult({ verdict: 'partial', score: { earned: 1, maximum: 2 }, errorStage: 'modeling', feedback: '模型错', evidence: ['x=1'], trace: [] }).errorStage).toBe('modeling');
    expect(workbookAssessmentResult({ verdict: 'incorrect', feedback: '旧记录', evidence: [], trace: [] })).not.toHaveProperty('errorStage');
    for (const bad of [{ verdict: 'incorrect', errorStage: 'bad', feedback: 'f', evidence: ['a'], trace: [] }, { verdict: 'correct', errorStage: 'execution', feedback: 'f', evidence: ['a'], trace: [] }, { verdict: 'incorrect', errorStage: 'reading', feedback: 'f', evidence: [], trace: [] }]) expect(() => workbookAssessmentResult(bad)).toThrow('错步分类');
    expect(boundedWorkbookReply({ state: 'scored', reportedModel: 'm', feedback: '错', quote: '45', earned: 1, error_stage: 'bad' })).toBeNull();
    const key = { itemId: 'titration', criterionId: numeric.criterionId }, run = (a: string, e: number) => workbookEvaluation(key, release.items[0]!.criteria[0]!, a, 'r1', { kind: 'done', result: { providerEffectId: 'e1', denied: false, result: { state: 'scored', reportedModel: 'm', feedback: 'f', quote: a, earned: e, error_stage: 'execution' } } }).outcome;
    expect(run('45', 1)).toMatchObject({ errorStage: 'execution' });
    expect(run('50', 2)).not.toHaveProperty('errorStage');
  });

  it('scores extended numeric-equivalence and range-constraint bank criteria end to end', () => {
    const input={slotId:'reading',path:''},item:Parameters<typeof validateBankItem>[0]={itemId:'bank',slots:[{slotId:'reading',schemaVersion:'v1',fields:[{path:'',kind:'text'}]}],criteria:[{criterionId:'num',inputs:[input],maximum:2,evaluator:numericEquivalenceEvaluator,source,missingEvidence:'insufficient-evidence',parameters:{expected:'-1.5',tolerance:0}}]};
    expect(() => validateBankItem(item, releaseRef)).not.toThrow();
    const submission = assessmentSubmission({ releaseRef, submissionRef, answers: [{ itemId: 'bank', ...input, schemaVersion: 'v1', value: { kind: 'text', value: '-6/4' } }] }, { releaseRef, items: [item] });
    expect(evaluateBankCriterion(item, item.criteria[0]!, submission)).toMatchObject({ state: 'scored', earned: 2 });
    const ranged = { ...item, criteria: [{ ...item.criteria[0]!, evaluator: rangeConstraintEvaluator, parameters: { target: 10, tolerance: 2, partialMargin: 4 } }] };
    expect(evaluateBankCriterion(ranged,ranged.criteria[0]!,assessmentSubmission({releaseRef,submissionRef,answers:[{itemId:'bank',...input,schemaVersion:'v1',value:{kind:'text',value:'15'}}]},{releaseRef,items:[item]}))).toMatchObject({state:'scored',earned:0.5});
  });

  it('code-test-suite@1 strips expectations, validates sandboxResult and surfaces partial view', async () => {
    const criterion={criterionId:'c1',inputs:[{slotId:'answer',path:''}],maximum:2,evaluator:{id:'code-test-suite',version:'1'},parameters:{language:'javascript',limits:{timeoutMs:2000,memoryMb:128,maxOutputBytes:4096},cases:[{caseId:'visible',input:'2',expectedOutput:'4',weight:1},{caseId:'hidden',input:'3',expectedOutput:'6',weight:1,hidden:true}],qualitativeDimensions:['code_quality']},source,missingEvidence:'insufficient-evidence'}satisfies Parameters<typeof evaluateCodeSandboxCriterion>[1];
    const item = { itemId: 'q1', promptRef: releaseRef, slots: [{ slotId: 'answer', schemaVersion: 'v1', fields: [{ path: '', kind: 'text' }] }], criteria: [criterion] } satisfies Parameters<typeof validateBankItem>[0];
    expect(() => validateBankItem(item, ref(18))).not.toThrow();
    const release = { releaseRef, items: [item] };
    const submission = assessmentSubmission({ releaseRef, submissionRef, answers: [{ itemId: 'q1', slotId: 'answer', path: '', schemaVersion: 'v1',
      value: { kind: 'text', value: `let s='';for await(const c of process.stdin)s+=c;const v=parseInt(s.trim(),10);console.log(v===2?'4':v);` } }] }, release);
    expect(await evaluateCodeSandboxCriterion(item, criterion, submission)).toMatchObject({ state: 'ungradable' });
    let captured: Parameters<typeof runCodeSandbox>[0] | undefined;
    const outcome = await evaluateCodeSandboxCriterion(item, criterion, submission, async input => {
      captured = input;
      return runCodeSandbox({ ...input, allowUnsafeProcessMode: true });
    });
    expect(captured?.cases).toEqual([{ caseId: 'visible', input: '2' }, { caseId: 'hidden', input: '3' }]);
    expect(outcome).toMatchObject({ state: 'scored', earned: 1 });
    const saved = workbookAssessmentValue(release, submission, [{ outcome }]).result.outcomes[0];
    expect(saved?.state === 'scored' && saved.sandboxResult).toBeTruthy();
    if (outcome.state !== 'scored' || !outcome.sandboxResult) throw new Error('Missing sandbox result');
    const sandbox = outcome.sandboxResult as CodeSandboxProjection;
    const hidden = sandbox.caseOutcomes.find(row => row.caseId === 'hidden');
    expect(hidden).toMatchObject({ passed: false, diagnostic: '隐藏用例未通过。' });
    expect(hidden && 'stderr' in hidden ? hidden.stderr : undefined).toBeUndefined();
    expect(sandbox.qualitativeDimensions).toEqual([expect.objectContaining({ dimension: 'code_quality', state: 'unknown', countsTowardMastery: false })]);
    const partial = await evaluateCodeSandboxCriterion(item, criterion, submission, async () => ({ executorKind: 'isolated-code-sandbox', language: 'javascript', runId: 'r-partial', results: [{ caseId: 'visible', status: 'passed', actualOutput: '4' }] }));
    expect(partial.state).toBe('partial');
    const view=workbookAttemptView(submissionRef.id,{requestId:'r1',paperId:releaseRef.id,paperRev:releaseRef.rev,submittedAt:'2026-01-01T00:00:00.000Z',gradingVersion:'v1',answers:{q1:'code'},feedback:[{questionId:'q1',answer:'code',result:'pending',expected:null,explanation:null}],paper:{title:'Code Paper',materialId:null,savedAt:'2026-01-01T00:00:00.000Z',questions:[{id:'q1',kind:'bank',prompt:'p',sourceQuestionRef:ref(19),sourceAccessEpoch:'1',sharedMaterials:[],sourceBasis:[],verification:{},explanation:null}],assessmentRelease:release}},[],workbookAssessmentValue(release,submission,[{outcome:partial}]).result);
    expect(view.feedback[0]).toMatchObject({ result: 'pending', sandboxResult: { state: 'partial', passedCount: 1 } });
  });

  it('isolates written precision deductions from the persisted mastery score', () => {
    const release=assessmentRelease({releaseRef,items:[{itemId:'bank',promptRef:releaseRef,slots:[{slotId:'reading',schemaVersion:'v1',fields:[{path:'',kind:'text'}]}],criteria:[{criterionId:'precision',inputs:[{slotId:'reading',path:''}],evaluator:numericEquivalenceEvaluator,maximum:3,source,missingEvidence:'insufficient-evidence',parameters:{expected:'1.500',tolerance:0,unit:'mm',significantFigures:4,decimalPlaces:3}}],}]});
    const item = release.items[0]!, criterion = item.criteria[0]!;
    validateBankItem(item, release.releaseRef);
    const submission = submitOne(release, { kind: 'text', value: '1.5 mm' });
    const outcome = evaluateBankCriterion(item, criterion, submission);
    const actual = assessmentResult({ releaseRef, submissionRef, outcomes: [outcome] }, release, submission);
    expect(actual.outcomes[0]).toMatchObject({state:'scored',earned:3,grader_audit:{earned:0,matched:false,precisionMismatches:[{field:'significantFigures',expected:4,actual:2},{field:'decimalPlaces',expected:3,actual:1}]}});
    expect(readAssessmentScore(actual, release, submission)).toEqual({ earned: 3, maximum: 3 });
  });

  it('scores a single complete sentence break and zeros any submission over the cap', () => {
    const release=sentenceBreakRelease(assessmentRelease(draft).releaseRef,'prose','breaks',['a','b','c','d'],'definition',[['a','b','c']],{maxBreaks:3});
    const score = (ids: string[]) => evaluateSentenceBreaks(release,
      submitOne(release, { kind: 'structured', value: { kind: 'selection', ids } })).outcomes[0];
    expect(score(['c', 'a', 'b'])).toMatchObject({ state: 'scored', earned: 100 });
    expect(score(['a', 'b', 'c', 'd'])).toMatchObject({ state: 'scored', earned: 0 });
    expect(score([])).toMatchObject({ state: 'scored', earned: 0 });
  });

  it('chooses a complete answer from a sentence-break rule with three alternatives', () => {
    const release=sentenceBreakRelease(assessmentRelease(draft).releaseRef,'prose','breaks',['a','b','c','d'],'definition',[['a','b'],['a','b','c'],['c','d']]);
    const submission = submitOne(release, { kind: 'structured', value: { kind: 'selection', ids: ['d', 'c'] } });
    expect(evaluateSentenceBreaks(release, submission).outcomes[0]).toMatchObject({ state: 'scored', earned: 100 });
  });

  it('runs frozen Python slots at loop boundaries and persists only public trace frames', async () => {
    const release=assessmentRelease({releaseRef,items:[{itemId:'python',promptRef:releaseRef,slots:[{slotId:'code',schemaVersion:'v1',fields:[{path:'',kind:'structured'}]}],criteria:[{criterionId:'slots',inputs:[{slotId:'code',path:''}],evaluator:{id:'code-test-suite',version:'1'},maximum:3,source,missingEvidence:'insufficient-evidence',parameters:{language:'python',templateCode:'n = int(input())\ntotal = ①\nfor i in ②:\n    total += ③\nprint(total)',limits:{timeoutMs:2_000,memoryMb:128,maxOutputBytes:4096},cases:[{caseId:'empty',input:'0',expectedOutput:'0',weight:1},{caseId:'boundary',input:'2',expectedOutput:'3',weight:1},{caseId:'hidden',input:'13',expectedOutput:'91',weight:1,hidden:true},]}}],}]});
    const item = release.items[0]!, criterion = item.criteria[0]!;
    validateBankItem(item, release.releaseRef);
    const slotAnswers = { '①': '0', '②': 'range(1, n + 1)', '③': 'i' };
    const run = async (value: unknown) => {
      const submission = submitOne(release, { kind: 'structured', value });
      const outcome = await evaluateCodeSandboxCriterion(item, criterion, submission, input =>
        runCodeSandbox({ ...input, language: 'python', allowUnsafeProcessMode: true }));
      return assessmentResult({ releaseRef, submissionRef, outcomes: [outcome] }, release, submission).outcomes[0];
    };
    const first = await run({ slotAnswers });
    const next = await run({ slotAnswers });
    expect(first).toMatchObject({ state: 'scored', earned: 3, sandboxResult: { passedCount: 3 } });
    const frames = (outcome: typeof first) => outcome && (outcome.state === 'scored' || outcome.state === 'partial')
      ? Reflect.get(Object(outcome.sandboxResult), 'traceFrames') : undefined;
    expect(frames(first)).toEqual(frames(next));
    const observed = frames(first) as { caseId: string; line: number; event: string; variables: unknown }[];
    expect([...new Set(observed.map(frame => frame.caseId))]).toEqual(['empty', 'boundary']);
    expect(observed.filter(frame=>frame.caseId==='boundary'&&frame.line===4)).toEqual([{caseId:'boundary',line:4,event:'line',variables:{n:2,total:0,i:1}},{caseId:'boundary',line:4,event:'line',variables:{n:2,total:1,i:2}},]);
    expect(await run({ slotAnswers, templateCode: 'print(91)' })).toMatchObject({ state: 'scored', earned: 0 });
    expect(await run({ slotAnswers: { ...slotAnswers, '③': 'i = 3' } })).toMatchObject({ state: 'partial', sandboxResult: { verdict: 'unknown' } });
  });
});
