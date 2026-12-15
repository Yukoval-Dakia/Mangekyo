import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import activity from '../facts/surface-activity.ts';
import offering from '../facts/offering.ts';
import { fields } from '../facts/offering/contract.ts';
import { toJson } from '../facts/shared/values.ts';
import { claimType, structuredClaim } from '../views/claim.ts';
import { recordSurfaceActivity } from '../views/surface-activity.ts';

export default defineCommand({
  type: recordSurfaceActivity, destructive: true, requiredPurpose: 'storage',
  schema: { parse(value: unknown) {
    const { id, data } = fields(value, ['id', 'data']);
    if (typeof id !== 'string') throw new Error('缺少呈递回执编号。');
    return { id: factId(id), data: activity.schema.parse(data) };
  } },
  async write(ctx, { id, data }) {
    const writes: FactWrite[] = [{ kind: 'create', id, factType: activity.type, data: toJson(data), purpose: ['storage'] }];
    if (data.action === 'later' || data.action === 'reject') {
      const current = await ctx.read.fact(data.id, { mode: 'following' });
      const value = offering.schema.parse(current.value);
      if (current.type !== offering.type || current.ref.rev !== data.revision || value.status !== 'active')
        throw new Error('呈递版次冲突。');
      const reopen = data.reopenAt === null ? { kind: 'learner_request' } : { kind: 'at', at: new Date(data.reopenAt).toISOString() };
      const directive = structuredClaim({
        authority: 'directive', category: 'refusal', origin: 'learner', action: 'remember',
        refusal: { goal: value.goal, intent_key: value.intentKey, reopen_condition: reopen },
        text: data.action === 'later' ? '暂缓这项呈递' : '以后别再推荐这项内容',
        scope: { kind: 'general' }, supersedes: null, valid_until: null, evidence_refs: [], source_ids: [id],
      });
      writes.push({ kind: 'create', id: data.directiveId, factType: claimType, data: toJson(directive), purpose: ['storage', 'teaching'] });
    }
    return writes;
  },
});
