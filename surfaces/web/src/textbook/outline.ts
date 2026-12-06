import type { Block, Body } from './contract.ts';

export const REF_ROLES = { work: '我的旧作', question: '关联题目', citation: '资料来源' } as const;
export const relatedLabel = (target: 'work' | 'question') => (target === 'work' ? '相关旧作' : '相关题目');

export function blockTitle(body: Body): string {
  switch (body.kind) {
    case 'text': return body.text;
    case 'formula': return body.latex;
    case 'table': return body.rows.flat().join('　');
    case 'image': return body.alt;
    case 'list': return body.order === 'number' ? '步骤列表' : '要点列表';
    case 'related': return `${relatedLabel(body.target)} · ${body.allOf.map(c => c.id).join('、')}`;
    case 'reference': return REF_ROLES[body.role];
    case 'interaction': return typeof body.view.title === 'string' && body.view.title.trim() ? body.view.title : '交互图解';
  }
}

export function outline(blocks: readonly Block[]) {
  const children = new Map<string | null, Block[]>();
  for (const block of blocks) {
    const group = children.get(block.parentId);
    if (group) group.push(block);
    else children.set(block.parentId, [block]);
  }
  const flatten = (parent: string | null, depth: number): { block: Block; depth: number }[] =>
    (children.get(parent) ?? []).flatMap(block => [{ block, depth }, ...flatten(block.id, depth + 1)]);
  return { children, entries: flatten(null, 0) };
}
