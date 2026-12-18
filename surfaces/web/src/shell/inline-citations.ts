import {
  extractCitedIds,
  stripCitationsText,
  stripPendingCiteTail,
  transformCitationsToMarkdown,
} from '@mangekyo/presentation-runtime/inline-citations';
import { isCarePauseTurn, type Turn, type TurnWorkspaceWitness } from '../api';
import { isUlid } from '../shared/safe-values';

export { stripCitationsText, stripPendingCiteTail, transformCitationsToMarkdown };

const SKIP_WITNESS_TYPES = new Set([
  'activity.studyTurn', 'companion.researchSettings', 'companion.researchRequest',
  'plan.rule', 'plan.ruleRevision', 'companion.modelRoute', 'companion.usageLedger',
]);

const WITNESS_TYPE_LABELS: Record<string, string> = {
  'capture.intakeDocument': '原件', 'activity.intakeDocument': '原件', 'capture.source': '原件',
  'capture.externalObservation': '外部来源更新', 'capture.externalSelection': '已选来源',
  'capture.paperIssuance': '试卷', 'capture.paperRun': '做题记录',

  'activity.textMaterial': '原件', 'activity.workbookPaper': '试卷', 'activity.workbookAttempt': '作答',
  'activity.workbookCorrection': '订正', 'activity.workbookPresentation': '试卷展示记录',
  'activity.workspaceEntry': '条目', 'activity.studyRecord': '学习记录', 'activity.organizerNote': '笔记',
  'activity.studyGoal': '目标', 'activity.organizerTask': '任务', 'activity.classroom': '课堂',
  'activity.artifactAction': '互动记录', 'activity.calcArtifact': '计算结果', 'activity.helpExposure': '提示记录',
  'activity.ownWordsTakeaway': '自己的总结', 'activity.passageAnnotation': '批注', 'activity.shadowObservation': '学习观察',
  'activity.practiceCustody': '练习记录', 'activity.practiceSubmission': '练习作答',
  'activity.recallIssuance': '回忆练习', 'activity.recallSubmission': '回忆作答',
  'activity.retentionPaper': '复测卷', 'activity.retentionPosttest': '复测', 'activity.retentionPosttestSubmission': '复测作答',

  'content.asset': '学习资料', 'content.textbookPage': '教材页', 'content.knowledgeEdge': '概念关系',
  'content.textMaterial': '原件', 'content.organizerNote': '笔记', 'content.intakeAnswerReference': '参考答案',
  'content.knowledgeEdgeEvidence': '概念关联依据', 'content.knowledgeName': '知识点名称',
  'content.mountedArtifact': '互动材料', 'content.packetTriage': '材料整理',
  'content.questionMetaDraft': '题目信息草稿', 'content.questionState': '题目状态',
  'content.readingPosition': '阅读进度', 'content.textbookConflict': '教材修订分歧',
  'content.vocabDeck': '词表', 'content.vocabDeckChunk': '词表分组',

  'learner.belief': '认知', 'learner.misconception': '错因', 'learner.cognitiveRebuttal': '掌握度反馈',
  'learner.openQuestion': '待解问题', 'learner.playbook': '学习方法', 'learner.preference': '学习偏好',
  'learner.studyMark': '学习标记', 'learner.vocabCue': '单词提示', 'learner.vocabEncounter': '遇词记录',
  'learner.vocabRehearsal': '单词练习', 'learner.workbookAppealGrade': '复核结果',
  'learner.workbookGradeAppeal': '复核申请', 'learner.workbookSelfEvaluation': '自评',

  'companion.memoryAssertion': '记忆', 'companion.claim': '学习观察', 'companion.feedback': '回复',
  'companion.blackboardEntry': '讨论记录', 'companion.carePause': '关怀暂停',
  'companion.dreamingOutcome': '整理结果', 'companion.inquiryBacklogEntry': '待探究问题',
  'companion.liveOverlayProposal': '课堂建议', 'companion.memoryHold': '记忆设置', 'companion.mistakeCrystal': '错题总结',
  'companion.orchestratorWatch': '跟进记录', 'companion.persona': '同伴风格', 'companion.researchWorksheet': '教研记录',
  'companion.retentionReviewPermission': '复习授权', 'companion.standingDirective': '长期约定',

  'plan.goal': '目标', 'plan.task': '任务', 'plan.organizerTask': '任务', 'plan.alignmentDecision': '计划调整',
  'plan.campaignArc': '阶段计划', 'plan.subjectPosture': '学科安排', 'plan.triagePolicy': '优先顺序', 'predict.forecast': '预测',
};

