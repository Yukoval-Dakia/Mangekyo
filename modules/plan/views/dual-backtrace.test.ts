import { describe, expect, it } from 'vitest';
import { factId, type FactId, type Revision } from '@mangekyo/kernel';
import { foldArchetypeClusters } from '@mangekyo/module-content/views/archetype-folding';
import { ERROR_STAGE_META, ERROR_STAGE_ORDER } from '@mangekyo/module-learner/views/mastery';
import { buildDualBacktrace, type DualBacktraceAttemptInput } from './dual-backtrace.ts';

it('MAN-243 回溯采用权威短名，未知阶段不构成同错步依据', () => {
  const questionId = factId('01KFS4W3B00000000000000001');
  const attemptId = factId('01KFS4W3B00000000000000002');
  const backtrace = (errorStage: string, targetStage = errorStage) => buildDualBacktrace({
    target: { questionId, errorStage: targetStage },
    attempts: [{ attemptId, questionId, verdict: 'incorrect', helpExposure: 'none', errorStage }],
  }).similarMistakes[0]?.inference;
  for (const stage of ERROR_STAGE_ORDER) {
    expect(backtrace(stage)?.mechanismSummary).toContain(`「${ERROR_STAGE_META[stage].shortLabel}」`);
  }
  expect(backtrace('comprehension', 'reading')).toEqual(backtrace('reading'));
  expect(backtrace('unknown_slug')).toMatchObject({
    errorStage: null, matchBasis: ['same_question'], mechanismSummary: '基于同题匹配，历史曾出现相似失误',
  });
});

