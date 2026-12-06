import type { ConnectorRegistry } from '@mangekyo/executor-connectors';
import { discoverProviderModels } from '@mangekyo/executor-llm-transport/discovery';
import { transcribeSpeech } from '@mangekyo/executor-llm-transport/speech';
import { browseMcpTools } from '../../../executors/teaching/mcp-client.ts';
import { offlineCrisisSupportCard } from '../../../executors/teaching/crisis-support.ts';
import { exportLearnerArchive } from '../../../kernel/src/export-archive.ts';
import { mountDurableJobRoutes, type Db, type DeclarationSurface, type DurableJobManager } from '../../../kernel/src/host-api.ts';
import type { CarePause } from './care-pause.ts';
import { createConnectorRoutePack, createDefaultConnectorRegistry } from './connectors.ts';
import type { ExternalSourceGuardPort, RoutePack } from './context.ts';
import { endpointRequestId, readJsonBody, RequestError, requestError, sendJson } from './endpoint-kit.ts';
import type { ExternalSourceHost } from './external-source-host.ts';
import { studioLearner } from './identity.ts';
import type { openOnboarding } from './onboarding.ts';
import { freezeProviderAccount, loadSettings, publicSettings, saveLearnerSettings } from './settings.ts';
import { studyMethodRoutePack } from './study-method.ts';
import { systemReleaseRoutePack } from './system-release.ts';

export interface HostCoreRouteDeps {
  readonly db: Db;
  readonly carePause: CarePause;
  readonly declarationSurface?: DeclarationSurface;
  readonly jobs?: DurableJobManager;
  readonly onboarding?: ReturnType<typeof openOnboarding>;
  readonly sourceGuard?: ExternalSourceGuardPort;
  readonly connectors?: ConnectorRegistry;
  readonly externalSourceHost?: ExternalSourceHost;
  readonly mountLegacyConnectorAliases?: boolean;
  readonly includeSystemRelease?: boolean;
  readonly includeStudyMethod?: boolean;
  readonly includeSpeech?: boolean;
}

export function createHostCoreRoutePack(deps: HostCoreRouteDeps): RoutePack {
  const { db, carePause, declarationSurface, jobs, onboarding, sourceGuard } = deps;
  const systemRoutes = deps.includeSystemRelease ? systemReleaseRoutePack(db) : undefined;
  const studyMethodRoutes = deps.includeStudyMethod ? studyMethodRoutePack(db, sourceGuard) : undefined;
  const connectorRoutes = createConnectorRoutePack({
    registry: deps.connectors ?? createDefaultConnectorRegistry(),
    ...(deps.externalSourceHost ? { externalSourceHost: deps.externalSourceHost } : {}),
    mountLegacyAliases: deps.mountLegacyConnectorAliases ?? true,
  });

  return kit => {
    const { raw, json, get, post, put } = kit;
    if (declarationSurface) get('/api/kernel/surface', () => declarationSurface.catalog());
    if (jobs) mountDurableJobRoutes(kit, jobs);
    if (onboarding) {
      get('/api/onboarding/status', () => onboarding.status());
      post('/api/onboarding/undo', input => onboarding.undo(input));
    }

    get('/api/care/support', async () => ({ card: offlineCrisisSupportCard, pause: await carePause.read() }));
    const resumePause = async () => ({ pause: await carePause.resume() });
    post('/api/care/pause', input => carePause.pause(endpointRequestId(input)));
    json('POST', '/api/care/pause/resume', resumePause);
    json('DELETE', '/api/care/pause', resumePause);

    raw('GET', '/api/data/export', async (_req, res) => {
      const archive = await db.snapshot({ learner: studioLearner }, tx => exportLearnerArchive(tx, { learnerId: studioLearner }));
      res.setHeader('Content-Disposition', `attachment; filename="mangekyo-export-${archive.exportedAt.slice(0, 10)}.json"`);
      res.setHeader('X-Deletion-Watermark', archive.deletionWatermark);
      sendJson(res, 200, archive);
    });

    get('/api/settings', async () => publicSettings((await db.tx({ learner: studioLearner }, tx => freezeProviderAccount(tx))).settings));
    post('/api/settings/models', async input => {
      if (typeof input.baseUrl !== 'string' || !input.baseUrl.trim()) throw new RequestError(400, '请先填写模型接口地址。');
      const baseUrl = input.baseUrl.trim();
      const protocol = input.protocol === 'anthropic' ? 'anthropic' : 'openai';
      const rawKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : undefined;
      const saved = !rawKey
        ? (await loadSettings().catch(() => undefined))?.providers.find(
          p => p.protocol === protocol && p.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '') &&
            (
              (typeof input.vendorId === 'string' && p.vendorId === input.vendorId) ||
              (typeof input.id === 'string' && p.id === input.id) ||
              Boolean(p.apiKey)
            ),
        )
        : undefined;
      const apiKey = rawKey ?? saved?.apiKey;
      try {
        return await discoverProviderModels({ baseUrl, protocol, ...(apiKey ? { apiKey } : {}) });
      } catch (error) {
        throw new RequestError(422, error instanceof Error ? error.message : '无法读取模型列表。');
      }
    });
    post('/api/settings/mcp-tools', async input => {
      if (typeof input.id !== 'string' || typeof input.url !== 'string' || (input.token !== undefined && typeof input.token !== 'string'))
        throw new RequestError(400, 'MCP 地址或凭据无效。');
      const saved = (await loadSettings()).mcpServers.find(item => item.id === input.id && item.url === input.url);
      const token = input.token === undefined ? saved?.token : input.token;
      try {
        return await browseMcpTools({ id: input.id, url: input.url, allowedTools: [], ...(token ? { token } : {}) });
      } catch {
        throw new RequestError(422, '无法读取 MCP 工具。请核对 Streamable HTTP 地址和访问令牌。');
      }
    });
    put('/api/settings', input => saveLearnerSettings(db, input)
      .catch(error => { throw new RequestError(400, error instanceof Error ? error.message : '设置无效。'); }));

    if (deps.includeSpeech) {
      raw('POST', '/api/speech/transcribe', async (req, res) => kit.runAbortable(res, async signal =>
        transcribeSpeech(await readJsonBody(req), signal, requestError)));
    }
    systemRoutes?.(kit);
    studyMethodRoutes?.(kit);
    connectorRoutes(kit);
  };
}
