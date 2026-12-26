import { tempRepoFixture } from '../fixtures/temp-repo.mjs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { flashRoute, reviewSourcesCovered, solveLive } from './solvers.mjs';
import { collect, gradeRow, inputDigest, loadCases, suiteMetrics } from './run.mjs';
import { evaluateGates } from './report.mjs';
import { adaptiveSummary, compareStudio, studioSummary } from './agent-report.mjs';
import { reviewDocument } from './review-document.mjs';
import { checkFunction, checkWitness } from './flash-claims.mjs';
import { graders } from './scorers.mjs';
import { compileAssessmentMathExpr } from '../../packages/presentation-runtime/math-expr.ts';

it('核对保留输入、反例有效域及边注预测，拒绝未声明运算', () => {
  const { expected } = loadCases('claims').find(r => r.id === 'both-b');
  const check = formula => checkFunction({ formula }, expected, compileAssessmentMathExpr);
  const response = { example: { f: 3, x: 8, y: 2 }, actual: 18, note: 24 };
  expect([
    ['f*(x-y)', 'f*x', 'sqrt(f*f)*(x-y)', 'f*(x-y)^1'].map(check),
    checkWitness(response, expected), checkWitness({ ...response, note: 18 }, expected),
    checkWitness({ example: { f: 3, x: 8, y: 9 }, actual: -3, note: 24 }, expected),
  ]).toEqual([[true, false, false, false], true, false, false]);
});

it('projects only visible answers into inert offline review data', () => {
  const text = '</script> $& <img> "quoted"';
  const observed = { text, reasoningContent: 'PRIVATE' };
  const rows = new Map([['a', { id: 'a', input: { prompt: 'A' }, expected: {}, observed }]]);
  const html = reviewDocument({ after: {} }, rows, rows, new Map());
  const { rows: records } = JSON.parse(html.match(/id="data">([^<]+)<\/script>/)[1]);
  expect([records[0].before.answer, JSON.stringify(records).includes('PRIVATE')]).toEqual([text, false]);
});

it('counts receipts once, separates identical case names across lanes and surfaces missing traffic', () => {
  const usage = { prompt_tokens: 4, cache_total_input_tokens: 11, cache_read_input_tokens: 7, completion_tokens: 2 };
  const receipts = [{ usage, reported: 'group/flash' }];
  const a = { lane: 'memory', id: 'correct', pass: true, checks: { ok: true }, receipts };
  const result = studioSummary([a, { ...a, lane: 'interactions', receipts: [] }]);
  const mixed = studioSummary([
    { ...a, receipts: [...a.receipts, { reported: 'group/flash', usage: { inputTokens: 2, outputTokens: 1 } }] },
  ]);
  expect([
    result, result.firstRequests.cacheFraction, mixed.followUps, mixed.teaching.cacheFraction,
    result.missing.includes('memory/remember'), result.failures[0].failed,
  ]).toMatchObject([
    { passed: 1, teaching: { inputs: 11, cached: 7, outputs: 2 } }, 7 / 11,
    { inputs: 2, cached: null }, null, true, ['missing_receipt'],
  ]);
  expect(() => studioSummary([a, a])).toThrow('不得重复');
});

it('keeps blocked sends, missing model evidence and absent capabilities separate from paired gains', () => {
  const model = 'group/flash';
  const sample = { lane: 'diagnostics', id: 'same-operation', pass: true,
    receipts: [{ reported: model }], checks: { responded: true } };
  const quiet = { lane: 'agenda', id: 'dreaming-empty', sent: [], pass: true,
    checks: { quiet: true, outcome: true, bounded: true } };
  const now = adaptiveSummary([sample, quiet]);
  const sent = [{ model, schemas: { ask_learner: 42 }, contrastsOffered: false }];
  const before = adaptiveSummary([{ ...sample, pass: false, sent }]);
  const bad = adaptiveSummary([{ ...sample, receipts: [] }, { ...quiet, sent: [{ model }] }]);
  expect([
    now.passed, before.failures[0].status, compareStudio(before, now).improved,
    compareStudio(adaptiveSummary([{ ...sample, pass: false }]), now).improved,
    bad.failures.map(x => x.failed),
  ]).toEqual([2, 'unavailable', [], ['diagnostics/same-operation'], [['missing_receipt'], ['unexpected_traffic']]]);
  expect(() => adaptiveSummary([sample, sample])).toThrow('不得重复');
});

