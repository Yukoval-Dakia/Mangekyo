import { describe, expect, it } from 'vitest';
import { projectThresholdAnthology, type AnthologyInput } from './mastery-mirror.ts';
import { playbook } from './playbook.ts';
import { renderReadableStudyFolio, type StudyFolioInput } from './readable-study-folio.ts';

const id = '01HZX1234567890123456789AB';
const nowIso = '2026-07-01T00:00:00.000Z';
const asOf = '2026-05-04T00:00:00.000Z';
const source = { purpose: ['storage', 'teaching'], value: {} };
const note = { ...source, author: 'learner', text: '先画受力图。', recordedAt: '2025-12-01T00:00:00Z' };
const rule = { purpose: ['storage', 'background-research'], value: {}, status: 'active', text: '讲题前给我一分钟。' };
const proposal = playbook({
  version: 1, strategyId: 'strategy-private', status: 'verified', polarity: 'effective', scope: { triggerConcepts: [id] },
  preconditions: ['原始条件'], action_how: ['选定研究对象', '检查单位'], counterexamples: [], exit_conditions: ['原始退出条件'],
  reflection: { rationale: '内部记录', metric: '内部指标', evidence_refs: [{ id, rev: 1, accessEpoch: '1' }] },
  lift: { verdict: 'verified', muHat: 0.18, probPositive: 0.91, nEff: 8, distinctDays: 4, computedAt: nowIso, lastEvidenceAt: asOf },
}, { allowStatus: true });
const method = { ...source, id, proposal };
const witnesses: AnthologyInput = {
  nowIso,
  pastWitnesses: [{
    workRefId: 'attempt-past', conceptId: id, conceptTitle: '极限', occurredAt: '2026-01-03T00:00:00Z',
    stuckExcerpt: '把零直接代入了', href: 'https://example.com/archive',
  }],
  presentWitnesses: [{
    workRefId: 'attempt-present', conceptId: id, occurredAt: '2026-03-03T00:00:00Z',
    unprompted: true, independentStepExcerpt: '先约分再代入',
  }],
};
const entryId = projectThresholdAnthology(witnesses).quarters[0]!.entries[0]!.id;
const empty: StudyFolioInput = {
  notes: [], methods: [], directives: [], anthology: { asOf: nowIso, quarters: [], totalEntries: 0 },
};

