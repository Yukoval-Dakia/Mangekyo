import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createCommandReadContext,
  factId,
  parseManifest,
  revalidateManifest,
  turnOnlyPurpose,
  type Tick,
} from '../../../../kernel/src/index.ts';
import { acknowledgeStartedWork, relayPending } from '../../../../kernel/src/work/index.ts';
import { readTurnStreamEvents } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { extractLocalDocument } from '@mangekyo/executor-document-extraction/local';
import { responseFrame, sseResponse } from '../../../../executors/teaching/test/chat.ts';
import { confirmedTeachingMethod, stableId, studioLearner } from '../../core/identity.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import { openIntake } from '../../core/intake.ts';
import { readResearchForeground } from '../../research/research-understanding.ts';
import { getSession, openStudio, recentConversations } from '../sessions.ts';
import { resolveSource } from '../../knowledge/source-read.ts';
import pg from 'pg';
import { listenForSessionEvents, prepareSessionEvents } from '../stream.ts';
import { teach } from '../teach.ts';
import { parseWorkspaceSearch, searchWorkspaceRecords } from '../../knowledge/workspace-read.ts';
import { loadStudioTestModules } from './modules.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp } from './fixtures/studio-http.ts';

// Keep teaching in daytime without replacing network or database timers.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12));
});
afterEach(() => {
  vi.useRealTimers();
});

vi.mock(import('@mangekyo/executor-document-extraction/local'), async importOriginal => {
  const local = await importOriginal();
  return { ...local, extractLocalDocument: vi.fn(local.extractLocalDocument) };
});