it('does not award silence, formatting tricks, missing criteria or evidence from the wrong answer', () => {
  const [first, opposite] = loadCases('evidence'), grade = data => gradeRow(first, { text: JSON.stringify(data) });
  const fenced = { text: '```json\n' + JSON.stringify(first.expected) + '\n```' };
  const hint = { graders: ['no_spoiler'], expected: { forbiddenLeaks: ['x=3/5'] } };
  const mark = loadCases('calibration')[0];
  const dimensions = mark.expected.dimensions.map(d => ({ ...d, level: 'L3', quotes: [mark.expected.studentAnswer] }));
  const output = { verdict: 'correct', dimensions, totalScore: 10, feedback: 'ok', marking: dimensions };
  expect([
    grade(first.expected).pass, grade({ ...first.expected, state: opposite.expected.state }).results.evidence_decision,
    grade({ ...first.expected, quote: opposite.expected.quote }).results.evidence_source,
    gradeRow(first, fenced).results, gradeRow(hint, { text: ' ' }).pass,
    gradeRow(hint, { text: String.raw`$x=\frac{3}{5}$` }).pass, gradeRow(hint, { text: 'x = ?' }).pass,
    gradeRow(mark, output).pass,
  ]).toEqual([
    true, false, false, { evidence_decision: true, evidence_source: true, evidence_json: false },
    false, false, true, true,
  ]);
  const badDims = [
    [], [dimensions[1]], [dimensions[0], dimensions[0]],
    [{ ...dimensions[0], quotes: ['∅'] }, dimensions[1]],
  ];
  for (const bad of badDims) expect(gradeRow(mark, { ...output, dimensions: bad }).pass).toBe(false);
});

it('keeps missing runs and repeated sides from inflating a paired metric, even across epochs', () => {
  const [a, b] = loadCases('contrast').map(c => ({ ...c, pass: true, epoch: 1 }));
  const passed = rows => evaluateGates(suiteMetrics(rows))[0].pass;
  expect([[a, b], [a, a], [a, { ...b, epoch: 2 }], [a, { ...b, error: 'unavailable' }]].map(passed))
    .toEqual([true, false, false, false]);
});

it.each([
  ['valid observation', {}, undefined],
  ['different route', { reportedModel: 'other' }, 'wrong_route'],
  ['different input', { inputDigest: 'stale' }, 'input_changed'],
  ['duplicate observation', {}, 'duplicate'],
])('rescores a %s', (label, override, error) => {
  const [sample] = loadCases('contrast');
  const model = 'group/flash';
  const entry = JSON.stringify({
    id: sample.id, suite: sample.suite, observed: { text: '?' }, inputDigest: inputDigest(sample),
    requestedModel: model, reportedModel: model, ...override,
  });
  const records = error === 'duplicate' ? [entry, entry] : [entry];
  return tempRepoFixture('eval-')({ 'records.jsonl': records.join('\n') }, async root => {
    const observations = join(root, 'records.jsonl');
    const result = collect([sample], { mode: 'rescore', observations, epochs: 1, parallel: 1 }, {});
    if (error === 'duplicate') await expect(result).rejects.toThrow(`${sample.suite}/${sample.id}/1`);
    else expect(await result, label).toMatchObject([{ pass: !error, error }]);
  });
});

it('distinguishes source coverage from a grounded blocker on the same manuscript', async ({ onTestFinished }) => {
  const row = loadCases('manuscript').find(r => r.expected.verdict === 'rework'), [source] = row.input.sources;
  const checked = [{ id: source.id, quote: source.excerpt }], fetch = vi.spyOn(globalThis, 'fetch');
  onTestFinished(() => fetch.mockRestore());
  for (const [checkedSources, pass] of [
    [checked, true], [[], false],
    [[{ id: source.id, quote: 'unrelated' }], false], [[{ id: 'another', quote: source.excerpt }], false],
  ]) {
    const content = JSON.stringify({
      verdict: 'rework', summary: 'mismatch', checkedSources,
      findings: [{ severity: 'blocker', category: 'factual', detail: 'mismatch',
        evidenceQuote: row.expected.location }],
    });
    fetch.mockImplementation(async () => Response.json({
      model: flashRoute.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }));
    const { observed } = await solveLive({ suite: row.suite, input: row.input }, { profile: flashRoute });
    expect(gradeRow(row, observed).pass).toBe(pass);
  }
  expect([
    reviewSourcesCovered({}, [source, { ...source, id: 'another' }], checked),
    reviewSourcesCovered({ sourcesCovered: false }, [source], checked),
    reviewSourcesCovered({ sourcesCovered: true }, [source], []),
  ]).toEqual([false, false, true]);
});

it('catches leaked raw MKX layout tags while allowing prose Sym/SymVal in mkx_judgment', () => {
  const restraint = { shouldEmitMkx: false };
  for (const leaked of [
    '<Card title="欧姆定律">I=U/R</Card>',
    '<Fold summary="展开">推导</Fold>',
    '<Formula expr="s=3v"/>',
    '<Tabs><Tab value="a">1</Tab></Tabs>',
    '<Callout>提示</Callout>',
  ]) {
    expect(graders.mkx_judgment({ text: leaked }, restraint).pass, leaked).toBe(false);
  }
  const prose = '纯文允许 <Sym id="v">速度</Sym> 与 <SymVal id="v" fallback="2"/>。';
  expect(graders.mkx_judgment({ text: prose }, restraint).pass).toBe(true);
});
