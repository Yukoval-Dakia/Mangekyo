import { isFactNotFound, type FactId, type ReadContext } from '@mangekyo/kernel';

/** Only absence permits creation. Denial and other read errors must abort the command. */
export async function readForCreation(read: ReadContext, id: FactId) {
  try {
    return await read.fact(id, { mode: 'following' });
  } catch (error) {
    if (isFactNotFound(error)) return null;
    throw error;
  }
}
