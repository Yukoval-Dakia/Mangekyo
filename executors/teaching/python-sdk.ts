import { isRecord, type CanonicalEvidenceSliceV1, type Json } from '@mangekyo/kernel';
import { pythonAttemptSelection } from './python-attempt-selection.ts';
import type { ToolArgs } from './learning-tools.ts';

export const sdkMethods = {
  attempts: ['since', 'subject', 'paper_ids', 'cursor'],
  forgetting_risks: ['horizon_hours'],
  kg_prereqs: ['kc_id', 'depth', 'cursor'],
  questions: ['kc_ids', 'answer_exposed', 'limit', 'cursor'],
  evidence_slice: ['exam_pacing', 'since', 'paper_ids', 'exam_pacing_items', 'cursor'],
} as const;

export type PythonRead = { method: keyof typeof sdkMethods; args: ToolArgs };
export type PythonReadValue = Json | CanonicalEvidenceSliceV1;
export const pythonPrerequisiteKinds = ['prereq_of', 'prerequisite', 'successor'] as const;
type ConceptNode = { id: string; rev: number; title: string };
type PrerequisiteNode = ConceptNode & { hop: number };
type Endpoint = { fact: Pick<ConceptNode, 'id' | 'rev'> };
type PrerequisiteEdge = { id: string; rev: number; from: Endpoint; to: Endpoint; kind: string; scope: string };
type PrerequisiteBranch = {
  conceptRef: Endpoint; results: PrerequisiteNode[]; edges: readonly PrerequisiteEdge[];
  truncated: boolean; incomplete?: boolean; nextSkipEdges?: number;
};

const prerequisiteEdge = (e: PrerequisiteEdge) => ({
  id: e.id, rev: e.rev, from: e.from.fact.id, from_rev: e.from.fact.rev, to: e.to.fact.id, to_rev: e.to.fact.rev, kind: e.kind, scope: e.scope,
});

export async function pythonPrerequisites(
  id: string, depth: number,
  read: (
    direction: 'inbound' | 'outbound',
    select: (source: ConceptNode, fact: unknown, hop: number) => PrerequisiteNode | undefined,
    fits: (edge: PrerequisiteEdge, result: PrerequisiteNode) => boolean,
    skipEdges: number,
  ) => Promise<PrerequisiteBranch | undefined>,
  page?: { inboundSkip: number; outboundSkip: number },
) {
  const inSkip = page?.inboundSkip ?? 0;
  const outSkip = page?.outboundSkip ?? 0;
  const branch = async (direction: 'inbound' | 'outbound', skip: number): Promise<PrerequisiteBranch | undefined> => {
    if (skip < 0) return { conceptRef: { fact: { id, rev: 1 } }, results: [], edges: [], truncated: false };
    return read(direction, ({ id, rev, title }, _fact, hop) => hop > 0 ? { id, rev, title, hop } : undefined,
      () => true, skip);
  };
  const prerequisites = await branch('inbound', inSkip);
  if (!prerequisites) return { state: 'missing-root' } as const;
  const successors = await branch('outbound', outSkip);
  if (!successors) return { state: 'unavailable' } as const;
  const rootRev = inSkip >= 0 ? prerequisites.conceptRef.fact.rev : successors.conceptRef.fact.rev;
  const edges = new Map([...prerequisites.edges, ...successors.edges].map(edge => [edge.id, prerequisiteEdge(edge)]));
  const truncated = prerequisites.truncated || successors.truncated;
  const nextInboundSkip = prerequisites.truncated && prerequisites.nextSkipEdges !== undefined
    ? prerequisites.nextSkipEdges : -1;
  const nextOutboundSkip = successors.truncated && successors.nextSkipEdges !== undefined
    ? successors.nextSkipEdges : -1;
  const hasMore = (nextInboundSkip >= 0 && nextInboundSkip > inSkip) ||
    (nextOutboundSkip >= 0 && nextOutboundSkip > outSkip);
  return {
    state: 'ready' as const,
    ...(hasMore ? { nextPage: { inboundSkip: nextInboundSkip, outboundSkip: nextOutboundSkip } } : {}),
    value: {
      kc_id: id, rev: rootRev, depth, scope: 'authorized', edge_kinds: [...pythonPrerequisiteKinds],
      prerequisites: prerequisites.results, successors: successors.results, edges: [...edges.values()],
      truncated, incomplete: truncated,
    },
  };
}

const text = { type: 'string', minLength: 1, maxLength: 160 } as const;
const cursorSchema = { type: 'string', minLength: 1, maxLength: 512 } as const;
const ids = { type: 'array', items: text, minItems: 1, maxItems: 30 } as const;
const sdkFields = {
  since: { ...text, format: 'date-time' }, subject: text, paper_ids: ids,
  cursor: cursorSchema,
  exam_pacing: { type: 'boolean', description: 'true 返回整卷时长和已结算的正式全卷分。' },
  exam_pacing_items: { type: 'boolean', description: 'true 返回整卷时长和已归档的逐题停留、跳过及回访。' },
  horizon_hours: { type: 'integer', minimum: 1, maximum: 168 },
  kc_id: text, depth: { type: 'integer', minimum: 1, maximum: 3 },
  kc_ids: { ...ids, description: '任一指定知识点与题目的直接、当前获准图谱关系。' },
  answer_exposed: { type: 'boolean', description: 'false 只匹配本系统能核对曝光出口的独立新练习，true 只匹配经授权的实际答案展示。未知题项不进入布尔筛选，coverage 标记证据缺口。' },
  limit: { type: 'integer', minimum: 1, maximum: 30 },
} as const;

export const sandboxFields = {
  code: { type: 'string', minLength: 1, maxLength: 20_000 },
  attempts: pythonAttemptSelection,
  inputs: { type: 'array', maxItems: 8, items: { type: 'string' } },
  reads: { type: 'array', maxItems: 8, items: { oneOf: Object.entries(sdkMethods).map(([method, fields]) => ({
    type: 'object', required: ['method', 'args'], additionalProperties: false, properties: {
      method: { type: 'string', enum: [method] },
      args: { type: 'object', additionalProperties: false, ...(method === 'kg_prereqs' && { required: ['kc_id'] }),
        properties: Object.fromEntries(fields.map(field => [field, sdkFields[field]])) },
    },
  })) } },
};

function validField(field: keyof typeof sdkFields, value: unknown): boolean {
  const schema = sdkFields[field];
  if (schema.type === 'string') {
    const maxLen = 'maxLength' in schema ? schema.maxLength : text.maxLength;
    return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen
      && (field !== 'since' || (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value))));
  }
  if (schema.type === 'array') return Array.isArray(value) && value.length >= ids.minItems && value.length <= ids.maxItems && value.every(id => validField('kc_id', id)) && new Set(value).size === value.length;
  if (schema.type === 'integer') return typeof value === 'number' && Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
  return typeof value === 'boolean';
}

export function pythonReads(input: unknown): readonly PythonRead[] | undefined {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 8) return;
  const result: PythonRead[] = [];
  for (const item of input) {
    if (!isRecord(item) || Object.keys(item).length !== 2 || typeof item.method !== 'string' || !Object.hasOwn(sdkMethods, item.method) || !isRecord(item.args)) return;
    const method = item.method as PythonRead['method'], fields: readonly string[] = sdkMethods[method];
    if (method === 'kg_prereqs' && !Object.hasOwn(item.args, 'kc_id')) return;
    if (Object.entries(item.args).some(([k, v]) => !fields.includes(k) || !validField(k as keyof typeof sdkFields, v))) return;
    result.push({ method, args: item.args });
  }
  return result;
}
