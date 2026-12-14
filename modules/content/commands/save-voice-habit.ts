import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import habit from '../facts/voice-habit.ts';
import { parseStudioProject, studioProjectId, studioProjectType, voiceHabitId } from '../views/critique-project.ts';
import { pageId, record, revision } from '../views/parse.ts';

function parse(value: unknown) {
  const raw = record(value);
  const data = habit.schema.parse(raw.data);
  const id = pageId(raw.id);
  if (id !== voiceHabitId(data.id)) throw new Error('习气标识不一致。');
  return { id, data, expectedRev: raw.expectedRev === 0 ? 0 as const : revision(raw.expectedRev) };
}

export default defineCommand({
  type: 'content.saveVoiceHabit', destructive: true, requiredPurpose: 'storage', schema: { parse },
  async write(ctx, { id, data, expectedRev }): Promise<readonly FactWrite[]> {
    for (const projectId of data.evidenceProjectIds) {
      const project = await ctx.read.fact(studioProjectId(projectId), { mode: 'following', requirePurpose: 'teaching' });
      if (project.type !== studioProjectType || parseStudioProject(project.value).id !== projectId) throw new Error('请重新选择获准使用的作品。');
    }
    if (!expectedRev) return [{ kind: 'create', id, factType: habit.type, purpose: ['storage'], sticky: true, data }];
    const prior = await ctx.read.fact(id, { mode: 'following' });
    if (prior.type !== habit.type || prior.ref.rev !== expectedRev) throw new Error('表达习气版本已变更。');
    return [{ kind: 'correct', id, expectedRev, data }];
  },
});
