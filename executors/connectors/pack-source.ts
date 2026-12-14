import { createHash } from 'node:crypto';
import type { ConnectorFetchParams, SourceConnector } from './connector-types.ts';
import { readBoundedText, withBoundedFetch } from './bounded-http.ts';
import type { CredentialVault } from './credential-vault.ts';

// Bind the grant to the exact endpoint. Installing another version cannot repoint an existing selection.
export function packSource(
  { id, label, url }: { id: string; label: string; url: string }, vault: CredentialVault,
): SourceConnector {
  const root = { kind: 'page', id: createHash('sha256').update(url).digest('hex') };
  const read = async (input: ConnectorFetchParams) => {
    if (input.remote || input.root.id !== root.id || input.root.kind !== root.kind ||
        (input.resourceId !== undefined && input.resourceId !== root.id)) throw Error('Selection mismatch');
    await input.authorize();
    return withBoundedFetch(url, {
      method: 'GET', redirect: 'error', requirePublic: true, timeoutMs: 8000, ...(input.signal && { signal: input.signal }),
    }, async (response, signal) => {
      if ([401, 403, 404, 410].includes(response.status)) return;
      if (!response.ok || !/^text\/(?:plain|markdown)(?:;|$)/i.test(response.headers.get('content-type') ?? ''))
        throw Error('Unavailable text source');
      const text = await readBoundedText(response, 65536, undefined, signal);
      await input.authorize();
      return { resourceId: root.id, title: label, lastEditedTime: new Date().toISOString(),
        blocks: [{ id: 'body', parentId: null, text, body: { format: 'text' } }] };
    });
  };
  return {
    vault, storageOnly: true, descriptor: { id, label, description: url, kind: 'source', authModes: ['none'], configSchema: [] },
    hasActiveRemote: () => true,
    async getAuthStatus() { return { connected: true, root, preset: 'storage' }; },
    async confirmResourceAccess(input) { return await read(input) ? 'authorized' : 'withdrawn'; },
    async fetchSelectionResources(input) {
      const result = await read(input);
      if (!result) throw Error('Source withdrawn');
      return [result];
    },
  };
}
