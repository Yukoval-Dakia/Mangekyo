import { normalizeKnowledgeName, parseKnowledgeEntity } from '../../views/knowledge-entity.ts';
import { parseEdgeClaim, sourceUse } from '../../views/knowledge-edge.ts';
import {
  choice, compact, contentInvalid, fields, list, opt, pageId, record, revision, text, tick,
} from '../../views/parse.ts';

export function parseCreateKnowledgeEntity(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'entity', 'purpose', 'resolution', 'summary', 'restore', 'assetExists', 'nameSticky');
  const entity = parseKnowledgeEntity(value.entity);
  if (entity.merged_into !== null) throw contentInvalid('请通过合并命令建立实体重定向。');
  const purpose = choice(value.purpose ?? 'storage', ['storage', 'teaching'] as const, '规范实体用途');
  const resolution = record(value.resolution);
  fields(resolution, 'decision', 'reason', 'candidates', 'sourceUses');
  if (resolution.decision !== 'no-match') throw contentInvalid('已有匹配时应连接现有实体。');
  const candidates = list(resolution.candidates).map(sourceUse);
  const sources = list(resolution.sourceUses).map(sourceUse);
  if (candidates.length > 32 || !sources.length || sources.length > 32) {
    throw contentInvalid('规范实体需要已打开的来源和有界的候选集合。');
  }
  const summary = value.summary == null ? undefined : text(value.summary, '概念摘要', true).trim();
  if (summary && summary.length > 600) throw contentInvalid('概念摘要超过 600 字。');
  return {
    id: pageId(value.id), entity, purpose, candidates, sources, reason: text(resolution.reason, '无匹配依据'),
    ...compact({ summary: summary || undefined }), restore: value.restore === true,
    assetExists: value.assetExists === true, nameSticky: value.nameSticky === true,
  };
}

export function parseMergeKnowledgeEntity(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'into', 'targetRev');
  const id = pageId(value.id);
  const into = pageId(value.into);
  if (id === into) throw contentInvalid('规范实体不能合并到自身。');
  return { id, expectedRev: revision(value.expectedRev), into, targetRev: revision(value.targetRev) };
}

function parseReattachment(input: unknown) {
  const value = record(input);
  fields(value, 'edge', 'childId', 'evidence');
  const evidence = list(value.evidence).map(sourceUse);
  if (!evidence.length || evidence.length > 16) throw contentInvalid('每条重挂关系需要 1–16 项细分依据。');
  return { edge: sourceUse(value.edge), childId: pageId(value.childId), evidence };
}

function parseReason(raw: unknown, label: string, maxLength = 1000): string {
  const cleaned = text(raw, label).trim();
  if (cleaned.length > maxLength) throw contentInvalid(`${label}过长。`);
  return cleaned;
}

export function parseGraphEvolution(input: unknown) {
  const { action, ...change } = record(input);
  if (action === 'merge') return { action, ...parseMergeKnowledgeEntity(change) } as const;
  if (action === 'update_edge') {
    fields(
      change, 'id', 'expectedRev', 'expectedAccessEpoch', 'purpose', 'edge', 'reason', 'existingPrerequisiteEdgeIds',
    );
    const id = pageId(change.id);
    const expectedRev = revision(change.expectedRev);
    const purpose = choice(change.purpose ?? 'storage', ['storage', 'teaching'] as const, '图谱改边用途');
    const edge = parseEdgeClaim(change.edge);
    const reason = parseReason(change.reason, '改边依据', 500);
    const existingPrerequisiteEdgeIds = opt(change.existingPrerequisiteEdgeIds, raw => list(raw).map(pageId));
    if (existingPrerequisiteEdgeIds && existingPrerequisiteEdgeIds.length > 128) {
      throw contentInvalid('已有先修边校验集合超过上限。');
    }
    return {
      action, id, expectedRev, purpose, edge, reason,
      ...compact({
        expectedAccessEpoch: opt(change.expectedAccessEpoch, tick),
        existingPrerequisiteEdgeIds,
      }),
    } as const;
  }
  if (action === 'withdraw_edge') {
    fields(change, 'id', 'expectedRev', 'expectedAccessEpoch', 'reason');
    return {
      action,
      id: pageId(change.id),
      expectedRev: revision(change.expectedRev),
      reason: parseReason(change.reason, '撤边依据', 500),
      ...compact({ expectedAccessEpoch: opt(change.expectedAccessEpoch, tick) }),
    } as const;
  }
  if (action !== 'split') throw contentInvalid('请选择合并、拆分、改边或撤边操作。');
  fields(change, 'id', 'expectedRev', 'purpose', 'children', 'reattachments', 'reason');
  const id = pageId(change.id);
  const purpose = choice(change.purpose ?? 'storage', ['storage', 'teaching'] as const, '图谱演化用途');
  const reason = parseReason(change.reason, '拆分依据', 1000);
  const children = list(change.children).map(entry => {
    const child = record(entry);
    fields(child, 'id', 'entity', 'resolution');
    return parseCreateKnowledgeEntity({ ...child, purpose });
  });
  const childIds = new Set(children.map(child => child.id));
  if (children.length < 2 || children.length > 16 || childIds.has(id) || childIds.size !== children.length ||
      children.some(child => child.entity.kind !== children[0]?.entity.kind)) {
    throw contentInvalid('拆分需要 2–16 个同类的新实体身份。');
  }
  const names = children.flatMap(({ entity }) => [entity.canonicalName, ...entity.aliases].map(normalizeKnowledgeName));
  if (new Set(names).size !== names.length) throw contentInvalid('子概念之间的规范名称和别名不能重复。');
  const reattachments = list(change.reattachments ?? []).map(parseReattachment);
  if (reattachments.length > 32 || new Set(reattachments.map(item => item.edge.id)).size !== reattachments.length ||
      reattachments.some(item => !childIds.has(item.childId))) {
    throw contentInvalid('每条关系仅能重挂到一个本次拆出的子概念。');
  }
  return { action, id, expectedRev: revision(change.expectedRev), purpose, children, reattachments, reason } as const;
}

export type GraphEvolution = ReturnType<typeof parseGraphEvolution>;
