import {
  commandId, createBusScope, factId, isFactUnavailable, isRecord,
  type Db, type ExternalSourceCheck, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { readReadingPosition, saveReadingPositionCommand } from '@mangekyo/module-content/views/reading-position';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { createStudioExternalSourceGuard, createExternalSourceReader } from '../core/external-source-host.ts';
import {
  clientRequest, loadedCommandSchema, parseRequest, RequestError, stableId, storageRead, studioHost, studioModule,
} from '../core/identity.ts';
import { materialIntakeLink } from '../core/reading.ts';

const ephemeral = ({ purpose, value }: FactSnapshot) =>
  purpose.includes('ephemeral_24h') || (isRecord(value) && value.purposePreset === 'ephemeral_24h');

async function retainedSource(tx: ReadTransaction, id: FactId, check: ExternalSourceCheck) {
  const read = createExternalSourceReader(tx, { purpose: 'storage', check });
  const unavailable = () => new RequestError(404, '这份原件不可读取。');
  try {
    const root = await read.fact(id, { mode: 'following' });
    if (root.type !== materialType && root.type !== captureSourceType) throw unavailable();
    if (ephemeral(root)) return false;
    if (root.type === materialType) {
      const link = await materialIntakeLink(tx, id);
      if (link) {
        if (!link.matches) throw unavailable();
        const document = await read.fact(link.id, { mode: 'following' });
        if (ephemeral(document)) return false;
      }
    }
    return true;
  } catch (error) {
    if (isFactUnavailable(error)) throw unavailable();
    throw error;
  }
}

export function createReadingPositionRoutePack(db: Db): RoutePack {
  const host = studioHost(db);
  const guard = createStudioExternalSourceGuard(db);
  const path = '/api/materials/:ulid/reading-position';
  return ({ getOne, postOne }) => {
    getOne(path, rawId => {
      const id = factId(rawId);
      return guard.readScope(host.learner, { readOnly: true }).read(async (tx, check) => {
        const retained = await retainedSource(tx, id, check);
        const position = retained ? await readReadingPosition(storageRead(tx), id) : null;
        const canSave = retained && !(await readCarePauseStatus(tx)).active;
        return { position, canSave };
      });
    });
    postOne(path, async (rawId, raw) => {
      const sourceId = factId(rawId);
      const requestId = clientRequest(raw.requestId);
      const content = await studioModule('content');
      const { type, schema } = loadedCommandSchema(content, saveReadingPositionCommand);
      const { paragraphAnchor, sectionHeading, updatedAt } = raw;
      const input = parseRequest(() => schema.parse({
        sourceId, paragraphAnchor, updatedAt, ...(sectionHeading === undefined ? {} : { sectionHeading }),
      })) as Json;
      return guard.readScope(host.learner).publishAfterChecks(
        async (tx, check) => !(await readCarePauseStatus(tx)).active && await retainedSource(tx, sourceId, check),
        async (tx, allowed) => {
          if (!allowed) return { saved: false };
          const current = await readReadingPosition(storageRead(tx), sourceId);
          if (current && typeof updatedAt === 'string' && current.updatedAt > updatedAt) return { saved: false };
          const handle = host.commandHandler([content], createStudioCommandHooks(), tx);
          const bus = createBusScope({ db, learner: host.learner }, {
            actor: 'learner', purpose: 'storage', maySend: () => true,
            defaultPreset: 'reading-position', presets: new Map(),
          }, handle);
          const id = commandId(stableId(type, sourceId, requestId));
          const result = await bus.mutateSafe?.({ id, type, input, autonomyTier: 1 });
          if (!result?.ok || result.autonomy !== 'green' || !result.receipt) throw new RequestError(409, '阅读位置未能保存。');
          return result.receipt.wrote.length ? { saved: true, undo_token: result.undoToken } : { saved: false };
        },
      );
    });
  };
}
