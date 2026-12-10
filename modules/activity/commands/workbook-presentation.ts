import { defineCommand } from '@mangekyo/kernel';
import { storagePurpose } from '../views/library-values.ts';
import { creation } from '../views/study-values.ts';
import { authorizeWorkbookPresentation } from '../views/workbook-presentation.ts';
import { recordWorkbookPresentationCommand, workbookPresentation, workbookPresentationType } from '../views/workbook-presentation-values.ts';

export default defineCommand({
  type: recordWorkbookPresentationCommand, destructive: false, schema: creation(workbookPresentation),
  async write(ctx, { id, data }) {
    await authorizeWorkbookPresentation(ctx.read, data);
    return [{ kind: 'create', id, factType: workbookPresentationType, data, purpose: [storagePurpose] }];
  },
});
