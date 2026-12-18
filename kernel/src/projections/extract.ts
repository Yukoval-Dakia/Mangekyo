import type { FactId, Revision, Tick } from '../declarations/ids.ts';

export type RevisionRow = {
  id: FactId; type: string; rev: Revision; current: Revision; epoch: Tick | null; tick: Tick;
  created: Tick; sticky: boolean; kind: string; data: unknown; until: Tick | null; build: string;
};
type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const key = (value: unknown) => typeof value === 'string' && value.length && value.length <= 256 ? value : null;
const id = (value: unknown) => typeof value === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value) ? value : null;
const revision = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : null;

export type Anchor = {
  id: string; learner: string | null; rev: number | null; epoch: string | null; mode: 'following' | 'pinned';
  part: string | null; kind: string | null;
};

function anchor(value: unknown, part?: string | null, kind = 'block'): Anchor | undefined {
  const outer = object(value);
  const ref = object(outer.sourceUse ?? outer.fact ?? value);
  const target = id(ref.id ?? value);
  const rev = revision(ref.rev);
  const rawEpoch = ref.accessEpoch ?? ref.epoch;
  const epoch = rawEpoch === undefined ? null : String(rawEpoch);
  if (!target || (ref.rev !== undefined && !rev) || (epoch !== null && !/^(0|[1-9][0-9]{0,17})$/.test(epoch))) return;
  const address = part ?? key(outer.blockId) ?? key(object(outer.anchor).blockId);
  return {
    id: target, learner: key(ref.learner), rev, epoch, mode: ref.mode === 'following' || !rev ? 'following' : 'pinned',
    part: address, kind: address ? kind : null,
  };
}

type Link = { from: Anchor; to: Anchor; relation: string; explicit: boolean };
type Part = { kind: string; id: string; parent: string | null; ordinal: number; locator: string };
type Observation = {
  activity: string; item: string; concept: string | null; kind: string; at: string;
  track: string; help: string; attempt: string | null;
};
const attempts = new Set(['activity.workbookAttempt', 'activity.retentionPosttestSubmission']);
const adjuncts = new Map([
  ['activity.workbookCorrection', 'correction'], ['learner.workbookGradeAppeal', 'appeal'],
  ['learner.workbookAppealGrade', 'grade'], ['activity.helpExposure', 'help'],
]);