it.skipIf(!testDatabaseUrl).each(['text', 'photos'] as const)(
  'binds a private %s attachment once and excludes it from the next model send and retrieval',
  fixture =>
    withLearnerDatabase(studioLearner, async db => {
      const config = openStudioTestConfig('turn-only-', {}, { intake: true });
      const secret = 'G5BoundSource3176',
        privateReply = 'G5PrivateReply9861',
        privateQuestion = 'G5PrivateQuestion8241';
      const pageTexts = fixture === 'photos' ? [secret, 'G5BoundSecondPage5201'] : [secret];
      const baseUrl = 'http://127.0.0.1:9/v1',
        model = 'm-turn-only';
      const route = {
        providerId: 'default',
        baseUrl,
        model,
        protocol: 'openai',
        reasoningEffort: 'high',
        accountRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
      };
      const payloads: string[] = [];
      const actualFetch = globalThis.fetch;
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        payloads.push(String(init?.body));
        if (fixture === 'text' && payloads.length === 2)
          return sseResponse(responseFrame({ content: '仅本轮后续截断片段' }, model, 'length') + 'data: [DONE]\n\n');
        return sseResponse(
          responseFrame({ content: payloads.length === 1 ? privateReply : '独立的后续答复。' }, model, 'stop') + 'data: [DONE]\n\n',
        );
      });
      try {
        config.writeSettings({
          version: 2,
          activeProviderId: 'default',
          providers: [{ ...route, id: 'default', label: '私密回合测试', apiKey: 'test-key', credentialRevision: route.accountRevision }],
          mcpServers: [],
        });
        const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
        await prepareSessionEvents(db);
        const studio = await openStudio(db, activity),
          intakeHost = openIntake(db, capture, content);
        const style = '请用短句并分段';
        const styleId = stableId('style', style);
        await db.tx({ learner: studioLearner }, tx =>
          tx.withLearnerWrite(tick =>
            seedStudioFact(tx, tick, styleId, 'learner.preference', { text: style, tags: [], scope: {} }, ['storage', 'teaching']),
          ),
        );
        const input = { requestId: 'scoped-original', purposePreset: 'turn_only', deletionWatermark: '0' };
        let intake;
        if (fixture === 'photos') {
          const pages = pageTexts.map((_, index) => ({ filename: `page-${index + 1}.jpg`, bytes: Buffer.from([0xff, 0xd8, 0xff, index]) }));
          const extractLocal = vi.mocked(extractLocalDocument);
          for (const [index, text] of pageTexts.entries())
            extractLocal.mockImplementationOnce(async (kind, staged, bytes) => {
              expect(kind).toBe('image');
              expect(bytes).toEqual(pages[index]!.bytes);
              expect(await readFile(staged)).toEqual(bytes);
              return {
                status: 'ok',
                method: 'vision',
                text,
                error: null,
                warnings: [],
                pages: 1,
                truncated: false,
                characterCount: text.length,
              };
            });
          intake = await intakeHost.capturePages({ ...input, pages, extraction: 'vision_llm' });
          expect(extractLocal).toHaveBeenCalledTimes(2);
          const unavailable = {
            status: 'failed' as const,
            method: 'vision' as const,
            text: '',
            error: '本地识别不可用。',
            warnings: [],
            pages: null,
            truncated: false,
            characterCount: 0,
          };
          extractLocal.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(unavailable);
          const retained = await intakeHost.capturePages({ ...input, requestId: 'unreadable-photos', pages, extraction: 'mineru' });
          if (!('id' in retained)) throw new Error('Expected retained original');
          expect(extractLocal).toHaveBeenCalledTimes(4);
          expect(retained).toMatchObject({
            pageCount: 2,
            fullText: null,
            canRetryVision: false,
            extraction: { status: 'failed', error: unavailable.error },
          });
          expect((await intakeHost.originalPage(retained.id, 2)).bytes).toEqual(pages[1]!.bytes);
          expect((await db.query('SELECT id FROM work WHERE slot_key=$1', [intakeIdFor(factId(retained.id))])).rows).toEqual([]);
        } else {
          intake = await intakeHost.capture({ ...input, filename: 'private.txt', bytes: Buffer.from(secret) });
        }
        if (!('id' in intake)) throw new Error('Expected retained original');
        expect(intake.fullText).toBe(pageTexts.join('\n\n'));
        expect(intake.requestedExtraction).toBeUndefined();
        expect((await db.query('SELECT id FROM work WHERE slot_key=$1', [intakeIdFor(factId(intake.id))])).rows).toEqual([]);
        const attachment = { id: intake.id, mode: 'ask' };
        const start = (request: string, allowBg?: boolean) =>
          studio.start('companion', request, privateQuestion, attachment, undefined, route, undefined, allowBg);
        await expect(
          studio.start('companion', 'private-prepare', privateQuestion, { id: intake.id, mode: 'prepare' }, undefined, route),
        ).rejects.toMatchObject({ status: 400 });
        const contenders = await Promise.allSettled([start('private-aaa', true), start('private-bbb', true)]);
        const accepted = contenders.find(result => result.status === 'fulfilled');
        if (!accepted || accepted.status !== 'fulfilled') throw new Error(JSON.stringify(contenders));
        expect(contenders.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        const first = accepted.value;
        expect(first).toMatchObject({ privacyProfile: 'turn_only', backgroundUnderstanding: { allowed: false } });
        expect((await start(contenders[0]?.status === 'fulfilled' ? 'private-aaa' : 'private-bbb', true)).id).toBe(first.id);
        const completed = vi.fn(async () => {});
        const execute = async () => {
          const lane = { deriver: confirmedTeachingMethod };
          let dispatched = 0;
          await relayPending(
            db,
            async (_, intent) => {
              const ref = await acknowledgeStartedWork(db, intent, lane);
              if (!ref) throw new Error('Missing confirmed teaching work');
              dispatched++;
              await teach(db, ref, undefined, [], completed);
            },
            lane,
          );
          expect(dispatched).toBe(1);
        };
        await execute();
        const privateSession = await getSession(db, first.id);
        expect(JSON.stringify(privateSession.turns)).toContain(privateReply);
        expect(privateSession.interactionReceipts).toBeUndefined();
        const next = await studio.answer(first.id, first.currentTurnId, '下一轮的问题', 'next-question', undefined, route);
        expect(next.currentTurnId).not.toBe(first.id);
        await execute();
        expect(payloads).toHaveLength(2);
        for (const text of pageTexts) expect(payloads[0]).toContain(text);
        expect(payloads[0]).toContain(style);
        expect(JSON.parse(payloads[0]!).tools).toBeUndefined();
        expect(payloads[1]).toContain('下一轮的问题');
        for (const text of [...pageTexts, privateReply, privateQuestion]) expect(payloads[1]).not.toContain(text);
        if (fixture === 'text') {
          const failed = await getSession(db, first.id);
          expect(failed).toMatchObject({ failureKind: 'length', privacyProfile: 'turn_only' });
          expect(failed).not.toHaveProperty('interruptedReply');
          expect(await db.snapshot({ learner: studioLearner }, tx => readTurnStreamEvents(tx, { turnId: next.currentTurnId }))).toEqual([]);
          const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
          const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
          try {
            const events = await actualFetch(origin + '/api/sessions/' + first.id + '/events', { signal: AbortSignal.timeout(3000) });
            const frame = await events.text();
            expect(frame).toContain('event: complete');
            expect(JSON.parse(frame.match(/data: (.+)/)![1]!).session).not.toHaveProperty('interruptedReply');
          } finally { await stop(); await close(); }
          await studio.answer(first.id, next.currentTurnId, '继续', 'third-question', undefined, route);
          await execute();
          expect(payloads).toHaveLength(3);
          expect(payloads[2]).not.toContain('仅本轮后续截断片段');
        }
        expect(JSON.stringify(await getSession(db, first.id))).toContain(privateReply);
        expect(JSON.stringify(await recentConversations(db))).not.toContain(privateQuestion);
        expect(completed).not.toHaveBeenCalled();
        await db.snapshot({ learner: studioLearner }, async tx => {
          const following = { mode: 'following' } as const;
          const original = intakeIdFor(factId(intake.id));
          expect((await createCommandReadContext(tx, turnOnlyPurpose(first.id)).fact(original, following)).ref.id).toBe(original);
          for (const purpose of ['teaching', 'background-research', turnOnlyPurpose(next.currentTurnId)]) {
            const read = createCommandReadContext(tx, purpose);
            await expect(read.fact(original, following)).rejects.toMatchObject({ reason: 'purpose' });
            await expect(read.fact(first.id, following)).rejects.toMatchObject({ reason: 'purpose' });
          }
          const {
            rows: [row],
          } = await tx.query<{ manifest: unknown; value: unknown }>('SELECT manifest,value FROM derivations WHERE slot_key=$1', [first.id]);
          expect(row?.value).not.toHaveProperty('foregroundDigest');
          expect(parseManifest(row?.manifest).inputs).not.toContainEqual(expect.objectContaining({ id: styleId }));
          expect((await revalidateManifest(tx, parseManifest(row?.manifest), 'teaching')).kind).toBe('invalid');
          expect((await readResearchForeground(tx, '0' as Tick)).events).toEqual([]);
          const workspace = { recipient: 'workspace' as const, maySend: () => true };
          expect(await resolveSource(tx, intake.id, workspace)).toBeUndefined();
          expect((await searchWorkspaceRecords(tx, parseWorkspaceSearch({ query: secret }), workspace))?.results).toEqual([]);
        });
      } finally {
        fetch.mockRestore();
        vi.mocked(extractLocalDocument).mockReset();
        config.close();
      }
    }),
);
