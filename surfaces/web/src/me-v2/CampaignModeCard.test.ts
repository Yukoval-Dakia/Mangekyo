import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CAMPAIGN_MODE_OPTIONS, CampaignModeCard, normalizeCampaignMode } from './CampaignModeCard.tsx';

describe('CampaignModeCard exports and calm rendering', () => {
  it('preserves exported options and normalizes recovery to decompress', () => {
    expect(CAMPAIGN_MODE_OPTIONS.map(o => o.id)).toEqual(['steady', 'sprint', 'decompress']);
    expect(normalizeCampaignMode('steady')).toBe('steady');
    expect(normalizeCampaignMode('sprint')).toBe('sprint');
    expect(normalizeCampaignMode('recovery')).toBe('decompress');
    expect(normalizeCampaignMode('decompress')).toBe('decompress');
    expect(normalizeCampaignMode('unknown')).toBeNull();
  });

  it('renders auto-derived rhythm and quick-switch radio buttons', () => {
    const html = renderToStaticMarkup(
      createElement(CampaignModeCard, {
        recommendation: { active: 'sprint', recommended: 'sprint', daysToExam: 5, reason: '距期中考试还有 5 天' },
      }),
    );
    expect(html).toContain('自动推导：考前冲刺');
    expect(html).toContain('距期中考试还有 5 天');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('日常稳步');
  });
});
