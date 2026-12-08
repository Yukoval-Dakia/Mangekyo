import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CAMPAIGN_MODE_OPTIONS, normalizeCampaignMode, RhythmPanel } from './RhythmPanel.tsx';

describe('RhythmPanel merged rhythm card', () => {
  it('preserves exported options and normalizes recovery to decompress', () => {
    expect(CAMPAIGN_MODE_OPTIONS.map(o => o.id)).toEqual(['steady', 'sprint', 'decompress']);
    expect(normalizeCampaignMode('steady')).toBe('steady');
    expect(normalizeCampaignMode('sprint')).toBe('sprint');
    expect(normalizeCampaignMode('recovery')).toBe('decompress');
    expect(normalizeCampaignMode('decompress')).toBe('decompress');
    expect(normalizeCampaignMode('unknown')).toBeNull();
  });

  it('renders one merged rhythm card instead of duplicate 学习节奏 / 教研团自动节奏 cards', () => {
    const html = renderToStaticMarkup(
      createElement(RhythmPanel, {
        campaignRecommendation: { active: 'sprint', recommended: 'sprint', daysToExam: 5, reason: '距期中考试还有 5 天' },
      }),
    );
    expect(html).toContain('学习节奏与备考安排');
    expect(html).not.toContain('教研团自动节奏');
    expect(html).toContain('自动推导：考前冲刺');
    expect(html).toContain('距期中考试还有 5 天');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('日常稳步');
    expect(html).toContain('告诉同伴调整节奏');
  });
});