describe('MAN-138 可读学习手账', () => {
  it.each([
    { purpose: ['storage'] }, { purpose: ['all', 'turn_only:abc'] }, { purpose: ['all', 'save_only'] },
    { purpose: ['teaching', 'background-research', 'ephemeral_24h'] }, { value: { purposePreset: 'save_only' } },
    { value: { privacyScope: 'turn_only' } }, { value: { retention: 'ephemeral_24h' } }, { value: { tombstoned: true } },
    { value: { erased: true } }, { value: { permanentlyErased: true } }, { value: { withdrawn: true } },
  ])('用途、撤回或删除拒绝后连日期也不保留 %j', denied => {
    const result = renderReadableStudyFolio({
      ...empty, notes: [{ ...note, ...denied }], methods: [{ ...method, ...denied }], directives: [{ ...rule, ...denied }],
    });
    expect(result).toEqual(renderReadableStudyFolio(empty));
  });

  it('已收起或不获授权的见证不入册，撤回感悟后仍保留可核验的两次作答', () => {
    const withdrawn = renderReadableStudyFolio({ ...empty, anthology: projectThresholdAnthology(witnesses) });
    expect(withdrawn.markdown).toContain('先约分再代入');
    expect(withdrawn.markdown).not.toContain('感悟');
    for (const override of [
      { dismissedIds: [entryId] },
      { pastWitnesses: witnesses.pastWitnesses.map(w => ({ ...w, teachingAllowed: false })) },
      { presentWitnesses: witnesses.presentWitnesses.map(w => ({ ...w, privacyScope: 'save_only' as const })) },
    ]) {
      const hidden = projectThresholdAnthology({ ...witnesses, ...override });
      expect(renderReadableStudyFolio({ ...empty, anthology: hidden })).toEqual(renderReadableStudyFolio(empty));
    }
  });

  it('MAN-582 行内与独立公式保留有效 LaTeX，正文继续安全转义', () => {
    const text = [
      '速度 $v = \\frac{s}{t}$，化学式 $\\mathrm{H_2O}$ 与 $\\mathrm{CO_2}$。',
      '$$\n\\frac{a}{b} \\le \\sqrt{c^2 + d^2}\n$$',
      '方向 $\\vec{F} \\to \\Rightarrow$，单位 $1\\,\\text{m/s}$ 且 *强调*。',
      '比例 $50\\%$ 与集合 $\\{x \\mid x > 0\\}$。',
    ].join('\n');
    const result = renderReadableStudyFolio({ ...empty, notes: [{ ...note, text }] });
    expect(result.markdown).toContain('$v = \\frac{s}{t}$');
    expect(result.markdown).toContain('$\\mathrm{H_2O}$');
    expect(result.markdown).toContain('$\\mathrm{CO_2}$');
    expect(result.markdown).toContain('$$ \\frac{a}{b} \\le \\sqrt{c^2 + d^2} $$');
    expect(result.markdown).toContain('$\\vec{F} \\to \\Rightarrow$');
    expect(result.markdown).toContain('$1\\,\\text{m/s}$');
    expect(result.markdown).toContain('$50\\%$');
    expect(result.markdown).toContain('$\\{x \\mid x > 0\\}$');
    expect(result.markdown).toContain('\\*强调\\*');
  });

  it('MAN-582 金额不误判为公式，残缺定界符局部安全退回纯文本', () => {
    const folio = (text: string) => renderReadableStudyFolio({ ...empty, notes: [{ ...note, text }] }).markdown;
    const price = folio('预算 $100 与 $200 之间，公式 $x$ 仍保留。');
    expect(price).toContain('\\$100 与 \\$200');
    expect(price).toContain('$x$');
    expect(folio('残缺 $y + 1 不猜补。')).toContain('残缺 \\$y + 1 不猜补。');
    expect(folio(String.raw`残缺 $\frac{1}{2$ 不猜补。`)).toContain('\\$\\\\frac{1}{2\\$');
  });

  it.each([
    String.raw`$\href{https://evil.example/x}{点我}$`,
    String.raw`$\htmlData{sym=x}{y}$`,
    String.raw`$\includegraphics{file:///etc/passwd}$`,
    String.raw`$\def\x{\href{javascript:alert(1)}}$`,
    '公式 $<img src=x onerror=alert(1)>$ 与 $\\frac{1}{2}$',
    '标识 $01HZX1234567890123456789AB$ 与 $fact-123$',
  ])('MAN-582 危险公式与内部标识整体拦截：%s', text => {
    const result = renderReadableStudyFolio({ ...empty, notes: [{ ...note, text }] });
    expect(result).toEqual(renderReadableStudyFolio(empty));
  });

  it.each([
    ['CO_2 浓度升高使光合速率加快', 'CO\\_2 浓度升高使光合速率加快'],
    ['注意 $SO_2$ 与 $NH_3$ 的催化氧化条件', '注意 $SO_2$ 与 $NH_3$ 的催化氧化条件'],
    ['带入 $Fe_2O_3$ 与 $Cu_2O$ 配平', '带入 $Fe_2O_3$ 与 $Cu_2O$ 配平'],
    ['CO_2浓度，C_6H_12O_6，x_1，x_i，pK_a，$v_0 + a_n + \\sum_i x_i$',
      'CO\\_2浓度，C\\_6H\\_12O\\_6，x\\_1，x\\_i，pK\\_a，$v_0 + a_n + \\sum_i x_i$'],
  ])('MAN-610 科学下标与公式完整保留：%s', (text, expected) => {
    const result = renderReadableStudyFolio({ ...empty, notes: [{ ...note, text }] });
    expect(result.markdown).toContain(`> ${expected}`);
    expect(result.markdown).toContain('# 学习手账 · 2025-12-01');
  });

  it('MAN-610 做法、转折录与长期规则保留科学下标', () => {
    const raw = 'CO_2 与 $Fe_2O_3$', rendered = 'CO\\_2 与 $Fe_2O_3$';
    const anthology = projectThresholdAnthology({
      ...witnesses, pastWitnesses: [{ ...witnesses.pastWitnesses[0]!, stuckExcerpt: raw }],
      presentWitnesses: [{ ...witnesses.presentWitnesses[0]!, independentStepExcerpt: raw }],
    });
    const methodWith = { ...method, proposal: { ...proposal, trigger_when: [raw], action_how: [raw] } };
    const result = renderReadableStudyFolio({
      ...empty, anthology, methods: [methodWith], directives: [{ ...rule, text: raw }],
    });
    expect(result.markdown).toContain(`### ${rendered}\n\n1. ${rendered}`);
    expect(result.markdown).toContain(`> ${rendered}`);
    expect(result.markdown).toContain(`- ${rendered}`);
  });

  it.each([
    ...'source_id fact_id learner_id attempt_id paper_id concept_id'.split(' '),
    '$source_id$', '$Fe_2O_3 + fact_id$', String.raw`$\text{source\_id}$`,
    '<script>alert(1)</script>', 'javascript:alert(1)', '[点我](https://evil.example)',
  ])('MAN-610 内部字段、链接与脚本整体拦截：%s', text =>
    expect(renderReadableStudyFolio({ ...empty, notes: [{ ...note, text }] }))
      .toEqual(renderReadableStudyFolio(empty)));

  it('MAN-609 仅显式许可时收录本人置顶自留口诀，未勾选与非法状态绝不入册也不泄日期', () => {
    const claimVal = {
      version: 1, authority: 'directive', category: 'claim', origin: 'learner', action: 'remember',
      scope: { kind: 'object', object: id, anchor: { paperId: id, itemId: 'q1' }, basis: [{ id, rev: 1, accessEpoch: '0' }] },
      evidence_refs: [], supersedes: null, sticky: true, text: '先配平 CO_2 再验 $Fe_2O_3$', valid_until: null,
    };
    const takeaway = {
      purpose: ['storage'], value: claimVal, author: 'learner', personalTakeaway: true,
      text: claimVal.text, recordedAt: '2026-05-12T00:00:00Z',
    };
    expect(renderReadableStudyFolio({ ...empty, notes: [takeaway] })).toEqual(renderReadableStudyFolio(empty));
    const opted = renderReadableStudyFolio({ ...empty, includePersonalTakeaways: true, notes: [takeaway, takeaway] });
    expect(opted.filename).toBe('学习手账-2026-05-12.md');
    expect(opted.markdown.match(/CO\\_2 再验 \$Fe_2O_3\$/gu)).toHaveLength(1);
    const rejected: StudyFolioInput['notes'] = [
      { ...note, purpose: ['storage'], recordedAt: '2026-06-01T00:00:00Z' },
      { ...takeaway, author: 'companion', recordedAt: '2026-06-02T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, sticky: false }, recordedAt: '2026-06-03T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, action: 'forget' }, recordedAt: '2026-06-04T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, origin: 'turn' }, recordedAt: '2026-06-05T00:00:00Z' },
      { ...takeaway, purpose: ['storage', 'turn_only:x'], recordedAt: '2026-06-06T00:00:00Z' },
      { ...takeaway, purpose: ['storage', 'temporary'], recordedAt: '2026-06-07T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, temporary: true }, recordedAt: '2026-06-08T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, valid_until: '2026-06-01T00:00:00Z' }, recordedAt: '2026-06-09T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, withdrawn: true }, recordedAt: '2026-06-10T00:00:00Z' },
      { ...takeaway, value: { ...claimVal, scope: { kind: 'general' } }, recordedAt: '2026-06-11T00:00:00Z' },
    ];
    expect(renderReadableStudyFolio({ ...empty, includePersonalTakeaways: true, notes: rejected }))
      .toEqual(renderReadableStudyFolio(empty));
  });
});
