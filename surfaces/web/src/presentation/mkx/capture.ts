import type { JsonObject } from '@mangekyo/contracts';
import type { MkxElement, MkxSlot } from '@mangekyo/presentation-runtime/mkx';
import { isRecord, readStringList, type StructuredBankAnswerRow } from '../../shared/safe-values.ts';
import { raw, type Scene } from './bindings.ts';

// Only the three writable answer variants. Attachments and trace custody stay in Workbook.
export type MkxAnswer =
  | { kind: 'text'; value: string }
  | { kind: 'numeric'; value: number | string; unit: string | null }
  | { kind: 'structured'; value: JsonObject };

export interface CaptureProps {
  declaredSlots?: readonly MkxSlot[];
  slotValues?: readonly StructuredBankAnswerRow[] | Readonly<Record<string, MkxAnswer>>;
  readOnly?: boolean;
  onSlotChange?: (slotId: string, path: string, value: MkxAnswer) => void;
}

function isRows(values: NonNullable<CaptureProps['slotValues']>): values is readonly StructuredBankAnswerRow[] {
  return Array.isArray(values);
}

export function binding({ node, scene }: { node: MkxElement; scene: Pick<Scene, 'capture'> }) {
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
    label: raw(node.attrs.label ?? node.attrs.title) || slot + path,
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
