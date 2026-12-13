import { describe, expect, it } from 'vitest';
import {
  critiqueAnchorCap, critiqueBannedPhrases,
} from '../../modules/activity/views/assessment-values.ts';
import {
  studioCritiqueAnchorCap, studioCritiqueBannedPhrases, studioCritiqueSkillSpec,
} from './skills/studio-critique-skill.ts';

describe('MAN-107 开放作答双轨批注与精修工作室防代写守卫同源', () => {
  it('120 字短稿允许三条有针对性的批注', () => {
    const draftBody = '风吹过河岸，树影摇曳'.repeat(12);
    expect(draftBody).toHaveLength(120);
    const annotations = ['风吹过', '河岸', '树影'].map(quote => ({
      quote, observation: '这处描写的观察视角还有些模糊。', promptQuestion: '可以从谁的视角观察这里？',
    }));
    const result = studioCritiqueSkillSpec.parse({ annotations }, '', {
      action: 'layered_critique', projectKind: 'essay', title: '河边', briefGoal: '描写', draftBody,
    });
    expect(result).toMatchObject({ annotations: annotations.map(a => expect.objectContaining(a)) });
  });

  it('锚点上限与 studio-critique-skill 完全一致', () => {
    expect(critiqueAnchorCap).toBe(studioCritiqueAnchorCap);
    expect(critiqueAnchorCap).toBe(3);
  });

  it('全文代写违禁短语清单一致，避免两套红笔口径漂移', () => {
    expect([...critiqueBannedPhrases]).toEqual([...studioCritiqueBannedPhrases]);
  });
});
