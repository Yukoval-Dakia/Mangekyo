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
const anthology = projectThresholdAnthology({
  ...witnesses, notes: [{ entryId, text: '我得看清分母。', recordedAt: asOf }],
});
const empty: StudyFolioInput = {
  notes: [], methods: [], directives: [], anthology: { asOf: nowIso, quarters: [], totalEntries: 0 },
};
const full = { notes: [note], methods: [method], anthology, directives: [rule] };

describe('MAN-138 可读学习手账', () => {
  it('只排印四节与真实感悟，日期取自入选内容，跨年输出稳定', () => {
    const result = renderReadableStudyFolio(full);
    expect(renderReadableStudyFolio(full)).toEqual(result);
    expect(result.filename).toBe('学习手账-2025-12-01至2026-05-04.md');
    expect(result.markdown).toContain('# 学习手账 · 2025-12-01 至 2026-05-04');
    expect(result.markdown.match(/^## .+$/gm)).toEqual([
      '## 我的核心理解与亲手批注', '## 经实证有效的个人解题手艺', '## 本阶段跨过的门槛转折录', '## 我定下的长期学习规则',
    ]);
    for (const text of [note.text, '1. 选定研究对象\n2. 检查单位', '极限', '把零直接代入了', '先约分再代入', '我得看清分母。', rule.text]) {
      expect(result.markdown).toContain(text);
    }
    expect(result.markdown).not.toMatch(/https|attempt|strategy|原始|内部|[a-z\d]{26}|anthology|accessEpoch|evidence_refs/i);
  });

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
    expect(result.filename).toBe('学习手账.md');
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

  it('不凭置顶、反例、非正向或过期实证收录做法，不代写批注或恢复暂停的嘱托', () => {
    const methods = [
      { ...proposal, status: 'candidate' as const, governance: { learnerPin: true } },
      { ...proposal, status: 'demoted' as const }, { ...proposal, polarity: 'anti_pattern' as const },
      { ...proposal, lift: { ...proposal.lift!, muHat: 0 } }, { ...proposal, governance: { ttlUntil: asOf } },
      { ...proposal, counterexamples: ['有反例'] },
    ].map(proposal => ({ ...method, proposal }));
    const result = renderReadableStudyFolio({
      ...empty, methods, notes: [{ ...note, author: 'companion' }],
      directives: ['paused', 'cancelled'].map(status => ({ ...rule, status })),
    });
    expect(result).toEqual(renderReadableStudyFolio(empty));
    expect(result.markdown).toContain('这里留给我想反复读的几句话');
  });

  it('正文只允许纯文本，工程字段、标识、脚本和外部资源不能混入任何一节', () => {
    for (const text of [
      id, 'a'.repeat(64), 'fact-837', 'strategy:secret', 'accessEpoch', 'evidence_refs', '水位', '蜕皮', '胶囊', 'SHA-256',
      '![图](https://example.com/x)', '<script>alert(1)</script>', 'javascript:alert(1)', '//evil.example/a', 'www.example.org',
    ]) {
      const result = renderReadableStudyFolio({
        ...empty, notes: [{ ...note, text }], directives: [{ ...rule, text }],
        methods: [{ ...method, proposal: { ...proposal, action_how: [text] } }],
      });
      expect(result).toEqual(renderReadableStudyFolio(empty));
    }
    const result = renderReadableStudyFolio({ ...empty, notes: [{ ...note, text: '若 x < 3\n## 不另起标题' }] });
    expect(result.filename).toBe('学习手账-2025-12-01.md');
    expect(result.markdown).toContain('> 若 x &lt; 3 ## 不另起标题');
    const algebra = renderReadableStudyFolio({ ...empty, notes: [{ ...note, text: '先化简 x-1，再看 a_n 的变化' }] });
    expect(algebra.markdown).toContain('先化简 x-1，再看 a\\_n 的变化');
  });
});