describe('Wave Feature-3 W3-B: archetype clustering & dual backtrace', () => {
  const id = (tail: string): FactId => factId(`01KFS4W3B000000000000000${tail}`);
  it('folds instance_of, transitive variant_of family, unique shared_concept and enforces revocation/purpose gates', () => {
    const q1 = id('01'), q2 = id('02'), q3 = id('03'), q4 = id('04'), q5 = id('05'), q6 = id('06'), q7 = id('07'), q8 = id('08'), qRet = id('09'), qRev = id('10'), qDeny = id('11'), a1 = id('21'), a2 = id('22'), aRev = id('23'), c1 = id('31'), cAmb = id('32'), p1 = id('41');
    const res = foldArchetypeClusters({ requiredPurpose: 'teaching', revokedIds: new Set([qRev, aRev]), archetypes: [{ id: a1, title: '斜面牛二母题', conceptIds: [c1, cAmb], purpose: ['teaching'] }, { id: a2, title: '静摩擦母题', conceptIds: [cAmb], purpose: ['all'] }, { id: aRev, title: '撤权母题', purpose: ['teaching'] }], questions: [{ id: q1, title: '原卷1', mastery: 'weak', sourcePaperId: p1, sourcePaperTitle: '期中卷', purpose: ['teaching'] }, { id: q2, title: '变式2', mastery: 'due', purpose: ['all'] }, { id: q3, title: '同族3', mastery: 'steady', purpose: ['teaching'] }, { id: q4, title: '同族4', mastery: 'weak', purpose: ['teaching'] }, { id: q5, title: '共享概念5', mastery: 'unknown', purpose: ['teaching'] }, { id: q6, title: '无母题A', mastery: 'weak', purpose: ['teaching'] }, { id: q7, title: '无母题B', mastery: 'steady', purpose: ['teaching'] }, { id: q8, title: '歧义单题', mastery: 'weak', conceptIds: [cAmb], purpose: ['teaching'] }, { id: qRet, title: '撤回', retracted: true, purpose: ['teaching'] }, { id: qRev, title: '撤权', purpose: ['teaching'] }, { id: qDeny, title: '用途不符', purpose: ['storage'] }], edges: [{ kind: 'instance_of', fromId: q1, toId: a1 }, { kind: 'variant_of', fromId: q1, toId: q2, familyId: 'f1', changed: ['倾角'] }, { kind: 'variant_of', fromId: q3, toId: q4, familyId: 'f1', changed: ['摩擦系数', '倾角'] }, { kind: 'targets_concept', fromId: q5, toId: c1 }, { kind: 'variant_of', fromId: q6, toId: q7, changed: ['初速度'] }, { kind: 'canonical_archetype', fromId: qRet, toId: a1 }, { kind: 'instance_of', fromId: q8, toId: aRev }] });
    expect(res.cards.map(c => [c.archetypeId, c.coveredQuestionCount, c.unmasteredCount, c.coverageLabel])).toEqual([[a1, 5, 4, '学透此母题覆盖 5 道原卷题'], [q6, 2, 1, '学透此母题覆盖 2 道原卷题']]);
    expect(res.cards[0]).toMatchObject({ coveredQuestionIds: [q1, q2, q3, q4, q5], variationDimensions: ['倾角', '摩擦系数'], coveredQuestions: expect.arrayContaining([expect.objectContaining({ id: q1, via: 'instance_of', sourcePaperId: p1 }), expect.objectContaining({ id: q4, via: 'variant_of' }), expect.objectContaining({ id: q5, via: 'shared_concept' })]) });
    expect([res.standaloneQuestionIds, foldArchetypeClusters({ includeSingletons: false, archetypes: [{ id: a1, title: '单题母题' }], questions: [{ id: q1, title: '仅一题' }], edges: [{ kind: 'instance_of', fromId: q1, toId: a1 }] })]).toEqual([[q8], { cards: [], standaloneQuestionIds: [q1] }]);
  });
  it('isolates similarMistakes vs unassisted independentSuccesses across chapters with revocation/purpose/empty honesty', () => {
    const qCur = id('51'), qVar = id('52'), qOld = id('53'), qOther = id('54'), qRev = id('55'), c1 = id('61'), a1 = id('62'), ch1 = id('71'), ch2 = id('72'), revAtt = id('89');
    const base = (n: string, extra: Partial<DualBacktraceAttemptInput>): DualBacktraceAttemptInput => ({ attemptId: id(n), attemptRev: 1 as Revision, questionId: qOld, verdict: 'correct', helpExposure: 'none', purpose: ['teaching'], ...extra });
    const out = buildDualBacktrace({ target: { questionId: qCur, errorStage: 'modeling', excludeAttemptId: id('80') }, requiredPurpose: 'teaching', revokedIds: new Set([revAtt, qRev]), edges: [{ kind: 'targets_concept', fromId: qCur, toId: c1 }, { kind: 'instance_of', fromId: qCur, toId: a1 }, { kind: 'variant_of', fromId: qCur, toId: qVar }, { kind: 'maps_to_chapter', fromId: qCur, toId: ch2 }, { kind: 'targets_concept', fromId: qOld, toId: c1 }, { kind: 'explains', fromId: ch1, toId: c1 }], attempts: [base('80', { questionId: qCur, verdict: 'incorrect', errorStage: 'modeling' }), base('81', { questionId: qOld, verdict: 'incorrect', errorStage: 'modeling', learnerQuote: '把重力方向画反了', submittedAt: '2026-11-20T08:00:00Z' }), base('82', { questionId: qVar, verdict: 'partial', errorStage: 'modeling', chapterId: ch2, submittedAt: '2026-11-25T08:00:00Z' }), base('83', { questionId: qOld, verdict: 'incorrect', errorStage: 'execution' }), base('84', { questionId: qOld, helpExposure: 'unexposed', questionTitle: '力学旧题', learnerAnswer: 'F=ma', submittedAt: '2026-11-22T08:00:00Z' }), base('85', { questionId: qVar, helpExposure: 'none', chapterId: ch2, submittedAt: '2026-11-24T08:00:00Z' }), base('86', { helpExposure: 'hint' }), base('87', { helpExposure: 'solution_seen' }), base('88', { helpExposure: 'unknown' }), base('90', { helpExposure: 'none', independent: false }), base('91', { questionId: qCur, helpExposure: 'none' }), base('89', { attemptId: revAtt }), base('92', { retracted: true }), base('93', { purpose: ['storage'] }), base('96', { questionId: qRev })] });
    expect([out.excludedRevokedCount, out.similarMistakes.map(m => [m.evidence.attemptId, m.evidence.provenance, m.inference.provenance, m.inference.crossChapter, m.evidence.chapterId]), out.independentSuccesses.map(s => [s.evidence.attemptId, s.evidence.helpExposure, s.inference.crossChapter])]).toEqual([4, [[id('81'), 'learner_evidence', 'system_inference', true, ch1], [id('82'), 'learner_evidence', 'system_inference', false, ch2]], [[id('84'), 'unexposed', true], [id('85'), 'none', false]]]);
    expect(buildDualBacktrace({ target: { questionId: qOther }, attempts: [base('94', { helpExposure: 'worked_example' }), base('95', { helpExposure: 'assisted' })] })).toMatchObject({ similarMistakes: [], independentSuccesses: [], excludedRevokedCount: 0 });
    const stageClue = buildDualBacktrace({
      target: { questionId: qCur, errorStage: 'modeling', chapterId: ch2 },
      edges: [{ kind: 'targets_concept', fromId: qCur, toId: c1 }, { kind: 'targets_concept', fromId: qOld, toId: c1 }],
      attempts: [
        base('97', { questionId: qOther, verdict: 'incorrect', errorStage: 'modeling', chapterId: ch1, submittedAt: '2026-11-28T08:00:00Z' }),
        base('98', { questionId: qOld, verdict: 'incorrect', errorStage: 'modeling', chapterId: ch2, submittedAt: '2026-11-20T08:00:00Z' }),
      ],
    });
    expect(stageClue.similarMistakes.map(m => [m.evidence.attemptId, m.inference.matchStrength])).toEqual([
      [id('98'), 'same_cause'],
      [id('97'), 'similar_clue'],
    ]);
    expect(stageClue.similarMistakes[1]?.inference.mechanismSummary).toContain('相似线索');
  });
  it('closes P0 #6/#8 and P1 regressions in dual-backtrace & archetype-folding', () => {
    const q1 = id('A1'), q2 = id('A2'), qMid = id('A3'), qNarrow = id('A4'), a1 = id('B1'), a2 = id('B2'), aNarrow = id('B3'), c1 = id('C1'), chRev = id('D1'), imgRev = id('D2'), eRet = id('E1'), attOk = id('F1'), attNarrow = id('F2');
    const bt = buildDualBacktrace({ target: { conceptIds: [c1] }, requiredPurpose: 'teaching', revokedIds: new Set([chRev, imgRev]), edges: [{ kind: 'instance_of', fromId: q1, toId: a1 }, { kind: 'targets_concept', fromId: a1, toId: c1 }], attempts: [{ attemptId: attOk, questionId: q1, verdict: 'correct', helpExposure: 'none', chapterId: chRev, chapterTitle: '已撤权章节', sourceImageRef: imgRev, purpose: ['teaching'] }, { attemptId: attNarrow, questionId: q1, verdict: 'correct', helpExposure: 'none', purpose: ['teaching'] }, { attemptId: attNarrow, questionId: q1, verdict: 'correct', helpExposure: 'none', purpose: ['storage'] }] });
    expect([bt.excludedRevokedCount, bt.independentSuccesses.length, bt.independentSuccesses[0]?.evidence.attemptId, bt.independentSuccesses[0]?.evidence.chapterId, bt.independentSuccesses[0]?.evidence.chapterTitle, bt.independentSuccesses[0]?.evidence.sourceImageRef]).toEqual([1, 1, attOk, undefined, undefined, undefined]);
    const folded = foldArchetypeClusters({ requiredPurpose: 'teaching', archetypes: [{ id: a1, title: '非题母题1', purpose: ['teaching'] }, { id: a2, title: '母题2', purpose: ['teaching'] }, { id: aNarrow, title: '收窄母题', purpose: ['teaching'] }, { id: aNarrow, title: '收窄母题', purpose: ['storage'] }], questions: [{ id: q1, title: '直连非题母题', purpose: ['teaching'] }, { id: qMid, title: '中桥题', purpose: ['teaching'] }, { id: q2, title: '母题2原题', purpose: ['teaching'] }, { id: qNarrow, title: '收窄题', purpose: ['teaching'] }, { id: qNarrow, title: '收窄题', purpose: ['storage'] }], edges: [{ id: eRet, kind: 'instance_of', fromId: q1, toId: a2 }, { id: eRet, kind: 'instance_of', fromId: q1, toId: a2, retracted: true }, { kind: 'instance_of', fromId: q2, toId: a2 }, { kind: 'variant_of', fromId: q1, toId: a1, changed: ['系数'] }, { kind: 'variant_of', fromId: q1, toId: qMid }, { kind: 'variant_of', fromId: qMid, toId: q2 }, { kind: 'instance_of', fromId: qNarrow, toId: aNarrow }] });
    expect([folded.cards.map(c => [c.archetypeId, c.coveredQuestionIds, c.variationDimensions]).sort(), folded.standaloneQuestionIds]).toEqual([[[a1, [q1], ['系数']], [a2, [q2, qMid], []]], []]);
  });
});

