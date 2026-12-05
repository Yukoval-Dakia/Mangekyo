import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { saveLearnerSettings } from '../../host-core/settings.ts';
import { w5RoutePack } from '../../classroom-workbook/routes.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { acknowledgeStartedWork, readWork, relayPending, type WorkRef } from '../../../kernel/src/work/index.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../../classroom-workbook/workbook-assessment.ts';
import { expect } from 'vitest';
import { factId, type FactId, type Revision } from '../../../kernel/src/declarations/ids.ts';
import { intakeQuestionId } from '../../../modules/content/intake-question-bank.ts';
import { stableId, studioLearner } from '../../host-core/identity.ts';
import { intakeWriteTargets } from '../../host-core/intake.ts';
import { openIqdb } from '../../knowledge/iqdb.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from './modules.ts';
import { jsonBody, startMockServer, startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { readVerificationContext, readyVerification, seedVerification } from './fixtures/question-verification.ts';
import { questionAssessmentContract, studioPgTest } from './fixtures/studio-pg.ts';

type CompoundRow = {
  id: string; rev: number; teachingAuthorized: boolean; status: string;
  compound: { key: string; partCount: number; practiceRefs: readonly { id: string; rev: number }[]; readyCount: number } | null;
  structure: { parts: readonly { id: string; label: string; order: number; prompt: string }[]; summary: string } | null;
};

for (const consent of [false, true]) studioPgTest(`grades frozen reading subquestions with consent=${consent}`, async db => {
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const { send } = studioTestCommands(db, [activity!, capture!, content!], 'man17-compound', 'storage', {
    hooks: createStudioCommandHooks(), crossModuleWrites: intakeWriteTargets,
  });
  const materialId = factId(stableId('man17-material')), intakeId = factId(stableId('intake-document', materialId));
  // 鲁迅《野草·秋夜》前八段，https://www.marxists.org/chinese/reference-books/luxun/05/013.htm
  const passage = `在我的后园，可以看见墙外有两株树，一株是枣树，还有一株也是枣树。
这上面的夜的天空，奇怪而高，我生平没有见过这样的奇怪而高的天空。他仿佛要离开人间而去，使人们仰面不再看见。然而现在却非常之蓝，闪闪地䀹着几十个星星的眼，冷眼。他的口角上现出微笑，似乎自以为大有深意，而将繁霜洒在我的园里的野花草上。
我不知道那些花草真叫什么名字，人们叫他们什么名字。我记得有一种开过极细小的粉红花，现在还开着，但是更极细小了，她在冷的夜气中，瑟缩地做梦，梦见春的到来，梦见秋的到来，梦见瘦的诗人将眼泪擦在她最末的花瓣上，告诉她秋虽然来，冬虽然来，而此后接着还是春，胡蝶乱飞，蜜蜂都唱起春词来了。她于是一笑，虽然颜色冻得红惨惨地，仍然瑟缩着。
枣树，他们简直落尽了叶子。先前，还有一两个孩子来打他们别人打剩的枣子，现在是一个也不剩了，连叶子也落尽了，他知道小粉红花的梦，秋后要有春；他也知道落叶的梦，春后还是秋。他简直落尽叶子，单剩干子，然而脱了当初满树是果实和叶子时候的弧形，欠伸得很舒服。但是，有几枝还低亚着，护定他从打枣的竿梢所得的皮伤，而最直最长的几枝，却已默默地铁似的直刺着奇怪而高的天空，使天空闪闪地鬼䀹眼；直刺着天空中圆满的月亮，使月亮窘得发白。
鬼䀹眼的天空越加非常之蓝，不安了，仿佛想离去人间，避开枣树，只将月亮剩下。然而月亮也暗暗地躲到东边去了。而一无所有的干子，却仍然默默地铁似的直刺着奇怪而高的天空，一意要制他的死命，不管他各式各样地䀹着许多蛊惑的眼睛。
哇的一声，夜游的恶鸟飞过了。
我忽而听到夜半的笑声，吃吃地，似乎不愿意惊动睡着的人，然而四围的空气都应和着笑。夜半，没有别的人，我即刻听出这声音就在我嘴里，我也即刻被这笑声所驱逐，回进自己的房。灯火的带子也即刻被我旋高了。
后窗的玻璃上丁丁地响，还有许多小飞虫乱撞。不多久，几个进来了，许是从窗纸的破孔进来的。他们一进来，又在玻璃的灯罩上撞得丁丁地响。一个从上面撞进去了，他于是遇到火，而且我以为这火是真的。两三个却休息在灯的纸罩上喘气。那罩是昨晚新换的罩，雪白的纸，折出波浪纹的叠痕，一角还画出一枝猩红色的栀子。`;
  await send('activity.captureIntake', 'capture', { materialId, intakeId, title: '现代文阅读', original: { name: 'a.txt', mediaType: 'text/plain', size: 4, sha256: 'a'.repeat(64) },
    extraction: { status: 'ok', method: 'utf8', text: passage, error: null, warnings: [], pages: null, truncated: false, characterCount: passage.length } });
  const parts = [
    { partId: 'a', label: '(1)', prompt: '文中写了几株树？' },
    { partId: 'b', label: '(2)', prompt: '两株树都是什么树？' },
    { partId: 'c', label: '(3)', prompt: '赏析画线句。' },
  ];
  await send('content.confirmIntakeQuestions', 'confirm', { confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage', linkConcepts: true,
    items: [{ draftId: 'suite', title: '秋夜', stem: '阅读下面的文字，完成 1～3 题。', parts, sharedMaterial: { title: '鲁迅《秋夜》', text: passage }, conceptTags: ['意象'] }] });
  const parentId = await intakeQuestionId(materialId, 'suite');
  const [first, second, third] = await Promise.all(['a', 'b', 'c'].map(part => intakeQuestionId(materialId, 'suite', part)));
  const children = [first!, second!, third!];
  const paragraph = passage.split('\n')[0]!;
  const rubric = '指出反复并准确引用两个分句。';
  const constraint = { criterionRef: { form: { paragraphId: 'p1', charSpan: [paragraph.indexOf('一株是'), paragraph.length - 1] } },
    paragraphs: { p1: paragraph } };
  const textQuestion = questionAssessmentContract('两株');
  const subjective = { ...textQuestion, assessment_contract: [{ ...textQuestion.assessment_contract[0]!,
    maximum: 2, evaluator: { id: 'workbook-text-rubric', version: '1' }, parameters: { rubric, routeId: 'reading-v1', ...constraint } }] };
  for (const id of children) await send('content.correctQuestion', `contract-${id}`, {
    id, expectedRev: 1, patch: id === third ? subjective : questionAssessmentContract(id === first ? '两株' : '枣树'),
  });
  const calls: string[] = [];
  const assessment = openWorkbookAssessment(db, { resolveAssessmentRoute: async routeId => ({
    id: routeId, reserve: async () => true, score: async input => {
      calls.push(input.answer);
      expect(input).toMatchObject({ rubric, ...constraint, maximum: 2 });
      expect(input.prompt).toContain(paragraph);
      return { state: 'scored', earned: 1, feedback: '指出了反复，尚缺两个分句的准确引用。', quote: '反复', reportedModel: 'test-reading',
        materialEvidence: [{ ...constraint.criterionRef.form, criterionRef: 'form', materialQuote: '一株是枣树', quote: '反复' }] };
    },
  }) });
  const wb = openWorkbook(db, activity!, { assessment });
  const iqdb = openIqdb(db, false, wb.issueBank, content!, createStudioCommandHooks(), activity!, capture!);
  for (const id of children) {
    const granted = await iqdb.setTeaching(id, { requestId: `grant-${id}`, expectedRev: 2, allowed: true, includeSourceMaterial: true });
    expect(granted).toMatchObject({ teachingAuthorized: true, sourceMaterialAuthorized: true });
  }
  await send('content.correctQuestion', 'remove-explicit-material', { id: second!, expectedRev: 4, patch: { shared_materials: [] } });
  const currentRev = (id: FactId) => db.snapshot({ learner: studioLearner }, async tx =>
    (await tx.query<{ rev: number }>('SELECT current_rev AS rev FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, id])).rows[0]!.rev as Revision);
  for (const id of children) {
    const epoch = await studioFactEpoch(db)(id);
    const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
    const ref = { id, rev: await currentRev(id), accessEpoch: epoch, recheck };
    await seedVerification(db, studioLearner, ref, tick, 'content/question-verification', readyVerification(ref, id === third ? rubric : id === first ? '两株' : '枣树'), true);
  }

  const endpoint = async (id: FactId) => ({ id, rev: await currentRev(id), accessEpoch: await studioFactEpoch(db)(id) });
  const child = await endpoint(second!), root = await endpoint(parentId);
  await send('content.createKnowledgeEdge', 'link-reading', { id: stableId('reading-edge', second!), purpose: 'teaching',
    edge: { kind: 'part_of', from: { kind: 'question', sourceUse: child }, to: { kind: 'question', sourceUse: root },
      scope: 'question-part:2', sourceUses: [child, root, await endpoint(first!)] } });
  const capturePapers = openCapturePapers(db, capture!, activity!, createStudioCommandHooks());
  const { origin, close } = await startStudioHttp(db, { iqdb, capturePapers, workbook: wb, routePacks: [w5RoutePack(db)] });
  const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
  try {
    const listed = await api('GET', '/api/iqdb/questions');
    expect(listed.status).toBe(200);
    const rows = listed.body.questions as CompoundRow[];
    const compound = rows.find(row => row.id === parentId);
    expect(compound).toMatchObject({ teachingAuthorized: true, compound: { partCount: 3, readyCount: 3, practiceRefs: children.map(id => ({ id, rev: id === second ? 5 : 4 })) } });
    expect(compound!.structure?.parts.map(part => [part.order, part.label, part.prompt])).toEqual([
      [1, '(1)', '(1) 文中写了几株树？'], [2, '(2)', '(2) 两株树都是什么树？'], [3, '(3)', '(3) 赏析画线句。'],
    ]);
    expect(compound!.structure?.summary).toContain('两株树');
    expect(rows.map(row => row.id)).not.toContain(first);
    expect(rows.map(row => row.id)).not.toContain(second);
    expect(rows.map(row => row.id)).not.toContain(third);

    const proposal = await api('POST', '/api/iqdb/proposals', { requestId: 'man17-proposal', need: '秋夜', durationMinutes: 10, coverage: [], questionRefs: compound!.compound!.practiceRefs });
    expect(proposal.status).toBe(201);
    expect(proposal.body).toMatchObject({ next: 'issue', questionRefs: children.map(id => ({ id, rev: id === second ? 5 : 4 })) });

    const issued = await api('POST', '/api/iqdb/papers', { requestId: 'man17-paper', proposalId: (proposal.body as { proposalId: string }).proposalId });
    expect(issued.status).toBe(201);
    const paperId = factId(String((issued.body as { id: string }).id));
    const print = () => fetch(`${origin}/api/papers/export-pdf`, { method: 'POST', ...jsonBody({ paperId }) });
    const printed = await print();
    expect(printed.ok).toBe(true);
    expect(Buffer.from(await printed.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
    const sheet = await api('GET', `/api/papers/${paperId}`);
    expect(sheet.status).toBe(200);
    const questions = sheet.body.questions as readonly { id: string; kind: string; sourceQuestionRef: { id: string }; sharedMaterials: readonly { pieces: readonly { text: string }[] }[] }[];
    expect(questions.map(question => question.sourceQuestionRef.id)).toEqual(children);
    expect(questions.every(question => question.kind === 'bank')).toBe(true);
    expect(questions[0]!.sharedMaterials[0]!.pieces.map(piece => piece.text).join('')).toContain('两株树');

    const items = questions.map(question => question.id);
    const permit = await api('POST', `/api/papers/${paperId}/presentation`, { kind: 'question', paper: { id: paperId, rev: 1 }, items, phase: 'permit' });
    expect(permit.status).toBe(200);
    await api('POST', `/api/papers/${paperId}/presentation`, { kind: 'question', paper: { id: paperId, rev: 1 }, items, phase: 'displayed', permit: (permit.body as { permit: string }).permit });
    expect(questions[1]?.sharedMaterials[0]).toMatchObject({ source: { id: parentId } });
    expect(questions[2]?.sharedMaterials[0]).toMatchObject({ source: { id: parentId } });
    expect(questions[2]).toMatchObject({ requiresAssessmentConsent: true });
    expect(JSON.stringify(questions)).not.toContain(rubric);
    const submit = await api('POST', `/api/papers/${paperId}/attempts`, {
      requestId: 'man17-attempt', answers: { q1: '两株', q2: '松树', q3: '这里运用了反复。' },
      assessmentConsent: consent ? ['q3'] : ['q1'],
    });
    expect(submit.status).toBe(200);
    const work: WorkRef[] = [];
    await relayPending(db, async (_, intent) => {
      const started = await acknowledgeStartedWork(db, intent);
      if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
    });
    expect(work).toHaveLength(1);
    await assessment.execute(work[0]!);
    const graded = await api('GET', `/api/papers/${paperId}`);
    expect(graded.body.attempts).toMatchObject([{ formalAssessment: { criteria: [
      { itemId: 'q1' }, { itemId: 'q2' }, consent ? { itemId: 'q3', materialAnchors: [
        { criterionRef: 'form', paragraphId: 'p1', quote: '反复', materialQuote: '一株是枣树', excerpt: '一株是枣树，还有一株也是枣树' },
      ] } : { itemId: 'q3' },
    ] }, feedback: [{ result: 'correct' }, { result: 'incorrect' }, { result: consent ? 'partial' : 'pending' }] }]);
    const revoke = async () => {
      await iqdb.setTeaching(third!, { requestId: 'man17-revoke', expectedRev: await currentRev(third!), allowed: false });
    };
    if (consent) {
      const config = openStudioTestConfig('mangekyo-appeal-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' }), prompts: { question: string; answer: string; rubric: string; appeal: unknown }[] = [];
      const provider = await startMockServer((req, res, raw) => {
        if (req.method === 'HEAD') { res.writeHead(404).end(); return; }
        const input = JSON.parse(JSON.parse(raw).messages.find((message: { role: string }) => message.role === 'user').content);
        prompts.push(input);
        const verdict = 'partial';
        const content = JSON.stringify({ verdict, checks: [{ criterion: '原卷要求', status: verdict, reference: '核过实际步骤', quote: input.answer, criterionRef: 'form', materialQuote: '一株是枣树', earned: 1, possible: 2 }] });
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({ model: 'appeal-fixture', choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      });
      try {
        await saveLearnerSettings(db, { baseUrl: `${provider.origin}/v1`, apiKey: 'fixture-key', model: 'appeal-fixture', protocol: 'openai' });
        const attempt = (graded.body.attempts as { id: string }[])[0]!;
        const path = `/api/papers/${paperId}/attempts/${attempt.id}/appeals`;
        const result = await api('POST', path, { requestId: 'appeal-reading', itemId: 'q3', reason: '请核查引用是否准确' });
        expect(result.body).toMatchObject({ status: 'resolved', priorAssessmentSnapshot: { source: 'formal', verdict: 'partial' } });
        expect(prompts[0]).toMatchObject({ ...constraint, answer: '这里运用了反复。' });
        await revoke();
        const revoked = await api('POST', `${path}/q3/reevaluate`, { requestId: 'appeal-revoked' });
        expect(revoked.body).toMatchObject({ status: 'pending' });
        expect(prompts).toHaveLength(1);
      } finally { await provider.close(); config.close(); }
    }
    if (!consent) await revoke();
    const after = (await iqdb.questions()).questions;
    expect(after.find(row => row.id === third)).toMatchObject({ teachingAuthorized: false, structure: null });
    expect(after.find(row => row.id === parentId)?.structure?.parts.map(part => part.id)).toEqual([first, second]);
    await iqdb.setTeaching(first!, { requestId: 'revoke-edge-source', expectedRev: await currentRev(first!), allowed: false });
    expect((await iqdb.questions()).questions.find(row => row.id === second)).toMatchObject({ status: 'restricted', partOf: null });
    expect((await print()).ok).toBe(false);
    expect(calls).toEqual(consent ? ['这里运用了反复。'] : []);
  } finally { await close(); }
});
