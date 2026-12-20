import { expect, it } from 'vitest';
import { commandId, factId, listLiveFactRows, readProposalById } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { undoLearnerCommand } from '../decisions.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../identity.ts';
import { propose_revision } from '../propose-revision.ts';

const key = (label: string) => commandId(stableId('revision-test', label));

it('MAN-302 saves and undoes a draft block, parks sticky edits and requires confirmation for high-impact changes', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db), content = await studioModule('content');
    const handle = host.boundHandler([content], createStudioCommandHooks());
    const id = factId(stableId('revision-page')), base = { actor: 'companion', purpose: 'teaching' } as const;
    const page = { title: '光的折射', blocks: [{ id: 'intro', parentId: null, body: { kind: 'text', text: '我的观察' } }] };
    await propose_revision(handle, {
      ...base, id: key('create'), type: 'content.createTextbookPage',
      input: { id, clientEditSeq: 1, purpose: ['storage', 'teaching'], page },
    });
    const edit = { kind: 'rewrite', blockId: 'intro', body: { kind: 'text', text: '改后的观察' } };
    const revise = (label: string, expectedRev: number) => ({
      ...base, id: key(label), type: 'content.reviseTextbookDraft',
      input: { id, expectedRev, clientEditSeq: 2, edits: [edit] },
    });
    const head = () => host.snapshot(async tx => (await listLiveFactRows(tx, { ids: [id] }))[0]);
    const saved = await propose_revision(handle, revise('save', 1)), afterSave = await head();
    await undoLearnerCommand(db, saved.undo_token!, ['undo-test']);
    const afterUndo = await head(), yellow = await propose_revision(handle, revise('sticky', 3), { sticky: true });
    if (yellow.autonomy !== 'yellow') throw new Error('Expected a proposal');
    const stored = await host.snapshot(tx => readProposalById(tx, yellow.proposal_id));
    expect([saved, afterSave, afterUndo, yellow, stored]).toMatchObject([
      { autonomy: 'green', undo_token: key('save') }, { currentRev: 2, data: { blocks: [{ body: edit.body }] } },
      { currentRev: 3, data: page },
      { autonomy: 'yellow', surface: 'textbook_page', proposal_id: key('sticky'), diff: [edit], basis: [{ id, expectedRev: 3 }] },
      { type: 'content.reviseTextbookPage', state: 'pending', input: { id, expectedRev: 3, edits: [edit] } },
    ]);
    for (const impact of ['original', 'locked', 'goal', 'permanent_delete', 'outside_grant'] as const) {
      const red = await propose_revision(handle, revise(impact, 3), { sticky: true, impact });
      expect([red, 'undo_token' in red]).toMatchObject([
        { autonomy: 'red', confirmationRequired: true, proposal_id: key(impact) }, false,
      ]);
    }
    const beforeApprove = await head();
    await host.commandHandler([content], createStudioCommandHooks()).decideProposal({
      learner: studioLearner, id: key('approve'), proposalId: key('original'),
      type: 'content.reviseTextbookPage', purpose: 'teaching', selection: ['intro'],
    }, async (_tx, input) => input);
    expect([beforeApprove, await head()])
      .toMatchObject([{ currentRev: 3, data: page }, { currentRev: 4, data: { blocks: [{ body: edit.body }] } }]);
  }, { postgres: false });
}, 25_000);
