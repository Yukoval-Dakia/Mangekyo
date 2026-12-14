import { afterAll, expect, it, vi } from 'vitest';
import { composeCompanionStaticSystemPrompt, DEFAULT_TEACHING_SKILL_REGISTRY } from '@mangekyo/teaching/teaching-skills';
import { createDefaultConnectorRegistry } from '../../core/external-source-host.ts';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { bindQuestionAssessment } from '@mangekyo/module-content/views/assessment';
import { evaluateResponse, parseLearnerPrompt } from '@mangekyo/module-activity/views/interactive-check';
import { evaluateBankCriterion, workbookCriterionReview } from '@mangekyo/module-activity/views/question-assessment';
import { activePacks as catalog, loadPacks, gradingParameters, packPrompt, packGuidance } from '@mangekyo/teaching/packs';
import { stableId } from '../../core/identity.ts';

vi.hoisted(() => {
  vi.stubEnv('MANGEKYO_PACK_DIR', new URL('./fixtures/packs', import.meta.url).pathname);
  vi.stubEnv('MANGEKYO_PACK_DISCIPLINE', 'science');
});
afterAll(() => vi.unstubAllEnvs());

it('MAN-304 宿主启动自动装配学科技能、量规、图解及授权前的只读选源', () => {
  expect(DEFAULT_TEACHING_SKILL_REGISTRY.has('lab-observe')).toBe(true);
  expect(DEFAULT_TEACHING_SKILL_REGISTRY.has('lab-audit')).toBe(false);
  const prompt = composeCompanionStaticSystemPrompt({ includeSkillCatalog: true }, '');
  expect(prompt).toContain('@check 单位与量纲一致');
  expect(prompt).toContain('@pack/lab/unit');
  expect(prompt).not.toContain('metre');
  expect(createDefaultConnectorRegistry().require('lab-notes').storageOnly).toBe(true);
});
const address = { slotId: 's', path: '' };
const slots = (kind: string) => [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind }] }];

it('MAN-304 真实追问预设只展示题面，未命中退回原回合，不生成负向证据', () => {
  const args = { promptMkx: '@pack/lab/unit', slots: slots('text'), intent: 'diagnose' };
  const prompt = parseLearnerPrompt(packPrompt(args));
  expect(packGuidance(catalog)).not.toContain('metre');
  expect(prompt.check.evaluator).toBe('fast_pass');
  const answer = (value: string) => evaluateResponse(prompt, { answers: [{ ...address, value: { kind: 'text', value } }] });
  expect(answer('metre').outcome).toBe('correct');
  expect(answer('m').outcome).toBe('unknown');
  expect(() => packPrompt({ ...args, check: { evaluator: 'discrete' } }, catalog)).toThrow();
  expect(() => packPrompt({ ...args, promptMkx: '@pack/other/unit' })).toThrow();
});

const science = loadPacks({ MANGEKYO_PACK_DISCIPLINE: '化学' });
it.each([
  { packPreset: 'lab/precision', unit: null, scope: catalog },
  { packPreset: 'zj-gaokao-physics-chem-bio/force', unit: 'N', scope: science },
  { packPreset: 'zj-gaokao-physics-chem-bio/amount', unit: 'mol', scope: science },
])('MAN-304 $packPreset 冻结前展开，数值或单位未命中升格，精度单独审计', ({ packPreset, unit, scope }) => {
  const ref = { id: factId(stableId('pack-formal')), rev: 1 as Revision };
  const parameters = gradingParameters('numeric-equivalence@1', { packPreset, expected: 2 }, scope);
  const contract = bindQuestionAssessment(slots('numeric'), [{
    inputs: [address], criterionId: 'c', maximum: 1, missingEvidence: 'insufficient-evidence',
    evaluator: { id: 'numeric-equivalence', version: '1' }, parameters,
  }], ref);
  const item = { itemId: 'q', ...contract }, criterion = item.criteria[0]!;
  const grade = (value: string, actual = unit) => evaluateBankCriterion(item, criterion, {
    releaseRef: ref, submissionRef: ref, answers: [{
      itemId: 'q', ...address, schemaVersion: '1', value: { kind: 'numeric', value, unit: actual },
    }],
  });
  expect(grade('2.00')).toMatchObject({ state: 'scored', earned: 1 });
  if (unit) expect(workbookCriterionReview(criterion, grade('2.00', 'm'))).toMatchObject({ kind: 'fast-pass' });
  expect(grade('2')).toMatchObject({ grader_audit: { matched: false } });
  expect(workbookCriterionReview(criterion, grade('3'))).toMatchObject({ kind: 'fast-pass' });
});
