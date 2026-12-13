// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountComponent } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import { FacultyDeskCard } from './FacultyDeskCard.tsx';

const summary = { muHat: 0.04, probPositive: 0.87, nEff: 37, distinctDays: 5 };
type Evidence = { summary?: typeof summary & { eligiblePairs?: number; verdict?: string } } | null;

async function mountPlaybook(evidence: Evidence, status = 'candidate', polarity: 'effective' | 'anti_pattern' = 'effective') {
  const entry = {
    id: 'strategy', rev: 1, status, polarity, governance: {},
    triggerWhen: ['受力分析'], actionHow: ['先画受力图'], evidence,
  };
  vi.spyOn(transport, 'api').mockImplementation(async path =>
    path === '/research/playbooks/effectiveness' ? { entries: [entry] } : undefined,
  );
  return mountComponent(<FacultyDeskCard />);
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['inconclusive', { ...summary, verdict: 'inconclusive' }],
  ['缺少 verdict', summary],
  ['未知 verdict', { ...summary, verdict: 'future_verdict' }],
])('%s 只展示证据进度，保留原有状态和操作', async (_, result) => {
  const view = await mountPlaybook({ summary: result });
  try {
    const section = view.container.querySelector('[aria-label="教学法实证本"]')!;
    const row = section.querySelector('.sd-row')!;
    expect(row.querySelector('.me-v2-foot')?.textContent)
      .toBe('还在攒证据：目前观测到 5 天，再多几次才敢下结论');
    expect(section.textContent).not.toMatch(/%|正向|Lift|72h–14d|nEff|37/);
    expect([...row.querySelectorAll('*')].map(element => element.tagName))
      .toEqual(['DIV', 'DIV', 'P', 'DIV', 'SPAN', 'BUTTON', 'BUTTON']);
    expect([...row.querySelectorAll('.m3-chip, button')].map(control => control.textContent))
      .toEqual(['观察中', '保留', '退役']);
    expect(view.container.querySelector('dialog, [role="dialog"], [role="tooltip"], [popover]')).toBeNull();
  } finally {
    await view.unmount();
  }
});

it.each<{ evidence: Evidence; status: string; polarity?: 'effective' | 'anti_pattern'; caption: string }>([
  {
    evidence: { summary: { ...summary, verdict: 'provisional_effective', muHat: 0.15 } },
    status: 'provisional_effective', caption: '用这个方法后，你在日常练习中的表现好于预期。还需要独立前后测来验证。',
  },
  {
    evidence: { summary: { ...summary, distinctDays: 0, eligiblePairs: 8, verdict: 'verified', muHat: -0.08 } },
    status: 'verified', caption: '已通过 8 组独立前后测验证，这套做法确实有帮助',
  },
  {
    evidence: { summary: { ...summary, verdict: 'verified', muHat: 0.12 } },
    status: 'verified', caption: '已通过独立前后测验证，这套做法确实有帮助',
  },
  {
    evidence: { summary: { ...summary, distinctDays: 0, verdict: 'inconclusive' } },
    status: 'candidate', caption: '还在攒证据：样本还不够，再多几次才敢下结论',
  },
  {
    evidence: { summary: { ...summary, verdict: 'stale_review' } },
    status: 'stale_review', caption: '60 天没有新证据了，先放着等复核',
  },
  {
    evidence: { summary: { ...summary, verdict: 'demoted', muHat: 0.75 } },
    status: 'demoted', polarity: 'effective', caption: '你表达过不适用或练习表现偏弱，已建议先停用',
  },
  {
    evidence: { summary: { ...summary, verdict: 'demoted' } },
    status: 'demoted', polarity: 'anti_pattern', caption: '独立前后测显示这套做法其实有帮助，这条雷区提示已解除',
  },
  {
    evidence: { summary: { ...summary, verdict: 'anti_verified', muHat: 0.75 } },
    status: 'verified', polarity: 'anti_pattern', caption: '根据你的反馈或练习表现，这条雷区提示已生效，建议避开',
  },
  { evidence: null, status: 'candidate', caption: '还要再观察几天才知道有没有用' },
  { evidence: {}, status: 'candidate', caption: '还要再观察几天才知道有没有用' },
])('按核验结果展示「$caption」', async ({ evidence, status, polarity, caption }) => {
  const view = await mountPlaybook(evidence, status, polarity);
  try {
    const section = view.container.querySelector('[aria-label="教学法实证本"]')!;
    if (status === 'provisional_effective') expect(section.querySelector('.m3-chip')?.textContent).toBe('初步有效');
    expect(section.querySelector('.sd-row .me-v2-foot')?.textContent).toBe(caption);
  } finally {
    await view.unmount();
  }
});
