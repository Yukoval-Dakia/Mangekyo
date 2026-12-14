import type { JsonObject } from '@mangekyo/contracts';
import type { MkxElement, MkxOptions, MkxSlot, SimState } from '@mangekyo/contracts/presentation';
import { isRecord, readStringList, type StructuredBankAnswerRow } from '../../shared/safe-values.ts';
import { raw, text, type Scene, type Values } from './bindings.ts';

// Only the three writable answer variants. Attachments and trace custody stay in Workbook.
export type MkxAnswer =
  | { kind: 'text'; value: string }
  | { kind: 'numeric'; value: number | string; unit: string | null }
  | { kind: 'structured'; value: JsonObject };

export interface CaptureProps {
  mode?: MkxOptions['mode'];
  choiceLabels?: ReadonlyMap<string, string>;
  declaredSlots?: readonly MkxSlot[];
  slotValues?: readonly StructuredBankAnswerRow[] | Readonly<Record<string, MkxAnswer>>;
  readOnly?: boolean;
  onSlotChange?: (slotId: string, path: string, value: MkxAnswer) => void;
}

function isRows(values: NonNullable<CaptureProps['slotValues']>): values is readonly StructuredBankAnswerRow[] {
  return Array.isArray(values);
}

const defaultLabels: Record<string, string> = {
  InputSlot: '作答',
  DrawLayer: '作图区',
  ChoiceGroup: '选项',
  OrderList: '排序',
  MatchBoard: '配对',
  Slider: '数值调节',
  Toggle: '开关选项',
  Drag: '拖动调节',
  Sim: '仿真实验',
};

export function caption({ attrs }: MkxElement, vars: Values) {
  return text(attrs.label, vars).trim() || text(attrs.title, vars).trim();
}

export function binding({ node, scene }: { node: MkxElement; scene: Pick<Scene, 'capture' | 'vars'> }) {
  const capture = scene.capture;
  const slot = raw(node.attrs.bindSlot);
  const path = raw(node.attrs.bindPath);
  if (!capture || !slot) return;
  const field = capture.declaredSlots?.find(s => s.slotId === slot)?.fields.find(f => f.path === path);
  const values = capture.slotValues;
  const answer = values && (isRows(values)
    ? values.find(row => row.slotId === slot && row.path === path)?.value
    : !path && Object.hasOwn(values, slot) ? values[slot] : undefined);
  const data = answer?.kind === 'structured' && isRecord(answer.value) ? answer.value : {};
  const value = answer?.kind === 'numeric' || answer?.kind === 'text' ? String(answer.value ?? '') : '';
  const disabled = !!capture.readOnly || !capture.onSlotChange;
  function change(next: MkxAnswer) {
    if (!disabled && (!field || field.kind === next.kind)) capture?.onSlotChange?.(slot, path, next);
  }
  return {
    label: caption(node, scene.vars) || defaultLabels[node.tag] || '作答',
    value, data, disabled, kind: field?.kind, change,
    structured: (value: JsonObject) => change({ kind: 'structured', value }),
  };
}

export type Binding = NonNullable<ReturnType<typeof binding>>;

export function toggleState(node: MkxElement, target: Binding) {
  const id = raw(node.attrs.value ?? node.attrs.id ?? node.attrs.bind) || 'true';
  const ids = readStringList(target.data.ids);
  const checked = target.kind === 'text' ? target.value === 'true' : ids.includes(id);
  function toggle(next: boolean) {
    if (target.kind === 'text') target.change({ kind: 'text', value: String(next) });
    else target.structured({ kind: 'selection', ids: next ? [...new Set([...ids, id])] : ids.filter(item => item !== id) });
  }
  return { checked, toggle };
}

type Sample = number | boolean | (number | boolean)[];

export function readSnapshot(patch: unknown, keys: string[], inputs: SimState) {
  if (!isRecord(patch) || !isRecord(patch.state) || typeof patch.elapsedSec !== 'number' ||
    !Number.isFinite(patch.elapsedSec) || patch.elapsedSec < 0) return;
  const state: Record<string, Sample> = Object.create(null);
  const scalar = (value: unknown): value is number | boolean => typeof value === 'boolean' || Number.isFinite(value);
  for (const key of keys) {
    const value = patch.state[key];
    if (scalar(value) || (Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(scalar))) state[key] = value;
    else return;
  }
  return { kind: 'sim-snapshot', inputs, state, elapsedSec: patch.elapsedSec };
}
