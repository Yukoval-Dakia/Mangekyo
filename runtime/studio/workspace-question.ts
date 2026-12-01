import { toolFailure } from '../../executors/teaching/learning-tools.ts';
import { validateInteractiveArtifactV1 } from '../../executors/teaching/interactive-artifact.ts';
import { isUneditedCompanionDraft } from '../../kernel/src/commands/writes.ts';
import { createAuthorizedFactReader, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { openWorkspaceQuestionHost, type DraftWitness } from '../../modules/companion/workspace-question-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { purpose, studioHost, studioLearner, studioModule } from './identity.ts';
import { confirmNotionRead, createNotionReader } from './notion.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';

export type { DraftWitness };

export function openWorkspaceQuestion(db: Db, turn: string, maySend: WorkspaceSourceRecipient,
  authorize: (tx: ReadTransaction) => Promise<void>, witnesses: () => DraftWitness[],
  saved?: Parameters<typeof openWorkspaceQuestionHost>[1]['saved']) {
  const host = studioHost(db, { actor: 'companion' });
  return openWorkspaceQuestionHost(turn, {
    learner: studioLearner, purpose, maySend, authorize, witnesses, ...(saved ? { saved } : {}),
    toolFailure, validateInteractiveArtifactV1, isUneditedDraft: isUneditedCompanionDraft, snapshot: host.snapshot,
    confirmRead: run => confirmNotionRead(db, studioLearner, (tx, check) =>
      run(tx, createNotionReader(tx, { purpose, recipient: maySend, check }))),
    commandHandler: async draftIds =>
      host.boundHandler([await studioModule('content')], createStudioCommandHooks({ afterFactsChanged: authorize }), undefined, {
        bindCommandRead: (tx, _req, base) => {
          const teachingReader = createNotionReader(tx, { purpose, recipient: maySend });
          const draftReader = draftIds ? createAuthorizedFactReader(tx, 'storage', maySend) : teachingReader;
          const fact: typeof base.fact = (id, options) =>
            (draftIds?.has(id) ? draftReader : teachingReader).fact(id, options) as never;
          return { ...base, fact };
        },
      }),
  });
}
