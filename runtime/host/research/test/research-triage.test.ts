import { expect, it } from 'vitest';
import { listWorkByFamily } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { currentResearchSettings } from '../../knowledge/research-settings.ts';
import { openResearch } from '../research.ts';

it('只为仍获授权的错误作答安排一次复习，撤权后不再排入', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, companion] = await loadStudioTestModules('activity', 'companion');
    const host = studioHost(db);
    const research = openResearch(db, activity, companion);
    await research.reconcile();
    const settings = await host.snapshot(currentResearchSettings);
    const advance = () => research.advance({ coordinatorRef: settings!.coordinatorRef }, new AbortController().signal);
    const todos = () => host.snapshot(async tx => (await listWorkByFamily(tx, {
      families: ['todo'], states: ['pending', 'ready', 'waiting'], limit: 10,
    })).rows);
    const workbook = openWorkbook(db, activity);
    const paper = await workbook.save({
      requestId: 'triage-paper', title: '乘法练习', questions: [{ kind: 'exact', prompt: '求 6 × 7', answers: ['42'] }],
    });
    const submit = async (requestId: string) => {
      const result = await workbook.submit(paper.id, { requestId, answers: { q1: '40' } });
      return result.attempts.find(a => a.requestId === requestId)!.id;
    };
    const older = await submit('triage-older');
    await research.allow(paper.id, older, { requestId: 'allow-older', revision: 1, allowed: true });
    const allowed = await submit('triage-live');
    const revoked = await submit('triage-revoked');
    for (const id of [allowed, revoked]) {
      await research.allow(paper.id, id, { requestId: 'allow-' + id, revision: 1, allowed: true });
    }
    await research.allow(paper.id, revoked, { requestId: 'revoke-triage', revision: 2, allowed: false });
    // A valid candidate cannot hide a corrupt older entry in the authorized recent window.
    const patch = (invalid: boolean) => db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async () => {
      await tx.query(`UPDATE fact_revs SET data = jsonb_set(data, '{gradingVersion}', CASE WHEN $2
        THEN '"unrecognized"'::jsonb ELSE (SELECT data->'gradingVersion' FROM fact_revs WHERE fact_id=$1 AND rev=1) END)
        WHERE fact_id=$1 AND rev=2`, [older, invalid]);
    }));
    await patch(true);
    await expect(advance()).rejects.toThrow('这份作答的判分版本不被识别。');
    expect(await todos()).toHaveLength(0);
    await patch(false);
    await research.allow(paper.id, older, { requestId: 'revoke-older', revision: 2, allowed: false });
    expect(await advance()).toMatchObject({ status: 'advanced' });
    await advance();
    await advance();
    expect(await todos()).toMatchObject([{ spec: { sourceFactRev: { id: allowed, revision: 2, anchor: 'q1' } } }]);
  }, { postgres: false });
}, 30_000);
