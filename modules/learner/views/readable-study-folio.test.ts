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
});
