import { expect, it } from 'vitest';
import { conceptMaterialSection } from './views/concept-evolution-compression.ts';
import { runPacketTriage } from './views/packet-triage.ts';
import { compareReadingPassages, reconcileChapterSources } from './views/source-reconciler.ts';
import { classifyBlockLayer, projectElasticTextbook, resolveDerivationOrigin } from './views/textbook-elastic.ts';

it('MAN-350 已稳概念保留最新亲笔口诀，与近期错因共存且不放宽普通痕迹的用途', () => {
  const asOf = '2026-12-14';
  const own = {
    kind: 'own_words', conceptId: 'c', purposes: ['storage'], text: '亲笔', occurredAt: '2026-01-02',
  } as const;
  const mistake = { ...own, kind: 'mistake', conceptId: 'd', text: '错因', occurredAt: '2026-12-13' } as const;
  const { blocks } = projectElasticTextbook({
    asOf, page: { title: '代数', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '移项' } }] },
    masteryByBlock: { b: [
      { conceptId: 'c', state: 'steady', consecutiveIndependentSteady: 3 }, { conceptId: 'd', state: 'fragile' },
    ] },
    sedimentsByBlock: { b: [
      { ...own, text: '旧', occurredAt: '2026-01-01' }, own, { ...own, conceptId: '别处', occurredAt: asOf },
      { ...own, purposes: ['storage', 'save-only'], occurredAt: asOf, text: '临时' },
      { ...mistake, purposes: ['learning'] }, { ...mistake, occurredAt: asOf, text: '仅存储' },
    ] },
  });
  expect(blocks[0]?.personalSediments).toMatchObject([{ text: '错因' }, { text: '亲笔', sourceLabel: '来自你的自留口诀' }]);
});

it('MAN-622 · 教材层级、起源、定义与排除范围只认结构与显式标签，不从散文伪造', () => {
  const b = (id: string, text: string) => ({ id, parentId: null, body: { kind: 'text' as const, text } });
  const prose = b('b1', '这不是札记或灵感，仅述定理与公理');
  const formula = { id: 'b2', parentId: null, body: { kind: 'formula' as const, latex: 'F=ma' } };
  const tagged = b('b3', '要点 #thought_note [origin:canonical_root]');
  const drill = [{ conceptId: 'c', state: 'unknown' as const, envPolicy: {
    knowledge_form: 'faded_micro_drill', local_scale: 'expanded', micro_response: 'silent', interleave_mode: 'neutral',
  } as const }];
  expect([
    classifyBlockLayer(prose), classifyBlockLayer(tagged), resolveDerivationOrigin(prose, []),
    resolveDerivationOrigin(formula, []), resolveDerivationOrigin(tagged, []), resolveDerivationOrigin(prose, drill),
  ]).toEqual(['skill_scaffold', 'thought_note', undefined, undefined, 'canonical_root', 'derived_on_fly']);
  expect([
    conceptMaterialSection('速度', '速度定义为路程除以时间。考纲：不考'),
    conceptMaterialSection('速度', '[def:速度(v)=ds/dt][scope:excluded]')?.scopeStatus,
  ]).toEqual([undefined, 'excluded']);
  expect(compareReadingPassages(
    { conceptId: 'v', quote: '在A范围内，当忽略阻力时，速度等于10 m/s' },
    { conceptId: 'v', quote: '在A范围内，当忽略阻力时，速度等于12 m/s' },
  )).toBeNull();
  expect(compareReadingPassages(
    { conceptId: 'v', quote: '范围：A；条件：真空；速度=10' },
    { conceptId: 'v', quote: '范围：A；条件：真空；速度=12' },
  )?.kind).toBe('material_conflict');
  const syllabus = { id: 's1', title: '纲', kind: 'official_syllabus' as const, sections: [
    { heading: 'A', summary: '本节用排除法必考' }, { heading: 'B', summary: '选读', scopeStatus: 'excluded' as const },
  ] };
  expect(reconcileChapterSources('力学', [
    syllabus, { id: 's2', title: '讲', kind: 'teacher_ppt', sections: [{ heading: 'A', summary: '未标口径' }] },
  ]).scopeDiffs).toEqual([]);
  const triage = runPacketTriage({
    packetId: 'p', title: '力学', items: [{ id: 'q1', stem: '求位移' }], sourceMaterials: [syllabus],
  });
  expect(triage.preflight?.skimRoute.map(s => [s.heading, s.action]))
    .toEqual([['A', 'read_carefully'], ['B', 'reference_only']]);
});
