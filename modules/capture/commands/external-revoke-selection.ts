import { defineCommand } from '@mangekyo/kernel';
import { changeExternalSelection } from './external/selection.ts';
import { revokeExternalSelectionCommand, selectionChange } from '../views/external-selection.ts';

export default defineCommand({
  type: revokeExternalSelectionCommand, destructive: true, schema: { parse: selectionChange },
  write: (ctx, input) => changeExternalSelection(ctx, input),
});
