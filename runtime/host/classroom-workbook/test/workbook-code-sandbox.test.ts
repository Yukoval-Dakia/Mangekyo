import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { runCodeSandbox } from '@mangekyo/executor-code-sandbox';
import { assessmentRelease, assessmentResult, assessmentSubmission } from '@mangekyo/module-activity/views/assessment-values';
import { validateBankItem } from '@mangekyo/module-activity/views/question-assessment';
import { workbookAssessmentValue, workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import type { CodeSandboxProjection } from '@mangekyo/module-content/views/code-sandbox-contract';
import { evaluateCodeSandboxCriterion } from '../workbook-code-sandbox.ts';

const ref = (suffix: number, rev = 1) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: rev as Revision });
const releaseRef = ref(10);
const submissionRef = ref(11);
const source = { kind: 'product-rubric' as const, ref: ref(12), path: '/rubric' };

function submitOne(release: ReturnType<typeof assessmentRelease>, value: unknown) {
  const [item] = release.items;
  const slot = item?.slots[0];
  return assessmentSubmission({ releaseRef: release.releaseRef, submissionRef, answers: [{
    itemId: item?.itemId, slotId: slot?.slotId, schemaVersion: slot?.schemaVersion, path: '', value,
  }] }, release);
}


describe('workbook code sandbox host execution', () => {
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