// Candidate addresses only. Correctness, effective grading and independence remain domain decisions.
export function extractRevision(row: RevisionRow) {
  const data = object(row.data);
  const parts: Part[] = [], links: Link[] = [], events: Observation[] = [];
  const addresses = new Set<string>();
  let gap = false;
  const owner = anchor({ id: row.id, rev: row.rev, accessEpoch: row.epoch })!;
  const addPart = (kind: string, value: unknown, ordinal: number, path: string, parent?: unknown) => {
    const part = key(value);
    if (!part || addresses.has(JSON.stringify([kind, part]))) {
      gap = true;
      return;
    }
    addresses.add(JSON.stringify([kind, part]));
    parts.push({ id: part, kind, parent: key(parent), ordinal, locator: JSON.stringify([path, part]) });
    return part;
  };
  const link = (relation: string, target: unknown, part?: string, kind?: string) => {
    const to = anchor(target);
    if (!to || !owner) gap = true;
    else links.push({ from: { ...owner, part: part ?? null, kind: kind ?? null }, to, relation, explicit: false });
  };
  const observe = (activity: unknown, item: unknown, kind: string, at: unknown, concepts: unknown, track: string,
    help = 'unknown', attempt: string | null = null) => {
    const activityId = id(activity), itemId = key(item);
    if (!activityId || !itemId) {
      gap = true;
      return;
    }
    const instant = typeof at === 'string' ? Date.parse(at) : NaN;
    // Help receipts have logical ticks only. Never invent a wall-clock timestamp for them.
    const timestamp = Number.isFinite(instant) ? new Date(instant).toISOString() : '-infinity';
    const targets = new Set(array(concepts).map(id).filter(Boolean));
    for (const concept of targets.size ? targets : [null]) {
      events.push({ activity: activityId, item: itemId, concept, kind, at: timestamp, track, help, attempt });
    }
  };
  if (row.kind === 'value' && row.epoch !== null) {
    if (row.type === 'content.knowledgeEdge') {
      const edge = object(data.edge ?? data);
      const from = anchor(edge.from_ref ?? edge.from), to = anchor(edge.to_ref ?? edge.to);
      const relation = key(edge.kind);
      if (from && to && relation) links.push({ from, to, relation, explicit: true });
      else gap = true;
    }
    if (['content.asset', 'activity.workspaceEntry', 'content.textbookPage', 'capture.source'].includes(row.type)) {
      for (const basis of array(data.basis)) link('basis', basis);
      const redirect = data.merged_into ?? data.mergedInto;
      if (redirect) link('redirect', redirect);
      for (const [ordinal, value] of array(data.blocks).entries()) {
        const block = object(value), body = object(block.body);
        const part = addPart('block', block.id, ordinal, 'blocks', block.parentId);
        if (part && body.kind === 'reference') link('references', body.target, part, 'block');
        if (part && body.kind === 'image') link('source', body.source, part, 'block');
      }
    }
    if (row.type === 'activity.intakeDocument') {
      for (const [i, region] of array(object(data.extraction).spatialAnchors).entries()) {
        addPart('region', object(region).id, i, 'extraction.spatialAnchors');
      }
    }
    const attempt = attempts.has(row.type);
    if (attempt || row.type === 'activity.workbookPaper') {
      const paper = attempt ? object(data.paper) : data;
      if (paper.materialId) link('source', paper.materialId);
      if (attempt) {
        const rev = data.paperRev ?? object(object(paper.assessmentRelease).releaseRef).rev;
        link('submission', { id: data.paperId, rev });
      }
      const graded = new Set(array(data.feedback).map(object).filter(f =>
        ['correct', 'partial', 'incorrect'].includes(String(f.result))).map(f => f.questionId));
      const criteria = array(object(paper.assessmentRelease).items).map(object);
      for (const [ordinal, value] of array(paper.questions).entries()) {
        const question = object(value);
        const item = addPart('item', question.id, ordinal, attempt ? 'paper.questions' : 'questions');
        if (!item) continue;
        for (const basis of array(question.intakeBasis)) link('source', basis, item, 'item');
        if (question.sourceQuestionRef) {
          const ref = object(question.sourceQuestionRef);
          link('frozen_question', { ...ref, accessEpoch: question.sourceAccessEpoch ?? ref.accessEpoch }, item, 'item');
        }
        const rubric = criteria.filter(c => c.itemId === item).flatMap(c => array(c.criteria));
        const concepts = new Set([...array(question.conceptIds),
          ...rubric.flatMap(c => array(object(c).kcLinks).map(k => object(k).kcId))]);
        for (const target of concepts) link('targets_concept', target, item, 'item');
        if (attempt) {
          observe(data.paperId, item, 'attempt', data.submittedAt, [...concepts], 'pending');
          if (graded.has(item)) observe(data.paperId, item, 'grade', data.submittedAt, [...concepts], 'context');
        }
      }
    }
    if (row.type === 'activity.interactiveCheck') {
      const independent = data.evidenceTier === 'independent_witnessed';
      const track = independent ? 'independent' : data.evidenceTier === 'assisted' ? 'assisted' : 'context';
      observe(data.turnId ?? row.id, data.checkId, 'interactive', data.occurredAt, data.conceptIds, track);
    }
    if (row.type === 'learner.cognitiveRebuttal') {
      observe(data.targetSubmissionId ?? row.id, row.id, 'rebuttal', data.declaredAt, [data.conceptId], 'context');
    }
    const adjunct = adjuncts.get(row.type);
    if (adjunct === 'help') {
      const mount = object(data.mount ?? data.target ?? object(data.answer).target);
      const targets = [mount.item, ...array(data.alsoAppliesTo)];
      for (const target of targets) {
        observe(mount.activityId, object(target).itemId, 'help', null, [], 'context', key(object(data.step).kind) ?? 'unknown');
      }
    } else if (adjunct) {
      const attemptId = id(data.attemptId ?? object(data.attempt).id);
      const correction = adjunct === 'correction';
      observe(data.paperId, data.itemId, adjunct, data.correctedAt ?? data.resolvedAt ?? data.submittedAt, [],
        correction ? 'assisted' : 'context', correction ? 'solution_seen' : 'unknown', attemptId);
    }
  }
  const categorized = ['content.asset', 'activity.workspaceEntry', 'content.knowledgeEdge'].includes(row.type);
  return { parts, links, events, gap, subkind: categorized ? key(data.kind) ?? row.type : row.type };
}
