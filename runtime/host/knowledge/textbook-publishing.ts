import { propose_revision } from '../core/propose-revision.ts';
import { commandId, stableId, type CommandId, type Json, type JsonObject } from '@mangekyo/kernel/host-api';
import {
  authorTextbookWithModel, type ConceptAuthoringContext, type TextbookAuthorOptions,
} from '@mangekyo/teaching/skills/textbook-author-skill';
import { type studioHost } from '../core/identity.ts';
import { buildAuthoredTextbookCommands } from './authoring.ts';

export function authorBook(
  context: ConceptAuthoringContext, options: TextbookAuthorOptions, author = authorTextbookWithModel,
) {
  options.signal?.throwIfAborted();
  const mode = context.mode === 'cheatsheet' ? 'cheatsheet' : 'full';
  return author(context, { ...options, mode });
}

// Manual pages keep a single-write undo receipt. Staff drafts carry their edges through blind review.
export async function prepareBook(
  spec: Parameters<typeof buildAuthoredTextbookCommands>[0], updateSource?: string,
) {
  const { summary, commands: [create, ...edges] } = await buildAuthoredTextbookCommands(spec);
  if (create?.type !== 'content.createTextbookPage') throw new Error('教材缺少创建指令。');
  const { page, ...base } = create.input as JsonObject;
  const input = {
    ...base, page: updateSource ? { ...(page as JsonObject), updateSource } : page!, authoredEdges: edges.map(e => e.input),
  };
  return { summary, input, page: create.input, edges };
}

export async function publishBook(
  handle: ReturnType<ReturnType<typeof studioHost>['boundHandler']>, purpose: string, id: CommandId, input: Json,
  manual?: { requestId: string; edges: Awaited<ReturnType<typeof prepareBook>>['edges'] },
) {
  const { receipt } = await propose_revision(handle, {
    actor: 'companion', purpose, type: 'content.createTextbookPage', id, input,
  });
  if (manual && receipt.state === 'done') {
    for (const edge of manual.edges) await propose_revision(handle, {
      actor: 'learner', purpose, type: edge.type, input: edge.input,
      id: commandId(stableId('textbook-generate', manual.requestId, edge.key)),
    });
  }
  return receipt;
}
