import { defineCommand } from '@mangekyo/kernel';
import { confirmSourceCommand } from '../views/source.ts';
import { sourceInputWrite } from './source/ingest.ts';

export default defineCommand({
  type: confirmSourceCommand,
  destructive: true,
  schema: { parse: input => sourceInputWrite(input, true) },
  write: (_ctx, write) => [write],
});
