import type { AssessmentAnswerValue, AssessmentInputAddress } from '@mangekyo/module-content/views/assessment';
import { checkOptionLabels, fixedVisibility, optionReceiptText } from '@mangekyo/module-activity/views/interactive-check';
import { optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { parseMkx, simBindings, type MkxAttribute, type MkxElement, type MkxNode } from '@mangekyo/presentation-runtime/mkx';

type Answer = AssessmentInputAddress & { value: AssessmentAnswerValue };
type Control = { node: MkxElement; viewBox: string | undefined; inAxes: boolean; conditional: boolean };
type ListEntry = { id: string; node: MkxElement; position: number; side: string | undefined };

function raw(attr?: MkxAttribute) {
  return typeof attr === 'object' ? attr.expr.trim() : attr?.toString();
}

// Preserve formulas and interpolations as authored. Never execute an expression from a prompt.
function itemText(node: MkxNode): string {
  if (node.kind === 'text') return node.text;
  if (node.kind === 'expr') return '{' + node.expr + '}';
  const { expr, text, label, title, sym } = node.attrs;
  return node.children.map(itemText).join('').trim() || raw(expr ?? text ?? label ?? title ?? sym) || '';
}

function listItems(node: MkxElement) {
  const items = new Map<string, MkxElement>();
  for (const child of node.children) {
    if (child.kind !== 'element') continue;
    const id = raw(child.attrs.value ?? child.attrs.id);
    if (id) items.set(id, child);
  }
  return items;
}

function listEntries(node: MkxElement): ListEntry[] {
  const entries: ListEntry[] = [];
  const isMatch = node.tag === 'MatchBoard';
  const isGroup = isMatch && node.attrs.mode === 'group';
  const counters = new Map<string, number>();
  let total = 0;
  for (const child of node.children) {
    if (child.kind !== 'element') continue;
    const side = raw(child.attrs.side);
    const bucket = !isMatch ? 'all' : isGroup ? (side === 'bucket' ? 'bucket' : 'item') : (side || 'all');
    const position = isMatch ? (counters.get(bucket) ?? 0) + 1 : ++total;
    if (isMatch) counters.set(bucket, position);
    const id = raw(child.attrs.value ?? child.attrs.id);
    if (id) entries.push({ id, node: child, position, side });
  }
  return entries;
}

function safeLearnerLabel(node: MkxElement, conditional: boolean): string | null {
  if (conditional) return null;
  return tryOr(() => optionReceiptText(node)) ?? null;
}

function positionText(position: number) {
  return `第 ${position} 项`;
}

function learnerPhrase(positionLabel: string, learnerLabel: string | null) {
  return learnerLabel ? `${positionLabel}「${learnerLabel}」` : positionLabel;
}

function selectedLabels(group: Control[] | undefined, answer: Answer) {
  const data = answer.value.kind === 'structured' ? optionalRecord(answer.value.value) : undefined;
  if (!group || !Array.isArray(data?.ids) || !data.ids.length) return null;
  let items = new Map<string, MkxElement | undefined>();
  const node = group[0]!.node;
  if (group.every(c => c.node.tag === 'Toggle') && data.kind === 'selection') {
    for (const { node: toggle, conditional } of group) {
      const { value, id, bind } = toggle.attrs;
      const key = raw(value ?? id ?? bind) || 'true';
      items.set(key, conditional || items.has(key) ? undefined : toggle);
    }
  } else if (group.length === 1 && !group[0]!.conditional && ((node.tag === 'ChoiceGroup' && data.kind === 'selection') ||
      (node.tag === 'OrderList' && data.kind === 'order'))) {
    items = listItems(node);
  } else return null;
  const ids = data.ids;
  return tryOr(() => checkOptionLabels(answer, ids.map(id => {
    const item = items.get(id);
    items.delete(id);
    return item && optionReceiptText(item);
  }))) ?? null;
}

function listAnswer(node: MkxElement, data: Record<string, unknown>, conditional: boolean) {
  const entries = listEntries(node);
  const remaining = new Map(entries.map(entry => [entry.id, entry]));
  const describeEntry = (entry: ListEntry) => {
    const positionLabel = positionText(entry.position);
    const learnerLabel = safeLearnerLabel(entry.node, conditional);
    return { id: entry.id, text: itemText(entry.node), position: entry.position, positionLabel, learnerLabel };
  };
  // Each option can occur once. Bound label expansion even for malformed, repeated IDs.
  const consume = (id: unknown) => {
    if (typeof id !== 'string') return { item: id, visible: null as string | null };
    const entry = remaining.get(id);
    remaining.delete(id);
    if (!entry) return { item: { id, text: undefined, learnerLabel: null }, visible: null };
    const described = describeEntry(entry);
    return { item: described, visible: learnerPhrase(described.positionLabel, described.learnerLabel) };
  };
  if (node.tag === 'ChoiceGroup' && Array.isArray(data.ids)) {
    const picked = data.ids.map(consume);
    const rest = entries.filter(entry => remaining.has(entry.id)).map(describeEntry);
    return {
      internalIdsShownToLearner: false,
      selected: picked.map(entry => entry.item),
      unselected: rest,
      learnerVisible: {
        selected: picked.flatMap(entry => entry.visible ? [entry.visible] : []),
        unselected: rest.map(entry => learnerPhrase(entry.positionLabel, entry.learnerLabel)),
      },
    };
  }
  if (node.tag === 'OrderList' && Array.isArray(data.ids)) {
    const ordered: unknown[] = [];
    const visibleOrdered: string[] = [];
    for (const [index, id] of data.ids.entries()) {
      const step = index + 1;
      const stepLabel = `第 ${step} 位`;
      if (typeof id !== 'string') {
        ordered.push(id);
        continue;
      }
      const entry = remaining.get(id);
      remaining.delete(id);
      if (!entry) {
        ordered.push({ id, text: undefined, step, stepLabel, learnerLabel: null });
        continue;
      }
      const learnerLabel = safeLearnerLabel(entry.node, conditional);
      const initialPositionLabel = `原第 ${entry.position} 项`;
      ordered.push({
        id, text: itemText(entry.node), step, stepLabel,
        initialPosition: entry.position, initialPositionLabel, learnerLabel,
      });
      visibleOrdered.push(learnerLabel ? `${step}. ${learnerLabel}` : `${step}. ${initialPositionLabel}`);
    }
    return {
      internalIdsShownToLearner: false,
      ordered,
      learnerVisible: { ordered: visibleOrdered },
    };
  }
  if (node.tag !== 'MatchBoard') return;
  if (Array.isArray(data.pairs)) {
    const pairs: unknown[] = [];
    const visiblePairs: string[] = [];
    for (const pair of data.pairs) {
      if (!Array.isArray(pair)) {
        pairs.push(pair);
        continue;
      }
      const from = consume(pair[0]);
      const to = consume(pair[1]);
      pairs.push({ from: from.item, to: to.item });
      if (from.visible && to.visible) visiblePairs.push(`${from.visible} → ${to.visible}`);
    }
    const unmatched = entries.filter(entry => remaining.has(entry.id)).map(describeEntry);
    return {
      internalIdsShownToLearner: false,
      pairs,
      ...(unmatched.length && { unmatched }),
      learnerVisible: {
        pairs: visiblePairs,
        ...(unmatched.length && {
          unmatched: unmatched.map(entry => learnerPhrase(entry.positionLabel, entry.learnerLabel)),
        }),
      },
    };
  }
  const groups = optionalRecord(data.groups);
  if (groups) {
    const grouped: unknown[] = [];
    const visibleGroups: Record<string, string[]> = Object.create(null);
    for (const [id, members] of Object.entries(groups)) {
      const bucket = consume(id);
      if (!Array.isArray(members)) {
        grouped.push({ group: bucket.item, members });
        continue;
      }
      const pickedMembers = members.map(consume);
      grouped.push({ group: bucket.item, members: pickedMembers.map(entry => entry.item) });
      if (bucket.visible) {
        visibleGroups[bucket.visible] = pickedMembers.flatMap(entry => entry.visible ? [entry.visible] : []);
      }
    }
    const unmatched = entries.filter(entry => remaining.has(entry.id)).map(describeEntry);
    return {
      internalIdsShownToLearner: false,
      groups: grouped,
      ...(unmatched.length && { unmatched }),
      learnerVisible: {
        groups: visibleGroups,
        ...(unmatched.length && {
          unmatched: unmatched.map(entry => learnerPhrase(entry.positionLabel, entry.learnerLabel)),
        }),
      },
    };
  }
  return;
}

function describe({ node, viewBox, inAxes, conditional }: Control, value: AssessmentAnswerValue) {
  if (!('value' in value)) return;
  const { attrs, tag } = node;
  const data = optionalRecord(value.value);
  const label = raw(attrs.label ?? attrs.title ?? attrs.placeholder);
  const bind = raw(attrs.bind ?? attrs.state ?? attrs.target);
  const unit = value.kind === 'numeric' ? value.unit ?? raw(attrs.unit) : undefined;
  const base = { control: tag, label };
  switch (tag) {
    case 'InputSlot': return { ...base, inputKind: attrs.inputKind, value: value.value, unit };
    case 'Slider': return { ...base, bind, value: value.value, unit };
    case 'Drag': {
      const child = node.children.find(n => n.kind === 'element');
      const x = raw(attrs.x ?? child?.attrs.cx ?? child?.attrs.x);
      const y = raw(attrs.y ?? child?.attrs.cy ?? child?.attrs.y);
      const axes = attrs.axis === 'x' ? x : attrs.axis === 'y' ? y : [x, y].filter(Boolean).join(',');
      // The client has already applied the inverse Axes transform to submitted points.
      const coordinateSystem = data?.kind === 'point' ? (inAxes ? 'axes-math' : 'canvas-local') : undefined;
      return {
        ...base, bind: bind || axes || undefined, axis: attrs.axis, mode: attrs.mode,
        coordinateSystem, value: value.value, unit,
      };
    }
    case 'Toggle': {
      const id = raw(attrs.value ?? attrs.id ?? attrs.bind) || 'true';
      if (Array.isArray(data?.ids)) return { ...base, bind, checked: data.ids.includes(id) };
      if (value.value === 'true' || value.value === 'false') return { ...base, bind, checked: value.value === 'true' };
      return;
    }
    case 'Sim':
      return {
        ...base, bind: simBindings(attrs.bind), captureKeys: simBindings(attrs.captureKeys),
        snapshot: value.value,
      };
    case 'DrawLayer':
      // Native drawings already carry typed points, vectors, segments or circuit endpoints.
      return { ...base, coordinateSystem: 'canvas-local', viewBox, tools: raw(attrs.tools), drawing: value.value };
    default: {
      const list = data && listAnswer(node, data, conditional);
      return list && { ...base, ...list };
    }
  }
}

export function readableAnswers(source: string, answers: readonly Answer[]) {
  const controls = new Map<string, Control[]>();
  function visit(nodes: readonly MkxNode[], viewBox?: string, inAxes = false, conditionalParent = false) {
    for (const node of nodes) {
      if (node.kind !== 'element') continue;
      const { bindSlot, bindPath = '' } = node.attrs;
      const conditional = conditionalParent || !fixedVisibility(node);
      if (typeof bindSlot === 'string' && typeof bindPath === 'string') {
        const key = bindSlot + bindPath; // Slot IDs cannot contain '/', non-empty paths always begin with it.
        const group = controls.get(key) ?? [];
        group.push({ node, viewBox, inAxes, conditional });
        controls.set(key, group);
      }
      if (node.tag === 'Stage') visit(node.children, raw(node.attrs.viewBox), false, conditional);
      else visit(node.children, viewBox, inAxes || node.tag === 'Axes', conditional);
    }
  }
  visit(parseMkx(source, { mode: 'prompt' }).children);
  let hasHiddenOptionIds = false;
  const agent = answers.map(answer => {
    const { slotId, path, value } = answer;
    const group = controls.get(slotId + path);
    if (!group?.length) return answer;
    if (group.length > 1 && group.every(({ node }) => node.tag === 'Toggle')) {
      return { slotId, path, toggles: group.map(control => describe(control, value)) };
    }
    const detail = describe(group[0]!, value);
    if (detail && 'internalIdsShownToLearner' in detail && detail.internalIdsShownToLearner === false) {
      hasHiddenOptionIds = true;
    }
    return detail ? { slotId, path, ...detail } : answer;
  });
  const labels = answers.map(answer => selectedLabels(controls.get(answer.slotId + answer.path), answer));
  return { agent, hasHiddenOptionIds, ...(labels.some(Boolean) && { answerLabels: labels }) };
}
