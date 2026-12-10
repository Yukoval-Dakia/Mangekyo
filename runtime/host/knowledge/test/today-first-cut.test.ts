import { expect, it } from 'vitest';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { projectFirstCut, sourceGapCutInputForMaterial } from '@mangekyo/module-content/views/source-gap-cut';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

const hooks = { onFactsChanged: async () => {} };
const now = '2026-12-11T09:00:00.000Z';
const title = '分析力学讲义';
const text = [
  '第二章 虚位移原理',
  '虚位移边界是约束允许的无限小位移，理想约束下约束力不做功。',
  ...Array.from({ length: 30 }, () => '广义坐标与广义力把约束系统化为独立自由度，虚功方程给出平衡条件。'),
  '第三章 拉格朗日方程',
  '拉格朗日函数等于动能减势能，约束反力在理想约束下不进入方程。',
  ...Array.from({ length: 24 }, () => '拉格朗日乘子法用于处理非完整约束，符号约定必须与广义坐标一致。'),
].join('\n');

it('MAN-177: 宿主直接调用 projectFirstCut 与已删包装的原投影等价', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    const materialId = factId('01ARZ3NDEKTSV4RRFFQ69G5FA0');
    const savedAt = '2026-12-10T09:00:00.000Z';
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, materialId, materialType, { title, text, savedAt }, ['storage', 'teaching']);
    }));
    const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => now);
    const today = await organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    const candidate = today.items.find(item => item.candidate.id === `material:${materialId}@1`)?.candidate;
    const expected = projectFirstCut(sourceGapCutInputForMaterial({
      materialId, materialRev: 1, title, purpose: ['storage', 'teaching'], text, questionCount: 0, questionChars: 0,
    }, []));
    const slice = expected.slices[0]!;
    expect(expected.status).toBe('fallback_backbone');
    expect(candidate?.minutes).toBe(slice.estimatedMinutes);
    expect(candidate?.title).toContain(slice.heading);
    expect(candidate?.firstCut?.href).toContain(encodeURIComponent(slice.id));
  }, { postgres: false });
}, 25_000);
