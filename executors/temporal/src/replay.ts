import { fileURLToPath } from 'node:url';
import { Worker } from '@temporalio/worker';

const workflowsPath = fileURLToPath(new URL('./workflows.ts', import.meta.url));

/**
 * Verify that recorded Temporal workflow histories replay deterministically
 * against the current workflow bundle before activating a new deployment build.
 */
export async function verifyWorkflowReplay(histories: Parameters<typeof Worker.runReplayHistories>[1]): Promise<void> {
  for await (const result of Worker.runReplayHistories({ workflowsPath }, histories)) {
    if (result.error) {
      throw result.error;
    }
  }
}
