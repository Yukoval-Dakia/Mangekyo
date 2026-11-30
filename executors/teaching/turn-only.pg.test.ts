import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCommandReadContext, factId, parseManifest, revalidateManifest, turnOnlyPurpose, type Tick } from '../../kernel/src/index.ts';
import { acknowledgeStartedWork, relayPending } from '../../kernel/src/work/index.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { confirmedTeachingMethod, studioLearner, studioModule } from '../../runtime/studio/identity.ts';
import { intakeIdFor } from '../../runtime/studio/intake-lifecycle.ts';
import { openIntake } from '../../runtime/studio/intake.ts';
import { readResearchForeground } from '../../runtime/studio/research-foreground.ts';
import { getSession, openStudio, recentConversations } from '../../runtime/studio/sessions.ts';
import { resolveSource } from '../../runtime/studio/source-read.ts';
import { prepareSessionEvents } from '../../runtime/studio/stream.ts';
import { teach } from '../../runtime/studio/teach.ts';
import { parseWorkspaceSearch, searchWorkspaceRecords } from '../../runtime/studio/workspace-search.ts';
import { responseFrame, sseResponse } from './test/chat.ts';

it.skipIf(!testDatabaseUrl)('binds a private attachment once, keeps its transcript, and excludes it from the next model send and retrieval', () =>
  withLearnerDatabase(studioLearner, async db => {
    const directory = await mkdtemp(join(tmpdir(), 'turn-only-'));
    const secret = 'G5BoundSource3176', privateReply = 'G5PrivateReply9861', privateQuestion = 'G5PrivateQuestion8241';
    const baseUrl = 'http://127.0.0.1:9/v1', model = 'm-turn-only';
    const route = { providerId: 'default', baseUrl, model, protocol: 'openai', reasoningEffort: 'high',
      accountRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7' };
    const payloads: string[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      payloads.push(String(init?.body));
      return sseResponse(responseFrame({ content: payloads.length === 1 ? privateReply : '独立的后续答复。' }, model, 'stop') + 'data: [DONE]\n\n');
    });
    try {
      vi.stubEnv('MANGEKYO_SETTINGS_FILE', join(directory, 'provider.json'));
      vi.stubEnv('MANGEKYO_WORKSPACE_ACCESS_FILE', join(directory, 'access.json'));
      vi.stubEnv('MANGEKYO_INTAKE_DATA_DIR', directory);
      await writeFile(join(directory, 'provider.json'), JSON.stringify({version: 2, activeProviderId: 'default',
        providers: [{...route, id: 'default', label: '私密回合测试', apiKey: 'test-key', credentialRevision: route.accountRevision}], mcpServers: []}));
      const [activity, capture, content] = await Promise.all(['activity', 'capture', 'content'].map(studioModule));
      await prepareSessionEvents(db);
      const studio = await openStudio(db, activity!);
      const intake = await openIntake(db, capture!, content!).capture({requestId: 'scoped-original', filename: 'private.txt',
        bytes: Buffer.from(secret), purposePreset: 'turn_only', deletionWatermark: '0'});
      if (!('id' in intake)) throw new Error('Expected retained original');
      const attachment = {id: intake.id, mode: 'ask'};
      const start = (request: string) => studio.start('companion', request, privateQuestion, attachment, undefined, route);
      await expect(studio.start('companion', 'private-background', privateQuestion, attachment, undefined, route, undefined, true))
        .rejects.toMatchObject({status: 400});
      const contenders = await Promise.allSettled([start('private-aaa'), start('private-bbb')]);
      const accepted = contenders.find(result => result.status === 'fulfilled');
      if (!accepted || accepted.status !== 'fulfilled') throw new Error(JSON.stringify(contenders));
      expect(contenders.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const first = accepted.value;
      const acceptedRequest = contenders[0]?.status === 'fulfilled' ? 'private-aaa' : 'private-bbb';
      expect((await start(acceptedRequest)).id).toBe(first.id);
      const completed = vi.fn(async () => {});
      const execute = async () => {
        const lane = {deriver: confirmedTeachingMethod};
        let dispatched = 0;
        await relayPending(db, async (_, intent) => {
          const ref = await acknowledgeStartedWork(db, intent, lane);
          if (!ref) throw new Error('Missing confirmed teaching work');
          dispatched++;
          await teach(db, ref, undefined, [], completed);
        }, lane);
        expect(dispatched).toBe(1);
      };
      await execute();
      const firstView = await getSession(db, first.id);
      expect(JSON.stringify(firstView.turns)).toContain(privateReply);
      const next = await studio.answer(first.id, first.currentTurnId, '下一轮的问题', 'next-question', undefined, route);
      expect(next.currentTurnId).not.toBe(first.id);
      await execute();
      expect(payloads).toHaveLength(2);
      expect(payloads[0]).toContain(secret);
      expect(JSON.parse(payloads[0]!).tools).toBeUndefined();
      expect(payloads[1]).toContain('下一轮的问题');
      for (const content of [secret, privateReply, privateQuestion]) expect(payloads[1]).not.toContain(content);
      expect(JSON.stringify(await getSession(db, first.id))).toContain(privateReply);
      expect(JSON.stringify(await recentConversations(db))).not.toContain(privateQuestion);
      expect(completed).not.toHaveBeenCalled();
      await db.snapshot({learner: studioLearner}, async tx => {
        const following = {mode: 'following'} as const;
        const original = intakeIdFor(factId(intake.id));
        expect((await createCommandReadContext(tx, turnOnlyPurpose(first.id)).fact(original, following)).ref.id).toBe(original);
        for (const purpose of ['teaching', 'background-research', turnOnlyPurpose(next.currentTurnId)]) {
          const read = createCommandReadContext(tx, purpose);
          await expect(read.fact(original, following)).rejects.toMatchObject({reason:'purpose'});
          await expect(read.fact(first.id, following)).rejects.toMatchObject({reason:'purpose'});
        }
        const {rows:[row]} = await tx.query<{manifest:unknown; value:unknown}>('SELECT manifest,value FROM derivations WHERE slot_key=$1', [first.id]);
        expect(row?.value).not.toHaveProperty('foregroundDigest');
        expect((await revalidateManifest(tx, parseManifest(row?.manifest), 'teaching')).kind).toBe('invalid');
        expect((await readResearchForeground(tx, '0' as Tick)).events).toEqual([]);
        const workspace = {recipient:'workspace' as const, maySend:() => true};
        expect(await resolveSource(tx, intake.id, workspace)).toBeUndefined();
        const search = await searchWorkspaceRecords(tx, parseWorkspaceSearch({query:secret}), workspace);
        expect(search?.results).toEqual([]);
      });
    } finally {
      fetch.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, {recursive:true, force:true});
    }
  }));
