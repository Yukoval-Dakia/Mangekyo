import { factId, type FactId, type Revision, type Tick } from '@mangekyo/kernel';
import {
  isNonEmptyString, isPositiveRevision, isTick, isUlid, ITEM_ID_PATTERN, optionalRecord, textValue,
  utcTimestamp,
} from './validation.ts';
import { object } from './study-values.ts';

export const targetedActionType = 'activity.targetedAction';
export const prepareTargetedActionCommand = 'activity.prepareTargetedAction';
export const issueTargetedActionCommand = 'activity.issueTargetedAction';

export const targetedActionKinds = ['micro_paper', 'isomorphic_variant', 'targeted_classroom'] as const;
export type TargetedActionKind = (typeof targetedActionKinds)[number];
export const targetedActionStages = ['candidate', 'issued', 'withdrawn'] as const;
export type TargetedActionStage = (typeof targetedActionStages)[number];
export const targetedItemRelations = ['same_concept', 'variant_of', 'same_archetype'] as const;
export type TargetedItemRelation = (typeof targetedItemRelations)[number];

export type TargetedVersionRef = Readonly<{
  id: FactId;
  rev: Revision;
  accessEpoch: Tick;
}>;

export type TargetedSurfaceRef = Readonly<{
  kind: 'paper' | 'classroom' | 'material';
  id: FactId;
  rev: Revision;
  itemId?: string;
  href: string;
}>;

export type TargetedAnchor = Readonly<{
  paperId: FactId;
  paperRev: Revision;
  paperAccessEpoch: Tick;
  attemptId: FactId;
  attemptRev: Revision;
  attemptAccessEpoch: Tick;
  itemId: string;
  sourceQuestionRef?: TargetedVersionRef;
  conceptIds: readonly FactId[];
  surface: TargetedSurfaceRef;
}>;

export type TargetedCandidateItem = Readonly<{
  questionId: FactId;
  rev: Revision;
  accessEpoch: Tick;
  relation: TargetedItemRelation;
  edgeId?: FactId;
  edgeRev?: Revision;
  edgeAccessEpoch?: Tick;
}>;

export type TargetedClassroomDraft = Readonly<{
  topic: string;
  minutes: number;
  conceptIds: readonly FactId[];
  rationale?: string;
  currentObject?: Readonly<{
    kind: 'page' | 'material' | 'attempt';
    id: FactId;
    rev: Revision;
    accessEpoch: Tick;
    itemId?: string;
  }>;
}>;

export type TargetedIssuance =
  | Readonly<{ kind: 'paper'; paperId: FactId; paperRev: Revision; issuedAt: string; href: string }>
  | Readonly<{
      kind: 'classroom';
      classroomId: FactId;
      sessionId: FactId;
      classroomRev: Revision;
      issuedAt: string;
      href: string;
    }>;

export type TargetedBasisRef = Readonly<{
  id: FactId;
  rev: Revision;
  accessEpoch: Tick;
  type: string;
}>;

export type TargetedAction = Readonly<{
  version: 1;
  kind: TargetedActionKind;
  stage: TargetedActionStage;
  title: string;
  anchor: TargetedAnchor;
  items?: readonly TargetedCandidateItem[];
  classroomDraft?: TargetedClassroomDraft;
  issuance: TargetedIssuance | null;
  basis: readonly TargetedBasisRef[];
  createdAt: string;
  turnId?: FactId;
}>;

function reqUlid(value: unknown, label: string): FactId {
  if (typeof value !== 'string' || !isUlid(value)) throw new Error(`${label}标识无效。`);
  return factId(value);
}

function reqRev(value: unknown, label: string): Revision {
  if (!isPositiveRevision(value)) throw new Error(`${label}版本无效。`);
  return value as Revision;
}

function reqEpoch(value: unknown, label: string): Tick {
  if (!isTick(value)) throw new Error(`${label}代次无效。`);
  return value;
}

function reqItemId(value: unknown): string {
  if (typeof value !== 'string' || !ITEM_ID_PATTERN.test(value)) throw new Error('锚点题位标识无效。');
  return value;
}

function reqText(value: unknown, label: string, limit: number): string {
  return textValue(value, () => new Error(`${label}无效。`), { limit });
}

function parseVersionRef(value: unknown, label: string): TargetedVersionRef {
  const row = object(value);
  return {
    id: reqUlid(row.id, label),
    rev: reqRev(row.rev, label),
    accessEpoch: reqEpoch(row.accessEpoch, label),
  };
}

function parseConceptIds(value: unknown, max: number): readonly FactId[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('知识点列表无效。');
  const ids = value.map(v => reqUlid(v, '知识点'));
  if (new Set(ids).size !== ids.length) throw new Error('知识点标识重复。');
  return ids;
}