const WITNESS_KIND_LABELS: Record<string, string> = {
  external: '外部来源', task: '任务', discussion: '对话', page: '笔记', observation: '观察',
  concept: '概念', question: '题目', discipline: '学科', method: '方法', archetype: '题型',
  note: '笔记', textbook: '教材', paper: '试卷', attempt: '作答', material: '原件', memory: '记忆', goal: '目标', misconception: '错因',
};

const typeLabel = (type: string) => Object.hasOwn(WITNESS_TYPE_LABELS, type) ? WITNESS_TYPE_LABELS[type]! : '学习资料';
const isIntake = (type: string) => type === 'capture.intakeDocument' || type === 'activity.intakeDocument';
const isTextMaterial = (type: string) => type === 'activity.textMaterial' || type === 'content.textMaterial';

function witnessBadge(w: TurnWorkspaceWitness) {
  const kind = w.kind?.trim();
  return kind && Object.hasOwn(WITNESS_KIND_LABELS, kind) ? WITNESS_KIND_LABELS[kind]! : typeLabel(w.type);
}

function witnessHref(type: string, id: string, savedMaterial = false, kind?: string): string | null {
  if (type === 'companion.memoryAssertion' || type === 'companion.claim' || type === 'learner.belief') return '/me?section=memory';
  if (type === 'plan.goal' || type === 'activity.studyGoal') return '/me?section=goals';
  if (!isUlid(id)) return null;
  const encoded = encodeURIComponent(id);
  if (isTextMaterial(type) || (isIntake(type) && savedMaterial) || (type === 'capture.source' && kind === 'voice')) {
    return `/materials/saved/${encoded}`;
  }
  if (type === 'activity.workbookPaper') return `/papers/${encoded}`;
  return `/materials/records/${encoded}`;
}

export interface TurnBasisChip {
  readonly key: string;
  readonly badge: string;
  readonly label: string;
  readonly href: string | null;
  readonly id: string;
  readonly readIds?: readonly string[];
  readonly recall?: RecallCitation;
}

export interface RecallCitation {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
}

export interface IndexedCitation extends TurnBasisChip {
  readonly index: number;
}

export interface ResolvedTurnCitations {
  readonly byId: ReadonlyMap<string, IndexedCitation>;
  readonly cited: readonly IndexedCitation[];
  readonly background: readonly TurnBasisChip[];
  readonly all: readonly TurnBasisChip[];
}

