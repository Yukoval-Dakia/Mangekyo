import type { AssessmentAnswerValue, AssessmentInputAddress } from '@mangekyo/module-content/views/assessment';
import { checkOptionLabels, fixedVisibility, optionReceiptText } from '@mangekyo/module-activity/views/interactive-check';
import { optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { parseMkx, simBindings, type MkxAttribute, type MkxElement, type MkxNode } from '@mangekyo/presentation-runtime/mkx';

type Answer = AssessmentInputAddress & { value: AssessmentAnswerValue };
type Control = { node: MkxElement; viewBox: string | undefined; inAxes: boolean; conditional: boolean };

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

function listAnswer(node: MkxElement, data: Record<string, unknown>) {
  const items = listItems(node);
  // Each option can occur once. Bound label expansion even for malformed, repeated IDs.
  const item = (id: unknown) => {
    if (typeof id !== 'string') return id;
    const child = items.get(id);
    items.delete(id);
    return { id, text: child && itemText(child) };
  };
  if (node.tag === 'ChoiceGroup' && Array.isArray(data.ids)) return { selected: data.ids.map(item) };
  if (node.tag === 'OrderList' && Array.isArray(data.ids)) return { ordered: data.ids.map(item) };
  if (node.tag !== 'MatchBoard') return;
  if (Array.isArray(data.pairs)) {
    return { pairs: data.pairs.map(pair => Array.isArray(pair) ? { from: item(pair[0]), to: item(pair[1]) } : pair) };
  }
  const groups = optionalRecord(data.groups);
  if (groups) return { groups: Object.entries(groups).map(([id, members]) => ({
    group: item(id), members: Array.isArray(members) ? members.map(item) : members,
  })) };
  return;
}

function describe({ node, viewBox, inAxes }: Control, value: AssessmentAnswerValue) {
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
      return { ...base, bind: bind || axes || undefined, axis: attrs.axis, mode: attrs.mode, coordinateSystem, value: value.value, unit };
    }
    case 'Toggle': {
      const id = raw(attrs.value ?? attrs.id ?? attrs.bind) || 'true';
      if (Array.isArray(data?.ids)) return { ...base, bind, checked: data.ids.includes(id) };
      if (value.value === 'true' || value.value === 'false') return { ...base, bind, checked: value.value === 'true' };
      return;
    }
    case 'Sim': return { ...base, bind: simBindings(attrs.bind), captureKeys: simBindings(attrs.captureKeys), snapshot: value.value };
    case 'DrawLayer':
      // Native drawings already carry typed points, vectors, segments or circuit endpoints.
      return { ...base, coordinateSystem: 'canvas-local', viewBox, tools: raw(attrs.tools), drawing: value.value };
    default: {
      const list = data && listAnswer(node, data);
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
  const agent = answers.map(answer => {
    const { slotId, path, value } = answer;
    const group = controls.get(slotId + path);
    if (!group?.length) return answer;
    if (group.length > 1 && group.every(({ node }) => node.tag === 'Toggle')) {
      return { slotId, path, toggles: group.map(control => describe(control, value)) };
    }
    const detail = describe(group[0]!, value);
    return detail ? { slotId, path, ...detail } : answer;
  });
  const labels = answers.map(answer => selectedLabels(controls.get(answer.slotId + answer.path), answer));
  return { agent, ...(labels.some(Boolean) && { answerLabels: labels }) };
}
