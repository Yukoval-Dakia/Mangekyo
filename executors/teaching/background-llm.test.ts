import { describe, expect, it } from 'vitest';
import { createSettingsUnderstandingTransport, proposeKnowledgeMaintenanceWithAgent, type BackgroundLlmTransport, type KnowledgeMaintenanceContext } from './background-llm.ts';
import { authorTextbookWithModel } from './textbook-author.ts';
import { authorQuestionsWithModel } from './question-author.ts';
import { gardenQuestionMetadataWithModel } from './question-meta-gardener.ts';
import { answersEquivalent, runIsolatedPythonCheck, verifyAuthoredQuestionDraft } from './question-verifier.ts';
import { TeachingError } from './provider.ts';
import { defaultStored as defaultProviderStored } from './provider-settings.ts';

const sampleContext: KnowledgeMaintenanceContext = {
  currentDate: '2026-11-24',
  concepts: [
    { id: 'concept-1', title: '一元二次方程判别式', summary: '旧摘要', masteryLevel: 'fragile', attemptCount: 3, errorStages: ['formula'] },
    { id: 'concept-2', title: '二次函数图像与零点', summary: null, masteryLevel: 'new', attemptCount: 1 },
  ],
  edges: [{ fromId: 'concept-1', toId: 'concept-2', kind: 'related_to' }],
  recentSignals: [{ id: 'sig-1', kind: 'attempt', title: '判别式错题', excerpt: '忘记检验 Δ >= 0' }],
};
const localProvider = { baseUrl: 'http://127.0.0.1:3425/v1', model: 'proxy/m1' };

describe('createSettingsUnderstandingTransport & proposeKnowledgeMaintenanceWithAgent', () => {
  it('enforces zero-cost loopback routes, caps reasoning_effort, and times out', async () => {
    expect(defaultProviderStored('http://host.docker.internal:3425/v1').providers[0]?.baseUrl).toBe('http://host.docker.internal:3425/v1');
    expect(() => defaultProviderStored('http://example.com/v1')).toThrow(/HTTPS/);
    const maySend = () => true;
    for (const provider of [{ baseUrl: '   ', apiKey: '' }, { baseUrl: 'https://api.anthropic.com', protocol: 'anthropic' as const, model: 'claude-haiku-4-5', apiKey: 'sk-test' }, { baseUrl: 'https://api.openai.com/v1', model: 'proxy/model-a' }, { baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'sk-local-paid' }]) {
      const t = createSettingsUnderstandingTransport(() => provider, { maySend });
      expect(t).toMatchObject({ route: 'settings:active', cost: 0, maySend });
      await expect(t.sample({ instructions: 'sys', input: '{}', providerEffectId: 'eff-1' })).rejects.toMatchObject({ name: 'TeachingError', code: 'provider_unavailable' });
    }
    const seen: { endpoint: string; body: Record<string, unknown>; apiKey: string | undefined; id: string }[] = [];
    const mockTransport: BackgroundLlmTransport = async (endpoint, body, apiKey, id) => { seen.push({ endpoint, body: JSON.parse(body), apiKey, id }); return { model: 'proxy/model-a', content: '{"entries":[]}' }; };
    expect(await createSettingsUnderstandingTransport(() => ({ baseUrl: 'http://127.0.0.1:3425/v1', model: 'proxy/model-a', reasoningEffort: 'high' }), { transport: mockTransport }).sample({ instructions: 'extract', input: '{"k":1}', providerEffectId: 'eff:42' })).toBe('{"entries":[]}');
    expect(seen[0]).toMatchObject({ endpoint: 'http://127.0.0.1:3425/v1/chat/completions', apiKey: undefined, id: 'eff:42', body: { reasoning_effort: 'low' } });
    await createSettingsUnderstandingTransport(() => ({ baseUrl: 'http://localhost:8080', protocol: 'anthropic', model: 'claude-haiku-4-5', reasoningEffort: 'default' }), { transport: mockTransport }).sample({ instructions: 'extract', input: '{}', providerEffectId: 'eff:43' });
    expect(seen[1]!.endpoint).toBe('http://localhost:8080/v1/messages');
    expect(seen[1]!.body).not.toHaveProperty('reasoning_effort');
    await expect(createSettingsUnderstandingTransport(() => ({ baseUrl: 'http://127.0.0.1:3425/v1' }), { timeoutMs: 60, transport: () => new Promise(() => {}) }).sample({ instructions: 'x', input: 'y', providerEffectId: 'eff:slow' })).rejects.toThrow(TeachingError);
  });

  it('tolerates LaTeX escapes, strips invalid maintenance suggestions, and forces shouldAct false when empty', async () => {
    const rawJson = `{"shouldAct":true,"rationale":"判别式 \\Delta = b^2 - 4ac 与零点存在明确前置关系","suggestedEdges":[{"fromId":"concept-1","toId":"concept-2","kind":"prereq_of","rationale":"需先掌握 \\Delta 判定"},{"fromId":"concept-1","toId":"concept-2","kind":"related_to","rationale":"重复已有边"},{"fromId":"concept-1","toId":"concept-1","kind":"prereq_of","rationale":"自环应过滤"},{"fromId":"concept-1","toId":"ghost-999","kind":"prereq_of","rationale":"幻觉节点"}],"suggestedSummaryUpdates":[{"conceptId":"concept-1","summary":"应收敛忽略","rationale":"未消费"}],"suggestedPrepNote":{"title":"判别式专项复盘","focusConceptIds":["concept-1","ghost-999","concept-1"],"summary":"重点检查 \\Delta \\ge 0 与 \\sin x 等定义域边界","actionSteps":["默写求根公式并检验 \\Delta 符号"]}}`;
    const res = await proposeKnowledgeMaintenanceWithAgent(sampleContext, { provider: { ...localProvider, reasoningEffort: 'max' }, transport: async () => ({ model: 'proxy/m1', content: rawJson, usage: { prompt_tokens: 120, completion_tokens: 80 } }) });
    expect(res.proposal).toMatchObject({ shouldAct: true, suggestedEdges: [{ fromId: 'concept-1', toId: 'concept-2', kind: 'prereq_of', rationale: '需先掌握 \\Delta 判定' }], suggestedSummaryUpdates: [], suggestedPrepNote: { focusConceptIds: ['concept-1'] } });
    expect(res.usage.inputTokens).toBe(120);

    const empty = await proposeKnowledgeMaintenanceWithAgent(sampleContext, {
      provider: { baseUrl: localProvider.baseUrl },
      transport: async () => ({ content: JSON.stringify({ shouldAct: true, rationale: '仅含未消费摘要或幻觉节点', suggestedEdges: [{ fromId: 'ghost-1', toId: 'ghost-2', kind: 'prereq_of', rationale: 'bad' }], suggestedSummaryUpdates: [{ conceptId: 'concept-1', summary: 'x', rationale: 'y' }], suggestedPrepNote: { title: 'x', focusConceptIds: ['ghost-1'], summary: 'y', actionSteps: ['z'] } }) }),
    });
    expect(empty.proposal).toMatchObject({ shouldAct: false, suggestedEdges: [], suggestedSummaryUpdates: [] });
    expect(empty.proposal.suggestedPrepNote).toBeUndefined();
  });
});

