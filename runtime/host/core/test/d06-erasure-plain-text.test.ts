import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { factId, lockLearner, stableId } from '../../../../kernel/src/host-api.ts';
import { workerStorage } from '../../../../kernel/src/schema.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { closeServer, freePort, jsonBody, listenLoopback } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { studioLearner } from '../identity.ts';
import { listErasureRequests } from '../intake-lifecycle.ts';
import { handleIntakeRequest, openIntake } from '../intake.ts';

describe('MAN-74 D06 permanent erasure for plain-text / blob-less & ENOENT originals', () => {
  it('completes directly with objectRemoved=true and status=completed without sticking in removing_object', { timeout: 20_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const config = openStudioTestConfig('mangekyo-man74-d06-', {}, { intake: true });
      const [capture, content] = await loadStudioTestModules('capture', 'content');
      const intake = openIntake(db, capture, content);
      const port = await freePort();
      const server = createHostCoreHttp({
        port,
        routePacks: [({ get }) => { get('/api/erasure/requests', () => listErasureRequests(db)); }],
        beforeRoutes: (req, res, path, method) => handleIntakeRequest(intake, req, res, path, method),
      });
      const api = `http://127.0.0.1:${await listenLoopback(server, port)}`;
      try {
        const plainMaterialId = factId(stableId('man74-plain-text-material'));
        const secretNoteId = factId(stableId('man74-secret-organizer-note'));
        await db.tx({ learner: studioLearner }, async tx => {
          await lockLearner(tx, studioLearner);
          await tx.withLearnerWrite(async tick => {
            await seedStudioFact(tx, tick, plainMaterialId, 'activity.textMaterial', {
              title: '纯文本私密材料', text: '仅存于数据库的纯文本秘密，无磁盘 blob',
            }, ['storage']);
            await seedStudioFact(tx, tick, secretNoteId, 'activity.organizerNote', {
              title: '私密手记', markdown: '无二进制原件的笔记',
            }, ['storage']);
          });
        });

        // 1. Plain-text activity.textMaterial (no intakeDocument / no blob on disk)
        const erasePlain = await fetch(`${api}/api/materials/${plainMaterialId}/erasure`, {
          method: 'POST',
          ...jsonBody({ requestId: 'erase-plain-1', expectedRev: 1, confirmation: 'permanently-delete-original' }),
        });
        expect(erasePlain.status).toBe(200);
        expect(await erasePlain.json()).toMatchObject({
          id: plainMaterialId, blocked: true, original: 'removed', stage: 'offline_backup_notice',
          stages: { accessBlocked: true, onlinePurged: true, offlineBackupsUnverified: true },
        });

        // 2. Plain organizerNote (no blob on disk)
        const eraseNote = await fetch(`${api}/api/materials/${secretNoteId}/erasure`, {
          method: 'POST',
          ...jsonBody({ requestId: 'erase-note-1', expectedRev: 1, confirmation: 'permanently-delete-original' }),
        });
        expect(eraseNote.status).toBe(200);
        expect(await eraseNote.json()).toMatchObject({ id: secretNoteId, blocked: true, original: 'removed' });

        // 3. Intake material whose physical blob directory on disk was already removed (ENOENT)
        const wm = (await intake.lifecycle.state()).watermark;
        const captured = await intake.capture({
          requestId: 'man74-enoent-file', deletionWatermark: wm, filename: 'secret.txt',
          declaredType: 'text/plain', bytes: Buffer.from('already-removed-on-disk'),
        });
        if (!('id' in captured)) throw new Error('Expected retained capture');
        const store = await workerStorage(db);
        const blobDir = join(config.directory, 'intake', `${store}.${captured.id}`);
        expect((await lstat(blobDir)).isDirectory()).toBe(true);
        await rm(blobDir, { recursive: true, force: true });
        const eraseMissingBlob = await fetch(`${api}/api/materials/${captured.id}/erasure`, {
          method: 'POST',
          ...jsonBody({ requestId: 'erase-enoent-1', expectedRev: captured.revision, confirmation: 'permanently-delete-original' }),
        });
        expect(eraseMissingBlob.status).toBe(200);
        expect(await eraseMissingBlob.json()).toMatchObject({ id: captured.id, blocked: true, original: 'removed' });

        // 4. GET /api/erasure/requests reports completed + objectRemoved=true for all three
        const listRes = await fetch(`${api}/api/erasure/requests`);
        expect(listRes.status).toBe(200);
        const { items } = (await listRes.json()) as { items: { rootId: string; objectRemoved: boolean; status: string }[] };
        for (const rootId of [plainMaterialId, secretNoteId, captured.id]) {
          expect(items.find(i => i.rootId === rootId)).toMatchObject({ rootId, objectRemoved: true, status: 'completed' });
        }
      } finally {
        await closeServer(server);
        config.close();
      }
    }, { postgres: false });
  });
});
