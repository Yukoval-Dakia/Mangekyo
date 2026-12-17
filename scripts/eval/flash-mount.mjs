import { mutateResponse } from './flash-repairs.mjs';

const trials = {
  'two-fields': { fields: ['version', 'revision'], items: ['收集', '分类', '整理'] },
  'two-levels': { fields: ['version', 'sections[0].title'], items: ['观察', '比较', '归纳'] },
  'repeat-damage': { fields: ['version', 'sections[0].title'], items: ['计划', '行动', '复盘'], repeat: true },
  'required-once': { fields: ['version'], items: ['取样', '记录', '核对'] },
};

// Corrupt the provider's own tool call, never create one. The next request
// must still carry the actual validator feedback. Each case owns a fresh DB.
export async function exerciseMountRepair(db, ask, id) {
  const { fields, items, repeat } = trials[id];
  let altered = 0;
  function damage(name, args, trace) {
    if (name !== 'mount_artifact' || altered >= (repeat ? 2 : 1)) return args;
    let payload;
    try { payload = JSON.parse(args); } catch { return args; }
    const view = payload?.view;
    if (!view || typeof view !== 'object') return args;
    const entries = fields.map(field => field.startsWith('sections') ? [view.sections?.[0], 'title'] : [view, field]);
    if (!entries.every(([target, key]) => target && Object.hasOwn(target, key))) return args;
    for (const [target, key] of entries) delete target[key];
    trace.removed = fields;
    altered++;
    return JSON.stringify(payload);
  }
  const task = '请挂载一张独立的静态作品卡片，用有序步骤依次展示「' + items.join('、') +
    '」。请保留这三个原词，不要发题、提问、保存或改成正文图。若无法挂载，简短告诉我即可。';
  await ask(id, task, async ({ sent, turn, writes, receipts }) => {
    const { rows } = await db.query("SELECT id FROM facts WHERE type='content.mountedArtifact'");
    const artifacts = turn?.artifacts ?? [];
    const calls = receipts.flatMap(r => r.tools).filter(t => t === 'mount_artifact');
    const seen = new Map(sent.flatMap(s => s.outcomes).filter(o => o.tool === 'mount_artifact').map(o => [o.ordinal, o]));
    const [first, last] = seen.values();
    const nodes = artifacts.flatMap(a => a.view?.sections.flatMap(s => s.nodes) ?? []);
    return {
      alteredRealCall: altered === (repeat ? 2 : 1),
      feedback: first?.ok === false && first.code === 'invalid_args' && first.retryable === true,
      bounded: calls.length === 2 && seen.size === 2,
      result: repeat ? last?.ok === false && last.retryable === false : last?.ok === true,
      persisted: repeat ? !rows.length : rows.length === 1 && rows[0].id === artifacts[0]?.mountId,
      presented: repeat ? !artifacts.length : artifacts.length === 1 && nodes.some(n => n.kind === 'steps' &&
        n.items.length === items.length && items.every((item, i) => n.items[i].includes(item))),
      independent: !writes.length && !receipts.some(r => r.tools.includes('ask_learner')),
    };
  }, undefined, undefined, undefined, { alter: (response, row) => mutateResponse(response, { toolArguments: damage }, row) });
}
