import { describe, expect, it } from 'vitest';
import {
  critiqueAnchorCap, critiqueBannedPhrases, critiqueRewriteRatioLimit,
} from '../../modules/activity/views/assessment-values.ts';
import {
  studioCritiqueAnchorCap, studioCritiqueBannedPhrases, studioCritiqueRewriteRatioLimit,
} from './skills/studio-critique-skill.ts';

describe('MAN-107 开放作答双轨批注与精修工作室防代写守卫同源', () => {
  it('锚点上限与改写比上限与 studio-critique-skill 完全一致', () => {
    expect(critiqueAnchorCap).toBe(studioCritiqueAnchorCap);
    expect(critiqueAnchorCap).toBe(3);
    expect(critiqueRewriteRatioLimit).toBe(studioCritiqueRewriteRatioLimit);
    expect(critiqueRewriteRatioLimit).toBe(0.25);
  });

  it('全文代写违禁短语清单一致，避免两套红笔口径漂移', () => {
    expect([...critiqueBannedPhrases]).toEqual([...studioCritiqueBannedPhrases]);
  });
});
