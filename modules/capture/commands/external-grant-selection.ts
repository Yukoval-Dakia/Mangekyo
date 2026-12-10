import { defineCommand } from '@mangekyo/kernel';
import { changeExternalSelection, grantExternalSelectionCommand, selectionGrant } from '../views/external-selection.ts';

export default defineCommand({
  type: grantExternalSelectionCommand, destructive: true, schema: { parse: selectionGrant },
  write: (ctx, input) => changeExternalSelection(ctx, input, input.settings),
});