function parseSurfaceRef(value: unknown): TargetedSurfaceRef {
  const row = object(value);
  const kind = row.kind;
  if (kind !== 'paper' && kind !== 'classroom' && kind !== 'material') {
    throw new Error('目标表面类型无效。');
  }
  const href = reqText(row.href, '表面路径', 240);
  if (!href.startsWith('/')) throw new Error('表面路径须为站内路径。');
  return {
    kind,
    id: reqUlid(row.id, '表面对象'),
    rev: reqRev(row.rev, '表面对象'),
    ...(row.itemId === undefined ? {} : { itemId: reqItemId(row.itemId) }),
    href,
  };
}

function parseAnchor(value: unknown): TargetedAnchor {
  const row = object(value);
  return {
    paperId: reqUlid(row.paperId, '原卷'),
    paperRev: reqRev(row.paperRev, '原卷'),
    paperAccessEpoch: reqEpoch(row.paperAccessEpoch, '原卷'),
    attemptId: reqUlid(row.attemptId, '原答'),
    attemptRev: reqRev(row.attemptRev, '原答'),
    attemptAccessEpoch: reqEpoch(row.attemptAccessEpoch, '原答'),
    itemId: reqItemId(row.itemId),
    ...(row.sourceQuestionRef === undefined
      ? {}
      : { sourceQuestionRef: parseVersionRef(row.sourceQuestionRef, '原题') }),
    conceptIds: parseConceptIds(row.conceptIds ?? [], 12),
    surface: parseSurfaceRef(row.surface),
  };
}

function parseCandidateItem(value: unknown): TargetedCandidateItem {
  const row = object(value);
  const relation = row.relation;
  if (!targetedItemRelations.includes(relation as TargetedItemRelation)) {
    throw new Error('候选题目关联类型无效。');
  }
  const hasEdge = row.edgeId !== undefined || row.edgeRev !== undefined || row.edgeAccessEpoch !== undefined;
  return {
    questionId: reqUlid(row.questionId, '候选题目'),
    rev: reqRev(row.rev, '候选题目'),
    accessEpoch: reqEpoch(row.accessEpoch, '候选题目'),
    relation: relation as TargetedItemRelation,
    ...(hasEdge
      ? {
          edgeId: reqUlid(row.edgeId, '知识边'),
          edgeRev: reqRev(row.edgeRev, '知识边'),
          edgeAccessEpoch: reqEpoch(row.edgeAccessEpoch, '知识边'),
        }
      : {}),
  };
}

function parseClassroomDraft(value: unknown): TargetedClassroomDraft {
  const row = object(value);
  const minutes = row.minutes;
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 5 || minutes > 90) {
    throw new Error('靶向课堂时长须为 5–90 分钟。');
  }
  const conceptIds = parseConceptIds(row.conceptIds ?? [], 12);
  let currentObject: TargetedClassroomDraft['currentObject'];
  if (row.currentObject !== undefined) {
    const obj = object(row.currentObject);
    const kind = obj.kind;
    if (kind !== 'page' && kind !== 'material' && kind !== 'attempt') {
      throw new Error('课堂挂载对象类型无效。');
    }
    if (obj.itemId !== undefined && kind !== 'attempt') {
      throw new Error('仅作答挂载对象可指定题位。');
    }
    currentObject = {
      kind,
      id: reqUlid(obj.id, '课堂对象'),
      rev: reqRev(obj.rev, '课堂对象'),
      accessEpoch: reqEpoch(obj.accessEpoch, '课堂对象'),
      ...(obj.itemId === undefined ? {} : { itemId: reqItemId(obj.itemId) }),
    };
  }
  if (!conceptIds.length && !currentObject) {
    throw new Error('靶向课堂至少需要一个获准知识点或材料对象。');
  }
  return {
    topic: reqText(row.topic, '课堂主题', 160),
    minutes,
    conceptIds,
    ...(row.rationale === undefined ? {} : { rationale: reqText(row.rationale, '备课说明', 240) }),
    ...(currentObject ? { currentObject } : {}),
  };
}

export function parseTargetedIssuance(value: unknown): TargetedIssuance {
  const row = object(value);
  const issuedAt = utcTimestamp(row.issuedAt, () => new Error('发放时间无效。'), true);
  const href = reqText(row.href, '发放路径', 240);
  if (!href.startsWith('/')) throw new Error('发放路径须为站内路径。');
  if (row.kind === 'paper') {
    return {
      kind: 'paper',
      paperId: reqUlid(row.paperId, '发放试卷'),
      paperRev: reqRev(row.paperRev, '发放试卷'),
      issuedAt,
      href,
    };
  }
  if (row.kind === 'classroom') {
    return {
      kind: 'classroom',
      classroomId: reqUlid(row.classroomId, '发放课堂'),
      sessionId: reqUlid(row.sessionId, '课堂会话'),
      classroomRev: reqRev(row.classroomRev, '发放课堂'),
      issuedAt,
      href,
    };
  }
  throw new Error('发放载体类型无效。');
}