function buildTurnBasisChips(turn: Turn) {
  const basis = (turn.workspaceBasis ?? []).filter(w => isUlid(w.id) && w.id !== turn.turnId &&
    Number.isSafeInteger(w.rev) && w.rev > 0 && /^\d+$/.test(w.epoch));
  const titles = new Map<string, string>();
  for (const item of [...turn.reads, ...(turn.writes ?? [])]) {
    if (item.title?.trim() && !titles.has(item.id)) titles.set(item.id, item.title.trim());
  }
  const versions = new Map<string, Map<string, TurnWorkspaceWitness>>();
  for (const w of basis) {
    const seen = versions.get(w.id) ?? new Map<string, TurnWorkspaceWitness>();
    seen.set(JSON.stringify([w.rev, w.epoch]), w);
    versions.set(w.id, seen);
  }
  for (const w of basis) {
    if (!w.id || w.kind === 'memory') continue;
    const title = w.title?.trim() || titles.get(w.id);
    if (!title) continue;
    if (isIntake(w.type)) {
      const id = isUlid(w.materialId) ? w.materialId : w.id;
      if (!titles.has(id)) titles.set(id, title);
    }
    if (!isTextMaterial(w.type) || !isUlid(w.id)) continue;
    titles.set(w.id, title);
  }

  const chips = new Map<string, TurnBasisChip>();
  const readIdsByKey = new Map<string, string[]>();
  const keyById = new Map<string, string | null>();
  const bind = (id: string, key: string) => {
    const previous = keyById.get(id);
    // The wire citation only identifies an id. Never guess which of two visible versions was used.
    keyById.set(id, previous === undefined || previous === key ? key : null);
  };
  const trackReadId = (key: string, candidateId: string) => {
    const list = readIdsByKey.get(key) ?? [];
    if (!list.includes(candidateId)) list.push(candidateId);
    readIdsByKey.set(key, list);
    return list;
  };
  for (const w of basis) {
    const recall = w.kind === 'memory' && isUlid(w.id) && w.rev > 0 && /^\d+$/.test(w.epoch)
      ? { id: w.id, rev: w.rev, epoch: w.epoch } : undefined;
    if (!w.id || (!recall && SKIP_WITNESS_TYPES.has(w.type))) continue;
    const title = w.title?.trim() || titles.get(w.id);
    const material = !recall && (isIntake(w.type) || isTextMaterial(w.type));
    const alias = material && isIntake(w.type) && isUlid(w.materialId) ? w.materialId : undefined;
    const linked = alias && versions.get(alias);
    const resolvedMaterialId = alias && versions.get(w.id)?.size === 1 &&
      (!linked || (linked.size === 1 && [...linked.values()].every(item => isTextMaterial(item.type)))) ? alias : undefined;
    const id = resolvedMaterialId ?? w.id;
    const savedMaterial = isTextMaterial(w.type) || resolvedMaterialId !== undefined;
    const identity = resolvedMaterialId && linked ? [...linked.values()][0]! : w;
    const key = JSON.stringify([material ? 'material' : 'fact', id, identity.rev, identity.epoch]);
    bind(w.id, key);
    if (resolvedMaterialId) bind(resolvedMaterialId, key);
    trackReadId(key, id);
    const readIds = trackReadId(key, w.id);
    if (chips.has(key) && !recall) continue;
    chips.set(key, {
      key, id, badge: material ? typeLabel(w.type) : witnessBadge(w),
      label: (material && titles.get(id)) || title || typeLabel(w.type),
      href: recall ? null : witnessHref(w.type, id, savedMaterial, w.kind?.trim()),
      readIds,
      ...(recall && { recall }),
    });
  }

  for (const item of turn.reads) {
    if (!item.title?.trim() || !isUlid(item.id) || item.id === turn.turnId || keyById.has(item.id) ||
        turn.workspaceBasis?.some(w => w.id === item.id)) continue;
    const key = `read:${item.id}`;
    keyById.set(item.id, key);
    chips.set(key, {
      key, id: item.id, badge: '读取', label: item.title.trim(), href: `/materials/records/${encodeURIComponent(item.id)}`,
    });
  }
  return { chips, keyById };
}

export function resolveTurnCitations(turn: Turn): ResolvedTurnCitations {
  if (turn.action === 'reply_unavailable' || isCarePauseTurn(turn)) return { byId: new Map(), cited: [], background: [], all: [] };
  const { chips, keyById } = buildTurnBasisChips(turn);
  const all = [...chips.values()];
  const byId = new Map<string, IndexedCitation>();
  const cited = new Map<string, IndexedCitation>();

  for (const id of extractCitedIds(turn.message)) {
    const key = keyById.get(id);
    const chip = key && chips.get(key);
    if (!chip) continue;
    const indexed = cited.get(chip.key) ?? { ...chip, index: cited.size + 1 };
    byId.set(id, indexed);
    cited.set(chip.key, indexed);
  }
  return { byId, cited: [...cited.values()], background: all.filter(chip => !cited.has(chip.key)), all };
}
