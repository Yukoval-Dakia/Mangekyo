import type { MkxNode, MkxSlot } from '@mangekyo/contracts/presentation';
import { validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import type { StructuredBlockWire } from '../iqdb.tsx';
import type { CaptureProps } from '../presentation/mkx/capture.ts';
import { parseStructuredBankAnswerRows } from '../shared/safe-values.ts';
import { replaceBankAnswerRow } from './sitting-draft.ts';

export function questionBindings(blocks: readonly StructuredBlockWire[], slots: readonly MkxSlot[]) {
  const covered = new Set<string>();
  let hasMkx = false;
  function visit(nodes: readonly MkxNode[]) {
    for (const node of nodes) {
      if (node.kind !== 'element') continue;
      const { bindSlot, bindPath = '' } = node.attrs;
      if (bindSlot) covered.add(JSON.stringify([bindSlot, bindPath]));
      visit(node.children);
    }
  }
  function collect(blocks: readonly StructuredBlockWire[]) {
    for (const block of blocks) {
      if (block.kind === 'list') collect(block.items);
      if (block.kind !== 'mkx') continue;
      hasMkx = true;
      const parsed = validateMkxSource(block.source, { mode: 'assessment', declaredSlots: slots });
      if (parsed.ok) visit(parsed.doc.children);
    }
  }
  collect(blocks);
  const bound = (id: string, path: string) => covered.has(JSON.stringify([id, path]));
  return { hasMkx, bound };
}

// The frozen submission parser consumes a bare string for a single root text field.
// All other fields have independent addresses, including JSON pointers into the same slot.
export function workbookCapture(
  declaredSlots: readonly MkxSlot[], structured: boolean, answer: string, readOnly: boolean, save: (answer: string) => void,
): CaptureProps {
  const first = declaredSlots[0];
  const slotValues = structured ? parseStructuredBankAnswerRows(answer, true) ?? [] :
    first ? [{ slotId: first.slotId, path: '', value: { kind: 'text', value: answer } }] : [];
  return {
    declaredSlots, slotValues, readOnly,
    onSlotChange(slotId, path, value) {
      if (readOnly) return;
      if (!structured) {
        if (value.kind === 'text') save(value.value);
        return;
      }
      const empty = value.kind !== 'structured' && !String(value.value).trim();
      save(replaceBankAnswerRow(answer, slotId, path, empty ? null : value));
    },
  };
}
