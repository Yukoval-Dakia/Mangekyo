import { expect, it } from 'vitest';
import { runPacketTriage } from './packet-triage.ts';

it('MAN-288 宽区间仍提示先修复测，不按高保持率跳题或掩盖低保持率必做题', () => {
  const result = runPacketTriage({
    packetId: 'physics', title: '力学复习',
    items: [
      { id: 'a', stem: '合力的方向', kcIds: ['force'] },
      { id: 'b', stem: '分析速度变化', kcIds: ['motion'] },
    ],
    kcMastery: {
      force: { state: 'observed', kcId: 'force', r_now: 0.92, n_indep: 3, wideInterval: true },
      motion: { state: 'observed', kcId: 'motion', r_now: 0.66, n_indep: 3, wideInterval: true },
    },
  });
  expect(result.preflight?.prereqMicroPatches).toContainEqual(expect.objectContaining({ prereqId: 'force', status: 'shaky' }));
  expect(result.selective[0]?.keepReason).toContain('需复测');
  expect(result.mustDo.map(item => item.id)).toEqual(['b']);
});