describe('Wave Feature-1/2 authoring, gardening, and verifier regressions', () => {
  const artifact = { version: 1, id: 'duanjue', revision: 'r1', title: '文言断句', fallback: '选出正确断句位置', sections: [{ id: 'work', title: '断句', layout: 'stack', nodes: [{ kind: 'selection', id: 'breaks', label: '断句位置', layout: 'passage', items: [{ id: 'gap-1', label: '后' }, { id: 'gap-2', label: '门' }, { id: 'gap-3', label: '户' }], tail: '', selected: [] }, { kind: 'action', id: 'submit', label: '提交断句', inputs: ['breaks'], intent: 'submit' }] }] };
  const contracts = { response_schema: [{ slotId: 'breaks', schemaVersion: 'selection-v1', fields: [{ path: '', kind: 'structured' }] }], assessment_contract: [{ criterionId: 'breaks-match', inputs: [{ slotId: 'breaks', path: '' }], evaluator: { id: 'multi-scheme-best', version: '1' }, parameters: { schemes: [{ schemeId: 'canonical', weight: 1, answers: [{ kind: 'structured', value: { kind: 'breaks', ids: ['gap-1', 'gap-3'] } }] }] }, maximum: 1, missingEvidence: 'insufficient-evidence' }] };
  const pass = (output: object): BackgroundLlmTransport => async (_e, _b, _k, id) => ({ model: 'proxy/m1', content: JSON.stringify(id.startsWith('question-solve') ? { answer: '后、户之间断句' } : { questions: [output] }) });
  const base = { title: '文言断句', prompt: '为「其后门狗吠当户」选出正确断句位置', answer: '后、户之间断句', explanation: '据句意与对称判断。', rubric: ['位置正确'], hints: ['先看句意', '找主谓边界', '逐位核对'], difficulty: 'standard' };
  const transport = (draft: object, solves?: readonly [string, string]): BackgroundLlmTransport => async (_e, b, _k, id) => { if (id.startsWith('question-solve-')) expect(b).not.toMatch(/代入即可验证|先找已知量/); return { model: 'proxy/m1', content: JSON.stringify(id.startsWith('question-solve-1') && solves ? { answer: solves[0] } : id.startsWith('question-solve-2') && solves ? { answer: solves[1] } : draft) }; };

  it('keeps valid interaction with contracts after blind verification, rejects broken artifacts, and gardens metadata', async () => {
    const ok = await authorQuestionsWithModel({ topic: '文言断句' }, { mode: 'concept_gap', count: 1, format: 'interactive', provider: localProvider, transport: pass({ ...base, interaction: artifact, ...contracts }) });
    expect(ok.questions[0]).toMatchObject({ format: 'interactive', response_schema: contracts.response_schema, assessment_contract: contracts.assessment_contract, verification: { status: 'verified' } });
    const broken = { ...artifact, sections: artifact.sections.map(s => ({ ...s, nodes: s.nodes.filter(n => n.kind !== 'action') })) };
    await expect(authorQuestionsWithModel({ topic: '文言断句' }, { mode: 'concept_gap', count: 1, format: 'interactive', provider: localProvider, transport: pass({ ...base, interaction: broken, ...contracts }) })).rejects.toMatchObject({ code: 'model_failed', status: 502 });
    const mismatched = { response_schema: [{ slotId: 'ghost', schemaVersion: 'selection-v1', fields: [{ path: '', kind: 'structured' }] }], assessment_contract: [{ ...contracts.assessment_contract[0], inputs: [{ slotId: 'ghost', path: '' }] }] };
    await expect(authorQuestionsWithModel({ topic: '文言断句' }, { mode: 'concept_gap', count: 1, format: 'interactive', provider: localProvider, transport: pass({ ...base, interaction: artifact, ...mismatched }) })).rejects.toMatchObject({ code: 'model_failed', status: 502 });
    for (const parameters of [{ schemes: [{ schemeId: 's', answers: ['gap-1'] }] }, { schemes: [{ schemeId: 's', weight: 1.5, answers: [{ kind: 'structured', value: { kind: 'breaks', ids: ['gap-1'] } }] }] }, { schemes: [{ schemeId: 's', answers: [{ kind: 'text', value: 'a' }, { kind: 'text', value: 'b' }] }] }]) {
      await expect(authorQuestionsWithModel({ topic: '文言断句' }, { mode: 'concept_gap', count: 1, format: 'interactive', provider: localProvider, transport: pass({ ...base, interaction: artifact, response_schema: contracts.response_schema, assessment_contract: [{ ...contracts.assessment_contract[0], parameters }] }) })).rejects.toMatchObject({ code: 'model_failed', status: 502 });
    }
    const numCriterion = (expected: string) => [{ ...contracts.assessment_contract[0], evaluator: { id: 'numeric-equivalence', version: '1' }, parameters: { expected, tolerance: 0 } }];
    expect((await authorQuestionsWithModel({ topic: '分数' }, { mode: 'concept_gap', count: 1, format: 'interactive', provider: localProvider, transport: pass({ ...base, interaction: artifact, response_schema: contracts.response_schema, assessment_contract: numCriterion('1/2') }) })).questions[0]?.format).toBe('interactive');
    await expect(authorQuestionsWithModel({ topic: '分数' }, { mode: 'concept_gap', count: 1, format: 'interactive', provider: localProvider, transport: pass({ ...base, interaction: artifact, response_schema: contracts.response_schema, assessment_contract: numCriterion('not-a-number') }) })).rejects.toMatchObject({ code: 'model_failed', status: 502 });

    const output = { tags: [{ kind: 'target_skill', term: '一元一次方程', scope: '初中代数' }, { kind: 'discriminator', term: '常数项', scope: '一元一次方程', contrast: { change: '1改3', before: 'x=1', after: ['x=2', 'x=4'] } }, { kind: 'discriminator', term: '非法辨别', scope: '方程', contrast: { change: '1改1', before: 'x=1', after: ['x=2', 'x=2'] } }], hint_ladder: { l1: '先找等式两边', l2: '移项合并', l3: '把常数项移到右边后求解并回代检验', source_ref: 'question:q1' }, solutions: [{ method: '移项法', explanation: '移项后除以系数。', hints: ['先移常数'], source_ref: 'question:q1' }], estimatedMinutes: 4, rationale: '补齐目标技能与辨别标签' };
    const gardenT: BackgroundLlmTransport = async () => ({ model: 'proxy/m1', content: JSON.stringify(output) });
    const gardened = await gardenQuestionMetadataWithModel({ questionId: 'q1', prompt: '求 x+1=2 的解', answer: '1', conceptIds: ['c1'] }, { provider: localProvider, transport: gardenT });
    expect(gardened.draft).toMatchObject({ questionId: 'q1', tags: [{ kind: 'target_skill', term: '一元一次方程', scope: '初中代数', source_ref: 'question:q1' }, { kind: 'discriminator', term: '常数项', contrast: { after: ['x=2', 'x=4'] } }], estimatedMinutes: 4, hint_ladder: { l1: '先找等式两边' } });
    expect(gardened.draft.tags).toHaveLength(2);
    const locked = await gardenQuestionMetadataWithModel({ questionId: 'q1', prompt: '求 x+1=2 的解', lockedStickyFields: ['hint_ladder', 'solutions'] }, { provider: localProvider, transport: gardenT });
    expect([locked.draft.hint_ladder, locked.draft.solutions]).toEqual([undefined, []]);
    await expect(gardenQuestionMetadataWithModel({ questionId: 'q1', prompt: '求 x+1=2 的解' })).rejects.toMatchObject({ code: 'model_unavailable', status: 503 });
  });

  it('authors textbooks, gap questions, variants, maintenance suggestions, and multi-part suites with blind verification', async () => {
    const draft = { title: '判别式精讲', summary: '掌握判别与零点', tags: [], sections: [{ heading: '核心结论', kind: 'formula', body: '判别式决定实根数量', latex: '\\Delta=b^2-4ac', sourceIds: ['s1', 'ghost'] }, { heading: '错因辨析', kind: 'pitfall', body: '比较根的情况前先确认二次项系数', sourceIds: [] }], sourceIds: ['s1', 'ghost'] };
    for (const mode of ['full', 'cheatsheet'] as const) expect((await authorTextbookWithModel({ topic: '一元二次方程', stickingPoints: [{ kind: 'misconception', id: 'm1', title: '错因', excerpt: '漏检验', errorStage: 'formula', errorStageLabel: '公式', occurredAt: null }], existingTextbookPages: [{ id: 'p1', rev: 1, title: '旧页' }], sourceSnippets: [{ id: 's1', title: '笔记', excerpt: '判别式' }] }, { provider: localProvider, mode, transport: transport(draft) })).draft).toMatchObject({ mode, sourceIds: ['s1'], sections: [{ sourceIds: ['s1'] }, {}] });
    await expect(authorTextbookWithModel({ topic: '方程' })).rejects.toMatchObject({ code: 'model_unavailable', status: 503 });
    await expect(authorTextbookWithModel({ topic: '方程' }, { provider: localProvider, transport: async () => ({ content: '{}' }) })).rejects.toMatchObject({ code: 'model_failed', status: 502 });

    const qBase = { title: '新题', answer: '2', explanation: '代入即可验证', rubric: [], hints: ['先找已知量', '列方程', '完整求解'], difficulty: 'standard', conceptIds: ['c1', 'ghost'], sourceIds: ['q1', 'ghost'] };
    expect((await authorQuestionsWithModel({ topic: '方程', concept: { id: 'c1', title: '方程' }, sourceSnippets: [{ id: 'q1', title: '来源', excerpt: '例题' }] }, { mode: 'concept_gap', count: 1, provider: localProvider, transport: transport({ questions: [{ ...qBase, prompt: '一个数的二倍加一是五，求这个数', pythonCheck: '2*2 + 1 == 5' }] }, ['$\\mathrm{2}$', '4/2']) })).questions[0]).toMatchObject({ hints: ['先找已知量', '列方程', '完整求解'], conceptIds: ['c1'], sourceIds: ['q1'], verification: { status: 'verified', method: 'dual_solve_and_python', pythonChecked: true, pythonPassed: true } });
    const vCtx = { topic: '方程', sourceQuestion: { id: 'q1', prompt: '求方程 x+1=2 的解', learnerAnswer: '3', errorStage: 'calculation', conceptIds: ['c1'] }, concept: { id: 'c1', title: '方程' } };
    await expect(authorQuestionsWithModel(vCtx, { mode: 'mistake_variant', provider: localProvider, transport: transport({ questions: [{ ...qBase, prompt: vCtx.sourceQuestion.prompt }] }) })).rejects.toMatchObject({ code: 'model_failed' });
    await expect(authorQuestionsWithModel(vCtx, { mode: 'mistake_variant', provider: localProvider, transport: transport({ questions: [{ ...qBase, prompt: '新情境求方程', hints: ['这条方向提示已经超过二十五个字因此必须被清洗拒绝才行', '列式', '求解'] }] }) })).rejects.toMatchObject({ code: 'model_failed' });
    expect((await authorQuestionsWithModel(vCtx, { mode: 'mistake_variant', provider: localProvider, transport: transport({ questions: [{ ...qBase, prompt: '一个数加三是五，求这个数', variant: { relation: 'single_condition', preserved: ['未知数系数'], changed: ['常数项'] }, discriminator: { term: '常数项', scope: '一元一次方程', change: '1改3', before: 'x=1', after: ['x=2', 'x=4'] } }] }, ['2', '2']) })).questions[0]).toMatchObject({ prompt: '一个数加三是五，求这个数', sourceQuestionId: 'q1', variant: { spoilsNext: 'unknown' }, verification: { status: 'verified', method: 'dual_solve' } });

    expect((await proposeKnowledgeMaintenanceWithAgent({ ...sampleContext, textbookPages: [{ id: 'p1', title: '教材' }] }, { provider: localProvider, transport: transport({ shouldAct: true, rationale: '补充练习', suggestedTextbookUpdates: [{ pageId: 'p1', conceptIds: ['concept-1', 'ghost'], changeSummary: '补充错因', rationale: '针对错题' }, { pageId: 'ghost', changeSummary: '丢弃', rationale: '无效页' }], suggestedQuestions: [{ conceptId: 'concept-1', prompt: '判别实根数', answer: '看判别式', explanation: '比较与零', rationale: '补足缺口' }] }) })).proposal).toMatchObject({ shouldAct: true, suggestedTextbookUpdates: [{ pageId: 'p1', conceptIds: ['concept-1'] }], suggestedQuestions: [{ conceptId: 'concept-1' }] });

    const suite = { title: '组合题', prompt: '设 x=2', answer: '2 和 4', explanation: '分别代入', hints: ['观察条件', '代入', '分别计算'], parts: [{ label: '(1)', prompt: '求 x', answer: '2' }, { label: '(2)', prompt: '求 x²', answer: '4', hints: ['找出因子', '写成乘积', '2×2=4'], variant: { relation: 'numbers_only', preserved: ['平方模型'], changed: ['代入数字'], spoilsNext: 'latter' } }] };
    const checks: string[] = [], parentCheck = '2 + 2 == 4', partCheck = '2 ** 2 == 4';
    const runSuite = (answer: string[], parts = suite.parts, conflicting?: string) => authorQuestionsWithModel({ topic: '代入' }, {
      mode: 'concept_gap', provider: localProvider, pythonVerifier: async expr => (checks.push(expr), { ran: true, passed: expr !== conflicting }),
      transport: async (_e, b, _k, id) => { if (id.startsWith('question-solve')) expect(JSON.stringify(b)).toContain('求 x²'); return { model: 'proxy/m1', content: JSON.stringify(id.startsWith('question-solve') ? { answer } : { questions: [{ ...suite, pythonCheck: parentCheck, parts: parts.map((p, i) => i === 1 ? { ...p, pythonCheck: partCheck } : p) }] }) }; },
    });
    expect((await runSuite(['2', '4'])).questions[0]).toMatchObject({ parts: suite.parts, verification: { status: 'verified', method: 'dual_solve_and_python', pythonPassed: true } });
    expect(checks).toEqual([parentCheck, partCheck]);
    for (const check of checks.slice()) await expect(runSuite(['2', '4'], suite.parts, check)).rejects.toMatchObject({ code: 'model_failed' });
    await expect(runSuite(['2', '5'])).rejects.toMatchObject({ code: 'model_failed' });
    await expect(runSuite(['2', '4'], [])).rejects.toMatchObject({ code: 'model_failed' });
  });

  it('enforces AST sandbox security, numeric equivalence, verification conflicts, and stream usage/NaN timeout', async () => {
    for (const bad of ["__import__('os').system('id')", '(lambda x: x)(1)', '(1).__class__', "fractions.sys.modules['os'].popen('id').read()", "fractions.sys.modules['builtins'].eval('1')", 'Fraction.__init__.__globals__', 'Fraction(1,2).bit_length', '2 ** 10000000', "'a' * 10000000", '1 << 10000000', 'pow(2, 1001)', 'factorial(5000)', '[x for x in range(2000)]']) expect(await runIsolatedPythonCheck(bad)).toMatchObject({ ran: false });
    for (const [expr, passed] of [['2*2 + 1 == 5', true], ['1 == 2', false], ['float("nan")', false], ['2 ** 100 == 1267650600228229401496703205376', true], ['Fraction(1,3) + Fraction(1,6) == Fraction(1,2)', true], ['42', false], ["'false'", false]] as const) expect(await runIsolatedPythonCheck(expr)).toEqual({ ran: true, passed });
    for (const [a, b, eq] of [['$\\left(\\frac{1}{2}\\right)$', '0.5', true], ['1.6e-19', '0', false], ['0.001', '0', false], ['1/2', '0.5', true], ['1/3', '0.333333', true], ['0', '0', true]] as const) expect(answersEquivalent(a, b)).toBe(eq);

    const ctx = { topic: '方程', concept: { id: 'c1', title: '方程' } }, q = { title: '题', prompt: '求 x+1=3', answer: '2', explanation: '代入即可验证', hints: ['先找已知量', '相减', 'x=2'], conceptIds: ['c1'] };
    await expect(authorQuestionsWithModel(ctx, { mode: 'concept_gap', provider: localProvider, transport: transport({ questions: [q] }, ['2', '3']) })).rejects.toMatchObject({ code: 'model_failed' });
    await expect(authorQuestionsWithModel(ctx, { mode: 'concept_gap', provider: localProvider, transport: transport({ questions: [{ ...q, pythonCheck: '2 + 2 == 5' }] }, ['2', '2']) })).rejects.toMatchObject({ code: 'model_failed' });
    await expect(authorQuestionsWithModel(ctx, { mode: 'concept_gap', provider: localProvider, transport: transport({ questions: [q] }) })).rejects.toMatchObject({ code: 'model_failed' });
    const unv = (await authorQuestionsWithModel(ctx, { mode: 'concept_gap', provider: localProvider, verify: false, transport: transport({ questions: [{ ...q, variant: { relation: 'single_condition', preserved: ['a'], changed: ['a'] }, discriminator: { term: 't', scope: 's', change: 'c', before: 'b', after: ['x', 'x'] } }] }) })).questions[0];
    expect([unv?.variant, unv?.discriminator, unv?.verification]).toEqual([undefined, undefined, { status: 'unverified', method: 'none', solverAnswers: [], pythonChecked: false }]);

    const failing: BackgroundLlmTransport = async (_e, _b, _k, id) => ({ model: 'proxy/m1', content: JSON.stringify(id.startsWith('question-solve') ? { answer: '   ' } : { questions: [{ ...q, pythonCheck: '1 + 1 == 2' }] }) });
    await expect(authorQuestionsWithModel(ctx, { mode: 'concept_gap', provider: localProvider, transport: failing })).rejects.toMatchObject({ code: 'model_failed', status: 502 });
    expect(await verifyAuthoredQuestionDraft({ title: q.title, prompt: q.prompt, answer: q.answer, pythonCheck: '1 + 1 == 2' }, { provider: localProvider, transport: failing })).toMatchObject({ status: 'unverified', method: 'python_only', pythonChecked: true, pythonPassed: true });
    const unavailable: BackgroundLlmTransport = async () => ({ rejectedHttpStatus: 503 });
    await expect(verifyAuthoredQuestionDraft({ title: q.title, prompt: q.prompt, answer: q.answer }, { provider: localProvider, transport: unavailable })).rejects.toMatchObject({ name: 'TeachingError', code: 'provider_unavailable' });
    await expect(authorQuestionsWithModel(ctx, { mode: 'concept_gap', provider: localProvider, transport: unavailable })).rejects.toMatchObject({ code: 'model_unavailable', status: 503 });

    const seen: Record<string, unknown>[] = [];
    expect(await createSettingsUnderstandingTransport(() => localProvider, { transport: async (_e, b) => (seen.push(JSON.parse(b)), { model: 'proxy/m1', content: '{"k":1}' }), timeoutMs: Number.NaN }).sample({ instructions: 'sys', input: '{}', providerEffectId: 'eff-9' })).toBe('{"k":1}');
    expect(seen[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });
});
