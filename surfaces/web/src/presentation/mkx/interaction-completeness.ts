import type { InteractionPrompt, MkxElement, MkxNode, MkxSlot } from '@mangekyo/contracts/presentation';
import { parseMkx, simBindings, simPatch } from '@mangekyo/presentation-runtime/mkx';
import { isRecord, type StructuredBankAnswerRow } from '../../shared/safe-values';
import { raw } from './bindings';
import { readSnapshot } from './capture';
import { readDrawing, terminals } from './drawing';

type Field = MkxSlot['fields'][number];
type Control = { node: MkxElement; parent: MkxElement | undefined };
const filled = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const numeric = (value: unknown) => Number.isFinite(value) || (filled(value) && Number.isFinite(Number(value)));

function hasContent(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasContent);
  if (isRecord(value)) return Object.entries(value).some(([key, entry]) => key !== 'kind' && hasContent(entry));
  return filled(value) || Number.isFinite(value) || typeof value === 'boolean';
}

function hint(field: Field, value: unknown, control?: Control): string | undefined {
  const node = control?.node;
  const data = field.kind === 'structured' && isRecord(value) ? value : {};
  switch (node?.tag) {
    case 'InputSlot':
      if (node.attrs.inputKind === 'numeric') return numeric(value) ? undefined : '请填入一个有效的数值';
      return filled(value) ? undefined : '请先写下你的回答';
    case 'ChoiceGroup': {
      const min = Math.max(1, Number(raw(node.attrs.minSelect)));
      const max = Number(raw(node.attrs.maxSelect) || Infinity);
      const count = data.kind === 'selection' && Array.isArray(data.ids) ? new Set(data.ids.filter(filled)).size : 0;
      if (count < min) return min > 1 ? `请至少选择 ${min} 项` : '请先选择一个选项';
      return count > max ? `请最多选择 ${max} 项` : undefined;
    }
    case 'OrderList': {
      const items = node.children.flatMap(child => child.kind === 'element' ? [raw(child.attrs.value)] : []);
      const ids = data.ids;
      if (data.kind === 'order' && Array.isArray(ids) && ids.length && ids.every(filled) &&
          (!items.length || (items.length === ids.length && items.every(id => ids.includes(id))))) return;
      return '请先调整并确认排序';
    }
    case 'MatchBoard':
      if (node.attrs.mode === 'group') {
        return data.kind === 'groups' && isRecord(data.groups) && Object.entries(data.groups).some(([id, members]) =>
          filled(id) && Array.isArray(members) && members.some(filled)) ? undefined : '请先完成至少一项分组';
      }
      return data.kind === 'pairs' && Array.isArray(data.pairs) && data.pairs.some(pair =>
        Array.isArray(pair) && pair.length === 2 && pair.every(filled)) ? undefined : '请先完成至少一组配对';
    case 'DrawLayer': {
      const ports = data.kind === 'circuit' && control?.parent ? terminals({ node: control.parent, scene: { vars: {} } }) : [];
      const { points, edges } = readDrawing(data, ports);
      return points.length || edges.length ? undefined : '请先在图中完成作图';
    }
    case 'Drag': {
      const valid = field.kind === 'numeric' ? numeric(value) :
        data.kind === 'point' && Number.isFinite(data.x) && Number.isFinite(data.y);
      return valid ? undefined : '请先拖动图中的控制点';
    }
    case 'Slider':
      return numeric(value) ? undefined : '请先调节数值';
    case 'Toggle': {
      const valid = field.kind === 'text' ? value === 'true' || value === 'false' :
        data.kind === 'selection' && Array.isArray(data.ids) && data.ids.every(filled);
      return valid ? undefined : '请先确认开关状态';
    }
    case 'Sim': {
      const keys = simBindings(node.attrs.captureKeys);
      const valid = keys && (keys.length ? readSnapshot(data, keys, {}) :
        Object.values(simPatch(data.inputs, simBindings(node.attrs.bind) ?? [])).some(hasContent));
      return data.kind === 'sim-snapshot' && valid ? undefined : '请先在实验中记录当前状态';
    }
    default:
      if (field.kind === 'numeric') return numeric(value) ? undefined : '请填入一个有效的数值';
      if (field.kind === 'text') return filled(value) ? undefined : '请先写下你的回答';
      return hasContent(data) ? undefined : '请先完成作答';
  }
}

// Parse once per question. A field may be shared by several controls, e.g. a slider and a drag handle.
export function interactionCheck(prompt: InteractionPrompt) {
  const controls: Control[] = [];
  function visit(nodes: MkxNode[], parent?: MkxElement) {
    for (const node of nodes) {
      if (node.kind !== 'element') continue;
      if (node.attrs.bindSlot) controls.push({ node, parent });
      visit(node.children, node);
    }
  }
  visit(parseMkx(prompt.promptMkx, { mode: 'prompt' }).children);
  const fields = prompt.slots.flatMap(({ slotId, fields }) => fields.map(field => ({
    slotId, field, matches: controls.filter(({ node }) => node.attrs.bindSlot === slotId && raw(node.attrs.bindPath) === field.path),
  })));
  return (answers: readonly StructuredBankAnswerRow[]) => {
    if (!fields.length) return '请先完成作答';
    for (const { slotId, field, matches } of fields) {
      const answer = answers.find(row => row.slotId === slotId && row.path === field.path)?.value;
      const value = answer?.kind === field.kind ? answer.value : undefined;
      for (const control of matches.length ? matches : [undefined]) {
        const message = hint(field, value, control);
        if (message) return message;
      }
    }
    return undefined;
  };
}
