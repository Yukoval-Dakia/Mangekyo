import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { applyStudioProjectAction, parseStudioProject, studioProjectId, studioProjectType } from '../views/critique-project.ts';
import { pageId, record, requireIso, revision, text } from '../views/parse.ts';

function parse(value: unknown) {
  const raw = record(value);
  const action = record(raw.action);
  const projectId = text(action.id, '作品标识').trim();
  const id = pageId(raw.id);
  if (studioProjectId(projectId) !== id) throw new Error('作品标识不一致。');
  const expectedRev = raw.expectedRev === 0 ? 0 as const : revision(raw.expectedRev);
  if ((action.op === 'create') !== (expectedRev === 0)) throw new Error('请核对作品版本。');
  return { id, projectId, expectedRev, action, now: requireIso(raw.now, '操作时间') };
}

export default defineCommand({
  type: 'content.editStudioProject', destructive: true, requiredPurpose: 'teaching', schema: { parse },
  async write(ctx, { id, projectId, expectedRev, action, now }): Promise<readonly FactWrite[]> {
    const prior = expectedRev ? await ctx.read.fact(id, { mode: 'following' }) : undefined;
    if (prior && (prior.type !== studioProjectType || prior.ref.rev !== expectedRev)) throw new Error('作品版本已变更。');
    const current = prior && parseStudioProject(prior.value);
    if (current && current.id !== projectId) throw new Error('未找到目标作品。');
    // Only domain operations can change the document. Critique validates the
    // combined feedback and each annotation with noFullRewriteGuard.
    const data = applyStudioProjectAction(current, action, now, projectId);
    if (!expectedRev) return [{ kind: 'create', id, factType: studioProjectType, purpose: data.purpose, sticky: true, data }];
    return [{ kind: 'correct', id, expectedRev, data }];
  },
});
