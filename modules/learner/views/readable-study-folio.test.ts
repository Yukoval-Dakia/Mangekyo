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
  version: 1, strategyId: 'strategy-private', status: 'verified', polarity: 'effective',
  scope: { triggerConcepts: [id] },
  preconditions: ['原始条件'], action_how: ['选定研究对象', '检查单位'], counterexamples: [], exit_conditions: ['原始退出条件'],
  reflection: { rationale: '内部记录', metric: '内部指标', evidence_refs: [{ id, rev: 1, accessEpoch: '1' }] },
  lift: {
    verdict: 'verified', muHat: 0.18, probPositive: 0.91, nEff: 8, distinctDays: 4,
    computedAt: nowIso, lastEvidenceAt: asOf,
  },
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

const render = (input: Partial<StudyFolioInput> = {}) => renderReadableStudyFolio({ ...empty, ...input });
const renderNote = (text: string) => render({ notes: [{ ...note, text }] });

describe('MAN-138 可读学习手账', () => {
  it.each([
    { purpose: ['storage'] }, { purpose: ['all', 'turn_only:abc'] }, { purpose: ['all', 'save_only'] },
    { purpose: ['teaching', 'background-research', 'ephemeral_24h'] }, { value: { purposePreset: 'save_only' } },
    { value: { privacyScope: 'turn_only' } }, { value: { retention: 'ephemeral_24h' } },
    { value: { tombstoned: true } },
    { value: { erased: true } }, { value: { permanentlyErased: true } }, { value: { withdrawn: true } },
  ])('用途、撤回或删除拒绝后连日期也不保留 %j', denied => {
    const result = render({
      notes: [{ ...note, ...denied }], methods: [{ ...method, ...denied }], directives: [{ ...rule, ...denied }],
    });
    expect(result).toEqual(render());
  });

  it('已收起或不获授权的见证不入册，撤回感悟后仍保留可核验的两次作答', () => {
    const withdrawn = render({ anthology: projectThresholdAnthology(witnesses) });
    expect(withdrawn.markdown).toContain('先约分再代入');
    expect(withdrawn.markdown).not.toContain('感悟');
    for (const override of [
      { dismissedIds: [entryId] },
      { pastWitnesses: witnesses.pastWitnesses.map(w => ({ ...w, teachingAllowed: false })) },
      { presentWitnesses: witnesses.presentWitnesses.map(w => ({ ...w, privacyScope: 'save_only' as const })) },
    ]) {
      const hidden = projectThresholdAnthology({ ...witnesses, ...override });
      expect(render({ anthology: hidden })).toEqual(render());
    }
  });

  it('MAN-582 行内与独立公式保留有效 LaTeX，正文继续安全转义', () => {
    const text = [
      '速度 $v = \\frac{s}{t}$，化学式 $\\mathrm{H_2O}$ 与 $\\mathrm{CO_2}$。',
      '$$\n\\frac{a}{b} \\le \\sqrt{c^2 + d^2}\n$$',
      '方向 $\\vec{F} \\to \\Rightarrow$，单位 $1\\,\\text{m/s}$ 且 *强调*。',
      '比例 $50\\%$ 与集合 $\\{x \\mid x > 0\\}$。',
    ].join('\n');
    const escaped = text.replaceAll('\n', ' ').replaceAll('*', '\\*');
    expect(renderNote(text).markdown).toContain(escaped);
  });

  it('MAN-582 金额不误判为公式，残缺定界符局部安全退回纯文本', () => {
    const folio = (text: string) => renderNote(text).markdown;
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
    const result = renderNote(text);
    expect(result).toEqual(render());
  });

  it.each([
    ['CO_2 浓度升高使光合速率加快', 'CO\\_2 浓度升高使光合速率加快'],
    ['注意 $SO_2$ 与 $NH_3$ 的催化氧化条件', '注意 $SO_2$ 与 $NH_3$ 的催化氧化条件'],
    ['带入 $Fe_2O_3$ 与 $Cu_2O$ 配平', '带入 $Fe_2O_3$ 与 $Cu_2O$ 配平'],
    ['CO_2浓度，C_6H_12O_6，x_1，x_i，pK_a，$v_0 + a_n + \\sum_i x_i$',
      'CO\\_2浓度，C\\_6H\\_12O\\_6，x\\_1，x\\_i，pK\\_a，$v_0 + a_n + \\sum_i x_i$'],
  ])('MAN-610 科学下标与公式完整保留：%s', (text, expected) => {
    const result = renderNote(text);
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
    const result = render({
      anthology, methods: [methodWith], directives: [{ ...rule, text: raw }],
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
    expect(renderNote(text)).toEqual(render()));

  it('MAN-609 仅显式许可时收录本人置顶自留口诀，未勾选与非法状态绝不入册也不泄日期', () => {
    const claimVal = {
      version: 1, authority: 'directive', category: 'claim', origin: 'learner', action: 'remember',
      scope: {
        kind: 'object', object: id, anchor: { paperId: id, itemId: 'q1' }, basis: [{ id, rev: 1, accessEpoch: '0' }],
      },
      evidence_refs: [], supersedes: null, sticky: true, text: '先配平 CO_2 再验 $Fe_2O_3$', valid_until: null,
    };
    const takeaway = {
      purpose: ['storage'], value: claimVal, author: 'learner', personalTakeaway: true,
      text: claimVal.text, recordedAt: '2026-05-12T00:00:00Z',
    };
    expect(render({ notes: [takeaway] })).toEqual(render());
    const opted = render({ includePersonalTakeaways: true, notes: [takeaway, takeaway] });
    expect(opted.filename).toBe('学习手账-2026-05-12.md');
    expect(opted.markdown.match(/CO\\_2 再验 \$Fe_2O_3\$/gu)).toHaveLength(1);
    for (const invalid of [
      { ...note, purpose: ['storage'] }, { ...takeaway, author: 'companion' },
      { ...takeaway, purpose: ['storage', 'turn_only:x'] }, { ...takeaway, purpose: ['storage', 'temporary'] },
      ...[
        { sticky: false }, { action: 'forget' }, { origin: 'turn' }, { temporary: true },
        { valid_until: '2026-06-01T00:00:00Z' }, { withdrawn: true }, { scope: { kind: 'general' } },
      ].map(change => ({ ...takeaway, value: { ...claimVal, ...change } })),
    ]) {
      expect(render({ includePersonalTakeaways: true, notes: [invalid] }), JSON.stringify(invalid)).toEqual(render());
    }
  });
});

const preference = {
  ...note, id, source: 'preference' as const, status: 'active', value: { text: note.text },
};
const standing = { ...rule, id: 'directive', source: 'standing' as const, recordedAt: nowIso };

it('MAN-583 本人通用偏好与教研嘱托分别授权，按来源编号去重', () => {
  const { markdown } = render({ directives: [preference, preference, standing, standing] });
  for (const { text } of [preference, standing]) expect(markdown.split(text), text).toHaveLength(2);
  expect(render({ directives: [{ ...standing, purpose: ['teaching'] }] })).toEqual(render());
});

it.each([
  { author: 'companion' }, { purpose: ['storage'] }, { purpose: ['teaching', 'temporary'] },
  ...[
    { private: true }, { tags: ['onboarding'] }, { scope: { subject: '物理' } }, { held: true },
    { deleted: true }, { paused: true }, { temporary: true }, { withdrawn: true },
  ].map(change => ({ value: { ...preference.value, ...change } })),
])('MAN-583 不合格偏好不导出正文与日期 %j', denied => {
  expect(render({ directives: [{ ...preference, ...denied }] })).toEqual(render());
});