it('MAN-212 仅由有效同题作答扩展目标，撤回覆盖整份作答，变式环与章节按原优先级回溯', () => {
  const id = (tail: string) => factId(`01KFS4W3B000000000000000${tail}`);
  const base: DualBacktraceAttemptInput = {
    attemptId: id('01'), questionId: id('10'), verdict: 'correct', helpExposure: 'none', purpose: ['teaching'],
  };
  const out = buildDualBacktrace({
    requiredPurpose: 'teaching', allowSameQuestionSuccess: true, revokedIds: new Set([id('39')]),
    target: { questionId: id('10'), excludeAttemptId: id('01') },
    attempts: [
      { ...base, archetypeIds: [id('20')], chapterId: id('40') },
      { ...base, attemptId: id('02'), conceptIds: [id('39')] },
      { ...base, attemptId: id('03'), questionId: id('12'), conceptIds: [id('30'), id('31'), id('32')] },
      { ...base, attemptId: id('04'), conceptIds: [id('33')], retracted: true },
      { ...base, attemptId: id('04'), questionId: id('13'), conceptIds: [id('30')] },
      { ...base, attemptId: id('05'), questionId: id('14'), conceptIds: [id('33'), id('39')] },
    ],
    edges: [
      { kind: 'variant_of', fromId: id('10'), toId: id('11') },
      { kind: 'variant_of', fromId: id('12'), toId: id('11') },
      { kind: 'targets_concept', fromId: id('20'), toId: id('30') },
      { kind: 'explains', fromId: id('41'), toId: id('31') },
      { kind: 'maps_to_chapter', fromId: id('32'), toId: id('43') },
      { kind: 'maps_to_chapter', fromId: id('32'), toId: id('42') },
    ],
  });
  expect(out.excludedRevokedCount).toBe(2);
  expect(out.independentSuccesses.map(s => [s.evidence.attemptId, s.evidence.chapterId, s.inference.matchBasis])).toEqual([
    [id('03'), id('42'), ['variant_family', 'concept']],
    [id('02'), undefined, ['same_question']],
  ]);
  expect(out.independentSuccesses[0]?.inference.crossChapter).toBe(true);
});
