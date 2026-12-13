import { defineCommand } from '@mangekyo/kernel';
import { captureSourceCommand, isExternalSourceData } from '../views/source.ts';
import { sourceInputWrite } from './source/ingest.ts';
import { checkExternalAdmission } from './external/admission.ts';
import { verifyExternalBlockHashes } from '../views/external-values.ts';

export default defineCommand({
  type: captureSourceCommand,
  destructive: false,
  schema: { parse: input => sourceInputWrite(input, false) },
  async write(ctx, write) {
    if (isExternalSourceData(write.data)) {
      await checkExternalAdmission(ctx, write.id, write.data, write.purpose);
      await verifyExternalBlockHashes(write.data);
    }
    return [write];
  },
});