function parseBasis(value: unknown): readonly TargetedBasisRef[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) {
    throw new Error('靶向行动依据清单无效。');
  }
  return value.map(entry => {
    const row = object(entry);
    if (!isNonEmptyString(row.type) || row.type.length > 80) throw new Error('依据事实类型无效。');
    return {
      id: reqUlid(row.id, '依据事实'),
      rev: reqRev(row.rev, '依据事实'),
      accessEpoch: reqEpoch(row.accessEpoch, '依据事实'),
      type: row.type,
    };
  });
}

export function targetedAction(input: unknown): TargetedAction {
  const row = object(input);
  if (row.version !== 1) throw new Error('靶向行动版本无效。');
  const kind = row.kind;
  if (!targetedActionKinds.includes(kind as TargetedActionKind)) {
    throw new Error('靶向行动类型无效。');
  }
  const stage = row.stage;
  if (!targetedActionStages.includes(stage as TargetedActionStage)) {
    throw new Error('靶向行动阶段无效。');
  }
  const anchor = parseAnchor(row.anchor);
  const issuance = row.issuance === null ? null : parseTargetedIssuance(row.issuance);
  if (stage === 'candidate' && issuance !== null) {
    throw new Error('候选阶段不能携带发放回执。');
  }
  if (stage === 'issued' && issuance === null) {
    throw new Error('已发放状态必须绑定真实发放回执。');
  }
  if (stage === 'issued' && issuance) {
    if (kind === 'targeted_classroom' && issuance.kind !== 'classroom') {
      throw new Error('靶向课堂必须绑定真实课堂发放。');
    }
    if (kind !== 'targeted_classroom' && issuance.kind !== 'paper') {
      throw new Error('微卷或变式必须绑定真实试卷发放。');
    }
  }
  let items: readonly TargetedCandidateItem[] | undefined;
  let classroomDraft: TargetedClassroomDraft | undefined;
  if (kind === 'targeted_classroom') {
    if (row.items !== undefined) throw new Error('靶向课堂不接受题组列表。');
    classroomDraft = parseClassroomDraft(row.classroomDraft);
  } else {
    if (row.classroomDraft !== undefined) throw new Error('微卷或变式不接受课堂草案。');
    if (!Array.isArray(row.items) || row.items.length < 1 || row.items.length > 5) {
      throw new Error('靶向微卷或同构变式须包含 1–5 道合格题目。');
    }
    items = row.items.map(parseCandidateItem);
    if (new Set(items.map(item => item.questionId)).size !== items.length) {
      throw new Error('候选题目不能重复。');
    }
    if (kind === 'isomorphic_variant' && items.some(item => item.relation !== 'variant_of')) {
      throw new Error('同构变式候选须绑定有效变式边。');
    }
  }
  const basis = parseBasis(row.basis);
  const createdAt = utcTimestamp(row.createdAt, () => new Error('创建时间无效。'), true);
  return {
    version: 1,
    kind: kind as TargetedActionKind,
    stage: stage as TargetedActionStage,
    title: reqText(row.title, '行动标题', 160),
    anchor,
    ...(items ? { items } : {}),
    ...(classroomDraft ? { classroomDraft } : {}),
    issuance,
    basis,
    createdAt,
    ...(row.turnId === undefined ? {} : { turnId: reqUlid(row.turnId, '对话回合') }),
  };
}

export function prepareTargetedActionInput(input: unknown) {
  const row = object(input);
  const data = targetedAction(row.data);
  if (data.stage !== 'candidate' || data.issuance !== null) {
    throw new Error('准备命令只能写入 candidate 候选状态。');
  }
  return { id: reqUlid(row.id, '靶向行动'), data };
}

export function issueTargetedActionInput(input: unknown) {
  const row = object(input);
  const expectedRev = reqRev(row.expectedRev, '靶向行动');
  const issuance = parseTargetedIssuance(row.issuance);
  const id = reqUlid(row.id, '靶向行动');
  return { id, expectedRev, issuance };
}

export function isTargetedActionValue(value: unknown): value is TargetedAction {
  const rec = optionalRecord(value);
  if (!rec || rec.version !== 1) return false;
  try {
    targetedAction(rec);
    return true;
  } catch {
    return false;
  }
}
