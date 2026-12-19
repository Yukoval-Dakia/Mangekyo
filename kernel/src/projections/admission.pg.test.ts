import { expect, it } from 'vitest';
import { factWriter } from '../../test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { factId, learnerId, type Revision } from '../declarations/ids.ts';
import { admitBackgroundTask } from './admission.ts';

const learner = learnerId('00000000000000000000000031');

it.skipIf(!testDatabaseUrl)('MAN-642 serializes admissions, fences late titles and scopes the cooldown', () =>
  withLearnerDatabase(learner, async db => {
    const scope = { learner };
    const write = factWriter(db, { learner, purpose: 'teaching' });
    const ids = [1, 2, 3, 4].map(n => factId(String(n).padStart(26, '0')));
    await write(ids.map(id => ({
      id, kind: 'create', factType: 'activity.studyTurn', purpose: ['teaching', 'storage'], data: {},
    })), 1);
    const ownerId = ids[0]!;
    const title = (id = ownerId) => admitBackgroundTask(db, scope, {
      kind: 'session-title', ownerId: id, label: 'companion:session-title', stepKey: 'session-title:v1', digest: id,
    });
    const claims = (await Promise.all([title(), title()])).filter(Boolean);
    expect(claims).toHaveLength(1);
    const second = await title(ids[1]);
    const third = await title(ids[2]);
    expect(await title(ids[3])).toBeUndefined();
    await second!();
    expect(await title(ids[1])).toBeUndefined();
    const fourth = await title(ids[3]);
    await fourth!('kept');
    expect(await title(ids[3])).toBeUndefined();
    await write([{ kind: 'retract', id: ownerId, expectedRev: 1 as Revision }], 2);
    await claims[0]!('revoked');
    await third!();
    const { rows } = await db.query(
      "SELECT result->>'title' AS title FROM effects WHERE label='companion:session-title'");
    expect(rows).toEqual([{ title: 'kept' }]);
    const playbook = factId('00000000000000000000000012');
    await write([{ kind: 'create', id: playbook, factType: 'learner.playbook', data: {} }], 3);
    const lift = () => admitBackgroundTask(db, scope, { kind: 'weekly-lift', ownerId: playbook, version: 1 });
    const release = await lift();
    expect(await lift()).toBeUndefined();
    await db.query("UPDATE effects SET result='{\"until\":0}' WHERE label='kagami:admit:weekly-lift'");
    const renewed = await lift();
    await release!();
    expect(await lift()).toBeUndefined();
    await renewed!();
  }));
